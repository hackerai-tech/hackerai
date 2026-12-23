import { v, type Infer } from "convex/values";
import { internalMutation, mutation, query } from "./lib/serviceFunctions";
import { internal } from "./_generated/api";
import type { MutationCtx, QueryCtx } from "./lib/serviceFunctions";
import type { Doc } from "./_generated/dataModel";
import { validateServiceKey } from "./lib/utils";
import { authorizeFinding } from "./findingAgentRetests";
import {
  bountyDecisionValidator,
  bountyStoredSecretValidator,
} from "./findingBountyReportValidators";

/** Compose versions kept per finding; older ones are deleted on compose. */
export const BOUNTY_REPORT_VERSIONS_KEPT = 5;
/** Report, Markdown and secrets together, below Convex's 1 MiB document. */
export const MAX_STORED_BOUNTY_REPORT_BYTES = 900 * 1024;
/**
 * A row can be close to Convex's 1 MiB document limit, so one deletion batch
 * reads at most this many rows: about 4 MiB, the user deletion byte budget,
 * well inside what one transaction may read.
 */
export const BOUNTY_REPORT_DELETE_BATCH_ROWS = 4;
const MAX_ID_LENGTH = 128;
const SHA256_HEX = /^[0-9a-f]{64}$/;

type ReadCtx = Pick<QueryCtx, "db">;
type StoredSecret = Infer<typeof bountyStoredSecretValidator>;
type Report = Doc<"finding_bounty_reports">;

const failure = <E extends string>(error: E, message: string) => ({
  success: false as const,
  error,
  message,
});

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** The highest version first; the index orders versions per finding. */
const latestVersion = (ctx: ReadCtx, findingId: string) =>
  ctx.db
    .query("finding_bounty_reports")
    .withIndex("by_finding_and_version", (q) => q.eq("finding_id", findingId))
    .order("desc")
    .first();

const findVersion = (ctx: ReadCtx, findingId: string, version: number) =>
  ctx.db
    .query("finding_bounty_reports")
    .withIndex("by_finding_and_version", (q) =>
      q.eq("finding_id", findingId).eq("version", version),
    )
    .unique();

const ownedBy = (
  row: Report | null,
  userId: string,
  chatId: string,
): row is Report =>
  row !== null && row.user_id === userId && row.chat_id === chatId;

const isIndex = (value: number) => Number.isInteger(value) && value >= 0;

/**
 * Every secret has at least one placeholder position. Only a low-confidence
 * hit has a hash, a decision or a restore pointer.
 */
const isValidSecret = (secret: StoredSecret) => {
  if (!secret.id || secret.id.length > MAX_ID_LENGTH) return false;
  if (
    secret.at.length === 0 ||
    !secret.at.every(({ field, offset }) => isIndex(field) && isIndex(offset))
  )
    return false;
  if (secret.confidence === "high")
    return (
      secret.value_sha256 === undefined &&
      secret.restore === undefined &&
      secret.decision === undefined
    );
  if (!secret.value_sha256 || !SHA256_HEX.test(secret.value_sha256))
    return false;
  const { restore } = secret;
  return (
    restore === undefined ||
    (Number.isInteger(restore.offset) &&
      Number.isInteger(restore.length) &&
      restore.offset >= 0 &&
      restore.length > 0)
  );
};

/**
 * Bring a choice forward from the previous version when the same value is
 * found again. Keep needs a restore pointer, so without one the hit is left
 * undecided rather than silently redacted.
 */
const carryDecisions = (
  secrets: StoredSecret[],
  previous: readonly StoredSecret[],
): StoredSecret[] => {
  const byHash = new Map<string, "redact" | "keep">();
  for (const secret of previous)
    if (secret.value_sha256 && secret.decision)
      byHash.set(secret.value_sha256, secret.decision);
  return secrets.map(({ decision: _ignored, ...secret }) => {
    if (secret.confidence !== "low" || !secret.value_sha256) return secret;
    const decision = byHash.get(secret.value_sha256);
    if (!decision || (decision === "keep" && !secret.restore)) return secret;
    return { ...secret, decision };
  });
};

const reportViewValidator = v.object({
  version: v.number(),
  chat_id: v.string(),
  created_at: v.number(),
  finding_updated_at: v.number(),
  report: v.string(),
  markdown: v.string(),
  secrets: v.array(bountyStoredSecretValidator),
});

const toView = (row: Report): Infer<typeof reportViewValidator> => ({
  version: row.version,
  chat_id: row.chat_id,
  created_at: row.created_at,
  finding_updated_at: row.finding_updated_at,
  report: row.report,
  markdown: row.markdown,
  secrets: row.secrets,
});

/**
 * Insert version n+1 of a finding's report. The stale check, the version,
 * the carried decisions and pruning share one transaction, so concurrent
 * composes get distinct versions.
 */
export const composeForBackend = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    findingId: v.string(),
    assistantMessageId: v.string(),
    triggerRunId: v.optional(v.string()),
    expectedUpdatedAt: v.number(),
    report: v.string(),
    markdown: v.string(),
    secrets: v.array(bountyStoredSecretValidator),
  },
  returns: v.union(
    v.object({
      success: v.literal(true),
      version: v.number(),
      secrets: v.array(bountyStoredSecretValidator),
    }),
    v.object({
      success: v.literal(false),
      error: v.union(
        v.literal("not_found"),
        v.literal("conflict"),
        v.literal("invalid"),
        v.literal("too_large"),
      ),
      message: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (
      !args.assistantMessageId ||
      args.assistantMessageId.length > MAX_ID_LENGTH ||
      (args.triggerRunId?.length ?? 0) > MAX_ID_LENGTH
    )
      return failure("not_found", "Report provenance is unavailable.");
    const access = await authorizeFinding(
      ctx,
      args.userId,
      args.findingId,
      args.chatId,
    );
    if (!access)
      return failure("not_found", "The report is not available in this chat.");
    if (access.finding.updated_at !== args.expectedUpdatedAt)
      return failure(
        "conflict",
        "The report changed. Read it again with get_report before composing.",
      );
    const ids = new Set(args.secrets.map((secret) => secret.id));
    if (ids.size !== args.secrets.length || !args.secrets.every(isValidSecret))
      return failure("invalid", "The report's secret list is invalid.");
    if (
      utf8Bytes(args.report) +
        utf8Bytes(args.markdown) +
        utf8Bytes(JSON.stringify(args.secrets)) >
      MAX_STORED_BOUNTY_REPORT_BYTES
    )
      return failure(
        "too_large",
        "The report is too long to save. Shorten the steps or responses.",
      );

    const latest = await latestVersion(ctx, args.findingId);
    const version = (latest?.version ?? 0) + 1;
    const secrets = carryDecisions(
      args.secrets,
      ownedBy(latest, args.userId, access.chat.id) ? latest.secrets : [],
    );

    const expired = await ctx.db
      .query("finding_bounty_reports")
      .withIndex("by_finding_and_version", (q) =>
        q
          .eq("finding_id", args.findingId)
          .lte("version", version - BOUNTY_REPORT_VERSIONS_KEPT),
      )
      .take(BOUNTY_REPORT_DELETE_BATCH_ROWS);
    const deletedVersions = new Set<number>();
    for (const row of expired) {
      deletedVersions.add(row.version);
      await ctx.db.delete(row._id);
    }

    let priorKept: number[];
    if (!latest) {
      priorKept = [];
    } else if (
      ownedBy(latest, args.userId, access.chat.id) &&
      latest.kept_versions !== undefined
    ) {
      priorKept = latest.kept_versions;
    } else {
      const existing = await ctx.db
        .query("finding_bounty_reports")
        .withIndex("by_finding_and_version", (q) =>
          q.eq("finding_id", args.findingId),
        )
        .order("desc")
        .take(BOUNTY_REPORT_VERSIONS_KEPT);
      priorKept = existing
        .filter((row) => ownedBy(row, args.userId, access.chat.id))
        .map((row) => row.version);
    }
    const keptVersions = [
      version,
      ...priorKept.filter((v) => v !== version && !deletedVersions.has(v)),
    ];

    await ctx.db.insert("finding_bounty_reports", {
      user_id: args.userId,
      chat_id: access.chat.id,
      finding_id: args.findingId,
      assistant_message_id: args.assistantMessageId,
      ...(args.triggerRunId !== undefined && {
        trigger_run_id: args.triggerRunId,
      }),
      version,
      kept_versions: keptVersions,
      finding_updated_at: access.finding.updated_at,
      schema_version: 1,
      created_at: Date.now(),
      report: args.report,
      markdown: args.markdown,
      secrets,
    });

    return { success: true as const, version, secrets };
  },
});

/** The owner's report: one version, or the latest, and the versions kept. */
export const getForBackend = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    findingId: v.string(),
    version: v.optional(v.number()),
    includeVersions: v.optional(v.boolean()),
  },
  returns: v.union(
    v.object({ available: v.literal(false) }),
    v.object({
      available: v.literal(true),
      versions: v.array(v.number()),
      report: reportViewValidator,
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const access = await authorizeFinding(ctx, args.userId, args.findingId);
    if (!access) return { available: false as const };

    if (args.includeVersions === false) {
      const row =
        args.version === undefined
          ? await latestVersion(ctx, args.findingId)
          : await findVersion(ctx, args.findingId, args.version);
      if (!ownedBy(row, args.userId, access.chat.id))
        return { available: false as const };
      return {
        available: true as const,
        versions: [],
        report: toView(row),
      };
    }

    const latest = await latestVersion(ctx, args.findingId);
    if (!latest) return { available: false as const };

    // Fast path: latest caches kept_versions on compose, so reading the latest
    // version touches 1 report document and reading an older kept version
    // touches at most 2 (instead of scanning all kept full-size rows).
    if (
      ownedBy(latest, args.userId, access.chat.id) &&
      latest.kept_versions !== undefined
    ) {
      if (args.version === undefined || args.version === latest.version) {
        return {
          available: true as const,
          versions: latest.kept_versions,
          report: toView(latest),
        };
      }
      if (!latest.kept_versions.includes(args.version))
        return { available: false as const };
      const row = await findVersion(ctx, args.findingId, args.version);
      if (!ownedBy(row, args.userId, access.chat.id))
        return { available: false as const };
      return {
        available: true as const,
        versions: latest.kept_versions,
        report: toView(row),
      };
    }

    // Legacy fallback for rows stored before kept_versions existed.
    const rows = (
      await ctx.db
        .query("finding_bounty_reports")
        .withIndex("by_finding_and_version", (q) =>
          q.eq("finding_id", args.findingId),
        )
        .order("desc")
        .take(BOUNTY_REPORT_VERSIONS_KEPT + 1)
    ).filter((row) => ownedBy(row, args.userId, access.chat.id));
    const row =
      args.version === undefined
        ? rows[0]
        : rows.find((candidate) => candidate.version === args.version);
    if (!row) return { available: false as const };
    return {
      available: true as const,
      versions: rows.map((candidate) => candidate.version),
      report: toView(row),
    };
  },
});

const sha256Hex = async (value: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

/**
 * Record Redact or Keep for one low-confidence hit. Nothing else changes.
 * Keep is refused unless the finding still holds the value at its pointer.
 */
export const setDecisionForBackend = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    findingId: v.string(),
    version: v.number(),
    secretId: v.string(),
    decision: bountyDecisionValidator,
  },
  returns: v.union(
    v.object({
      success: v.literal(true),
      secrets: v.array(bountyStoredSecretValidator),
    }),
    v.object({
      success: v.literal(false),
      error: v.union(
        v.literal("not_found"),
        v.literal("invalid"),
        v.literal("conflict"),
      ),
      message: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const access = await authorizeFinding(ctx, args.userId, args.findingId);
    if (!access) return failure("not_found", "The report is not available.");
    const row = await findVersion(ctx, args.findingId, args.version);
    if (!ownedBy(row, args.userId, access.chat.id))
      return failure("not_found", "The report is not available.");
    const secret = row.secrets.find((entry) => entry.id === args.secretId);
    if (!secret || secret.confidence !== "low")
      return failure("invalid", "Only a possible secret takes a decision.");
    if (args.decision === "keep" && !secret.restore)
      return failure(
        "invalid",
        "This value can't be kept: it is not in the finding itself.",
      );
    if (args.decision === "keep") {
      const { field, offset, length } = secret.restore!;
      const value = access.finding[field].slice(offset, offset + length);
      if ((await sha256Hex(value)) !== secret.value_sha256)
        return failure(
          "conflict",
          "This value changed in the finding. Compose the report again.",
        );
    }
    const secrets = row.secrets.map((entry) =>
      entry.id === args.secretId
        ? { ...entry, decision: args.decision }
        : entry,
    );
    await ctx.db.patch(row._id, { secrets });
    return { success: true as const, secrets };
  },
});

/**
 * Delete one bounded batch of report rows for a chat. Returns true when it
 * deleted any, so chat deletion reschedules before reading anything else in
 * the same transaction; a batch that finds nothing returns false.
 */
export async function deleteFindingBountyReportsForChatBatch(
  ctx: MutationCtx,
  userId: string,
  chatId: string,
): Promise<boolean> {
  const rows = await ctx.db
    .query("finding_bounty_reports")
    .withIndex("by_user_and_chat", (q) =>
      q.eq("user_id", userId).eq("chat_id", chatId),
    )
    .take(BOUNTY_REPORT_DELETE_BATCH_ROWS);
  for (const row of rows) {
    const finding = await ctx.db
      .query("findings")
      .withIndex("by_finding_id", (q) => q.eq("finding_id", row.finding_id))
      .unique();
    if (finding && finding.user_id === userId && finding.chat_id !== chatId) {
      await ctx.db.patch(row._id, { chat_id: finding.chat_id });
    } else {
      await ctx.db.delete(row._id);
    }
  }
  return rows.length > 0;
}

/** Continue cleanup of an individual deleted finding in bounded batches. */
export const deleteForFinding = internalMutation({
  args: { findingId: v.string(), userId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("finding_bounty_reports")
      .withIndex("by_finding_and_version", (q) =>
        q.eq("finding_id", args.findingId),
      )
      .take(BOUNTY_REPORT_DELETE_BATCH_ROWS);
    const owned = rows.filter((row) => row.user_id === args.userId);
    for (const row of owned) await ctx.db.delete(row._id);
    // Continue only after progress: a batch that deleted nothing would read
    // the same rows again.
    if (owned.length > 0 && rows.length === BOUNTY_REPORT_DELETE_BATCH_ROWS)
      await ctx.scheduler.runAfter(
        0,
        internal.findingBountyReports.deleteForFinding,
        args,
      );
    return null;
  },
});

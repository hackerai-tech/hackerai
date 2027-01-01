import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  internalMutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./lib/serviceFunctions";
import { isUserBlockedFromChatHistory } from "./lib/suspensionGuards";
import { validateServiceKey } from "./lib/utils";
import {
  findingCheckOriginValidator,
  findingCheckResultFields,
  findingCheckStatusValidator,
} from "./findingIndependentCheckValidators";
import {
  resolveFindingCheckOutcome,
  type FindingCheckOutcome,
} from "../lib/ai/subagents/finding-check-outcome";
import { decideAutomaticFindingCheck } from "../lib/ai/subagents/finding-validation-gate";
import { findingClaimRevision } from "../lib/findings/claim-revision";
import type { SubscriptionTier } from "../types/chat";

const DELETE_BATCH_SIZE = 50;

type ReadCtx = Pick<QueryCtx, "db">;
type Run = Doc<"subagent_runs">;

const findFinding = (ctx: ReadCtx, findingId: string) =>
  ctx.db
    .query("findings")
    .withIndex("by_finding_id", (q) => q.eq("finding_id", findingId))
    .unique();

const latestCheck = (ctx: ReadCtx, findingId: string) =>
  ctx.db
    .query("finding_independent_checks")
    .withIndex("by_finding_and_started", (q) => q.eq("finding_id", findingId))
    .order("desc")
    .first();

const checkOfRun = (ctx: ReadCtx, subagentId: string) =>
  ctx.db
    .query("finding_independent_checks")
    .withIndex("by_subagent_id", (q) => q.eq("subagent_id", subagentId))
    .first();

/**
 * Decide whether a check may start, inside the reservation transaction. The
 * finding, the user's setting and this run's earlier checks are all read here,
 * so two parallel calls can never both take the last automatic slot.
 */
export async function admitFindingCheck(
  ctx: ReadCtx,
  args: {
    findingId: string;
    origin: "automatic" | "on_demand";
    expectedUpdatedAt: number;
    userId: string;
    chatId: string;
    parentMessageId: string;
    parentToolCallId: string;
    permissionMode?: string;
    subscription: SubscriptionTier;
  },
  parentRuns: Run[],
): Promise<
  | {
      admitted: true;
      claimRevision: string;
      check: NonNullable<Run["finding_check"]>;
    }
  | { admitted: false; reason: string }
> {
  const refuse = (reason: string) => ({ admitted: false as const, reason });
  const finding = await findFinding(ctx, args.findingId);
  if (
    !finding ||
    finding.user_id !== args.userId ||
    finding.chat_id !== args.chatId
  )
    return refuse("finding_missing");
  if (finding.updated_at !== args.expectedUpdatedAt)
    return refuse("finding_changed");
  if ((await latestCheck(ctx, args.findingId))?.status === "checking")
    return refuse("already_checking");

  let key: string | undefined;
  if (args.origin === "automatic") {
    const settings = await ctx.db
      .query("user_customization")
      .withIndex("by_user_id", (q) => q.eq("user_id", args.userId))
      .first();
    const decision = decideAutomaticFindingCheck({
      toolName: "create_vulnerability_report",
      finding: {
        title: finding.title,
        target: finding.target,
        endpoint: finding.endpoint,
        cwe: finding.cwe,
      },
      severity: finding.severity,
      subscription: args.subscription,
      // Only explicit full_access / auto_review modes may run automatically.
      permissionMode:
        args.permissionMode === "full_access" ||
        args.permissionMode === "auto_review"
          ? args.permissionMode
          : "ask_approval",
      autoCheckEnabled: settings?.auto_check_high_findings ?? true,
      // Only the call that created the finding may check it automatically.
      repeatedOccurrence:
        finding.message_id !== args.parentMessageId ||
        finding.tool_call_id !== args.parentToolCallId,
      startedCheckKeys: parentRuns.flatMap(({ finding_check }) =>
        finding_check?.key ? [finding_check.key] : [],
      ),
    });
    if (!decision.eligible) return refuse(decision.reason);
    key = decision.key;
  } else {
    if (args.subscription === "free") return refuse("free_plan");
    if (finding.severity !== "high" && finding.severity !== "critical")
      return refuse("severity");
    // One user request may start at most one on-demand check per finding per
    // parent run, preventing loops that re-roll or overwrite a refuted verdict.
    if (
      parentRuns.some(
        (row) =>
          row.finding_check?.finding_id === args.findingId &&
          !row.finding_check.key,
      )
    )
      return refuse("already_checked_in_run");
  }
  return {
    admitted: true,
    claimRevision: await findingClaimRevision(finding),
    check: { finding_id: args.findingId, ...(key ? { key } : {}) },
  };
}

/**
 * Save the result when a validator run ends, in the transaction that ends it.
 * Every terminal transition calls this, so no check stays on "checking". It
 * writes the check record only, never the finding, and returns what it saved.
 */
export async function settleFindingCheck(
  ctx: Pick<MutationCtx, "db">,
  run: Pick<Run, "subagent_id" | "user_id" | "finding_check">,
  end: Parameters<typeof resolveFindingCheckOutcome>[0]["run"],
): Promise<FindingCheckOutcome | undefined> {
  if (!run.finding_check) return;
  const check = await checkOfRun(ctx, run.subagent_id);
  // Missing when the finding was deleted; a finished record never changes.
  if (check?.status !== "checking") return;
  const finding = await findFinding(ctx, check.finding_id);
  const outcome = resolveFindingCheckOutcome({
    run: end,
    claimUnchanged:
      finding !== null &&
      finding.user_id === check.user_id &&
      (await findingClaimRevision(finding)) === check.claim_revision,
  });
  await ctx.db.patch(check._id, { ...outcome, finished_at: Date.now() });
  return outcome;
}

/**
 * What the finding shows now for the check this run performed, so the parent
 * Agent reports the same result as the page. Undefined for other runs, and once
 * the finding is deleted.
 */
export async function readCheckOfRun(
  ctx: ReadCtx,
  run: Pick<Run, "subagent_id" | "finding_check">,
) {
  if (!run.finding_check) return undefined;
  const check = await checkOfRun(ctx, run.subagent_id);
  const finding = check && (await findFinding(ctx, check.finding_id));
  if (!finding) return undefined;
  return {
    status: check.status,
    reason: check.reason,
    outdated: (await findingClaimRevision(finding)) !== check.claim_revision,
  };
}

const checkViewValidator = v.object({
  ...findingCheckResultFields,
  status: findingCheckStatusValidator,
  origin: v.optional(findingCheckOriginValidator),
  subagent_id: v.optional(v.string()),
  started_at: v.optional(v.number()),
  finished_at: v.optional(v.number()),
  /** The claim or evidence was edited after the check started. */
  outdated: v.boolean(),
});

/** The latest check of a finding this user owns, or null. */
async function readLatestCheck(
  ctx: ReadCtx,
  userId: string,
  findingId: string,
) {
  const finding = await findFinding(ctx, findingId);
  if (!finding || finding.user_id !== userId) return null;
  const check = await latestCheck(ctx, findingId);
  if (!check) return { status: "not_checked" as const, outdated: false };
  return {
    status: check.status,
    origin: check.origin,
    subagent_id: check.subagent_id,
    reason: check.reason,
    summary: check.summary,
    steps: check.steps,
    evidence_refs: check.evidence_refs,
    limitations: check.limitations,
    unverified_assumptions: check.unverified_assumptions,
    started_at: check.started_at,
    finished_at: check.finished_at,
    outdated: (await findingClaimRevision(finding)) !== check.claim_revision,
  };
}

/** The latest independent check of the signed-in user's finding. */
export const getLatestCheck = query({
  args: { findingId: v.string() },
  returns: v.union(v.null(), checkViewValidator),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (
      !identity ||
      (await isUserBlockedFromChatHistory(ctx, identity.subject))
    )
      return null;
    return readLatestCheck(ctx, identity.subject, args.findingId);
  },
});

/** The same check for a server that already authenticated the owner. */
export const getLatestCheckForBackend = query({
  args: { serviceKey: v.string(), userId: v.string(), findingId: v.string() },
  returns: v.union(v.null(), checkViewValidator),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (await isUserBlockedFromChatHistory(ctx, args.userId)) return null;
    return readLatestCheck(ctx, args.userId, args.findingId);
  },
});

/** Each finding is read whole, so one call stays well inside read limits. */
const MAX_CHECK_STATES = 25;

/**
 * Check states for a page of the signed-in user's findings. Findings without
 * a check, missing ones and other users' ones are omitted.
 */
export const getCheckStates = query({
  args: { findingIds: v.array(v.string()) },
  returns: v.array(
    v.object({
      finding_id: v.string(),
      status: findingCheckStatusValidator,
      outdated: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (
      !identity ||
      (await isUserBlockedFromChatHistory(ctx, identity.subject))
    )
      return [];
    if (args.findingIds.length > MAX_CHECK_STATES)
      throw new ConvexError({
        code: "TOO_MANY_FINDINGS",
        message: `Request at most ${MAX_CHECK_STATES} findings`,
      });
    const states = await Promise.all(
      [...new Set(args.findingIds)].map(async (findingId) => {
        // Check the sparse independent-checks index before reading the full
        // findings document so unchecked findings incur 0 findings DB reads
        // and register no reactive dependencies.
        const check = await latestCheck(ctx, findingId);
        if (!check || check.user_id !== identity.subject) return [];
        const finding = await findFinding(ctx, findingId);
        if (!finding || finding.user_id !== identity.subject) return [];
        return [
          {
            finding_id: findingId,
            status: check.status,
            outdated:
              (await findingClaimRevision(finding)) !== check.claim_revision,
          },
        ];
      }),
    );
    return states.flat();
  },
});

/**
 * Delete one batch of checks for a chat, or move them with a finding that
 * survives in another chat. Returns true while rows remain.
 */
export async function deleteFindingChecksForChatBatch(
  ctx: MutationCtx,
  userId: string,
  chatId: string,
): Promise<boolean> {
  const rows = await ctx.db
    .query("finding_independent_checks")
    .withIndex("by_user_and_chat", (q) =>
      q.eq("user_id", userId).eq("chat_id", chatId),
    )
    .take(DELETE_BATCH_SIZE + 1);
  const findingsById = new Map<string, Promise<Doc<"findings"> | null>>();
  const loadFinding = (findingId: string) => {
    let pending = findingsById.get(findingId);
    if (!pending) {
      pending = findFinding(ctx, findingId);
      findingsById.set(findingId, pending);
    }
    return pending;
  };
  for (const row of rows.slice(0, DELETE_BATCH_SIZE)) {
    const finding = await loadFinding(row.finding_id);
    if (finding && finding.user_id === userId && finding.chat_id !== chatId)
      await ctx.db.patch(row._id, { chat_id: finding.chat_id });
    else await ctx.db.delete(row._id);
  }
  return rows.length > DELETE_BATCH_SIZE;
}

/** Continue cleanup of an individual deleted finding in bounded batches. */
export const deleteForFinding = internalMutation({
  args: { findingId: v.string(), userId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("finding_independent_checks")
      .withIndex("by_finding_and_started", (q) =>
        q.eq("finding_id", args.findingId),
      )
      .take(DELETE_BATCH_SIZE + 1);
    let deleted = 0;
    for (const row of rows.slice(0, DELETE_BATCH_SIZE)) {
      if (row.user_id === args.userId) {
        await ctx.db.delete(row._id);
        deleted += 1;
      }
    }
    if (deleted > 0 && rows.length > DELETE_BATCH_SIZE)
      await ctx.scheduler.runAfter(
        0,
        internal.findingIndependentChecks.deleteForFinding,
        args,
      );
    return null;
  },
});

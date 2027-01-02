import { MAX_SEARCH_LENGTH, normalizeSearchText } from "./lib/searchText";
import {
  FINDING_DEDUPE_GROUP_LIMIT,
  FINDING_DEDUPE_GROUP_MAX_BYTES,
  FINDING_DEDUPE_LIMIT,
  FINDING_DEDUPE_RECENT_MAX_BYTES,
  FINDING_DEDUPE_RELEVANT_LIMIT,
  FINDING_DEDUPE_RELEVANT_MAX_BYTES,
  findingComparisonSummary,
  findingDedupeVersions,
  mergeFindingDedupeCandidates,
  sameFindingDedupeVersions,
  sameFindingIdentity,
  type FindingIdentitySource,
} from "../lib/findings/dedupe-context";
import { classifyEarlierChatMatch } from "../lib/findings/earlier-chat-match";
import {
  findingRevisionValidator,
  findingFeedbackValidator,
  findingFeedbackAnswerValidator,
} from "./findingValidators";
import { evidenceVerificationSchema } from "../lib/ai/subagents/contracts";
import { internal } from "./_generated/api";
import { EVIDENCE_BASIS_FIELDS } from "../lib/findings/evidence-status";
import { internalMutation, mutation, query } from "./lib/serviceFunctions";
import type { MutationCtx, QueryCtx } from "./lib/serviceFunctions";
import { paginationOptsValidator } from "convex/server";
import type { PaginationResult } from "convex/server";
import { ConvexError, getConvexSize, v } from "convex/values";
import { validateServiceKey } from "./lib/utils";
import { preserveHeldVersion } from "./lib/evidenceHolds";
import { assertUserCanAccessChatHistory } from "./lib/suspensionGuards";
import { calculateCvss31 } from "../lib/findings/cvss31";
import {
  updateVulnerabilityReportInputSchema,
  mergeFindingReportChanges,
  createFindingDedupeKey,
  createFindingSearchText,
  createVulnerabilityReportInputSchema,
} from "../lib/findings/validation";
import {
  deriveFindingCategory,
  FINDING_CATEGORY_LABELS,
  type FindingCategory,
} from "../lib/findings/category";
import {
  closeFindingInputSchema,
  type FindingStatus,
} from "../lib/findings/lifecycle";
import { getFindingDisposition } from "../lib/findings/disposition";
import type { Doc, Id } from "./_generated/dataModel";

const MAX_FINDING_SOURCE_CHATS = 500;
const MAX_FINDING_OCCURRENCES_LIST = 50;
const MAX_DEDUPE_ALIASES_PER_FINDING = 10;
const OCCURRENCE_CLEANUP_BATCH_SIZE = 25;
const REATTACH_CHILD_BATCH_SIZE = 10;
// Count reads stay well inside one query's read budget. The row bound is also
// below the search index's maximum result set.
const MAX_FINDING_COUNT_ROWS = 1_000;
const MAX_FINDING_COUNT_BYTES = 8_000_000;
const SEVERITY_SORT_MAX_BYTES = 4_000_000;
const EARLIER_CHAT_MATCH_ROWS = 200;
const EARLIER_CHAT_MATCH_MAX_BYTES = 4_000_000;

// Higher is more severe, so one descending index read lists critical first and
// the newest finding first within a severity.
const FINDING_SEVERITY_RANK: Record<Doc<"findings">["severity"], number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const findingSeverityArgValidator = v.union(
  v.literal("critical"),
  v.literal("high"),
  v.literal("medium"),
  v.literal("low"),
  v.literal("info"),
);

const findingCategoryArgValidator = v.union(
  v.literal("access_control"),
  v.literal("authentication_session"),
  v.literal("injection"),
  v.literal("cross_site_scripting"),
  v.literal("request_forgery"),
  v.literal("file_path_access"),
  v.literal("data_exposure"),
  v.literal("cryptography_secrets"),
  v.literal("parsing_deserialization"),
  v.literal("security_misconfiguration"),
  v.literal("denial_of_service"),
  v.literal("business_logic"),
  v.literal("other"),
);

const findingStatusArgValidator = v.union(
  v.literal("active"),
  v.literal("closed"),
);

const findingClosureReasonArgValidator = v.union(
  v.literal("already_fixed"),
  v.literal("wont_fix"),
  v.literal("false_positive"),
  v.literal("out_of_scope"),
);

type FindingReadCtx = Pick<QueryCtx, "db">;

const getChat = async (ctx: FindingReadCtx, chatId: string) =>
  await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q) => q.eq("id", chatId))
    .unique();

const getFindingByPublicId = async (ctx: FindingReadCtx, findingId: string) =>
  await ctx.db
    .query("findings")
    .withIndex("by_finding_id", (q) => q.eq("finding_id", findingId))
    .unique();

const getFindingSource = async (
  ctx: FindingReadCtx,
  userId: string,
  chatId: string,
) =>
  await ctx.db
    .query("finding_sources")
    .withIndex("by_user_chat", (q) =>
      q.eq("user_id", userId).eq("chat_id", chatId),
    )
    .unique();

type FindingListFilters = {
  severity?: Doc<"findings">["severity"];
  category?: FindingCategory;
  status?: FindingStatus;
  chatId?: string;
  projectId?: import("./_generated/dataModel").Id<"projects">;
};

const getFindingsByFacets = (
  ctx: FindingReadCtx,
  userId: string,
  { severity, category, status, chatId, projectId }: FindingListFilters,
) => {
  if (projectId && status && category && severity)
    return ctx.db
      .query("findings")
      .withIndex("by_user_project_status_category_severity_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("project_id", projectId)
          .eq("status", status)
          .eq("category", category)
          .eq("severity", severity),
      );
  if (projectId && status && category)
    return ctx.db
      .query("findings")
      .withIndex("by_user_project_status_category_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("project_id", projectId)
          .eq("status", status)
          .eq("category", category),
      );
  if (projectId && status && severity)
    return ctx.db
      .query("findings")
      .withIndex("by_user_project_status_severity_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("project_id", projectId)
          .eq("status", status)
          .eq("severity", severity),
      );
  if (projectId && category && severity)
    return ctx.db
      .query("findings")
      .withIndex("by_user_project_category_severity_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("project_id", projectId)
          .eq("category", category)
          .eq("severity", severity),
      );
  if (projectId && status)
    return ctx.db
      .query("findings")
      .withIndex("by_user_project_status_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("project_id", projectId)
          .eq("status", status),
      );
  if (projectId && category)
    return ctx.db
      .query("findings")
      .withIndex("by_user_project_category_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("project_id", projectId)
          .eq("category", category),
      );
  if (projectId && severity)
    return ctx.db
      .query("findings")
      .withIndex("by_user_project_severity_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("project_id", projectId)
          .eq("severity", severity),
      );
  if (projectId)
    return ctx.db
      .query("findings")
      .withIndex("by_user_project_created", (q) =>
        q.eq("user_id", userId).eq("project_id", projectId),
      );
  if (status && category && severity && chatId) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_status_category_severity_chat_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("status", status)
          .eq("category", category)
          .eq("severity", severity)
          .eq("chat_id", chatId),
      );
  }
  if (status && category && severity) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_status_category_severity_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("status", status)
          .eq("category", category)
          .eq("severity", severity),
      );
  }
  if (status && category && chatId) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_status_category_chat_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("status", status)
          .eq("category", category)
          .eq("chat_id", chatId),
      );
  }
  if (status && severity && chatId) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_status_severity_chat_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("status", status)
          .eq("severity", severity)
          .eq("chat_id", chatId),
      );
  }
  if (category && severity && chatId) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_category_severity_chat_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("category", category)
          .eq("severity", severity)
          .eq("chat_id", chatId),
      );
  }
  if (status && category) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_status_category_created", (q) =>
        q.eq("user_id", userId).eq("status", status).eq("category", category),
      );
  }
  if (status && severity) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_status_severity_created", (q) =>
        q.eq("user_id", userId).eq("status", status).eq("severity", severity),
      );
  }
  if (status && chatId) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_status_chat_created", (q) =>
        q.eq("user_id", userId).eq("status", status).eq("chat_id", chatId),
      );
  }
  if (category && severity) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_category_severity_created", (q) =>
        q
          .eq("user_id", userId)
          .eq("category", category)
          .eq("severity", severity),
      );
  }
  if (category && chatId) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_category_chat_created", (q) =>
        q.eq("user_id", userId).eq("category", category).eq("chat_id", chatId),
      );
  }
  if (severity && chatId) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_severity_chat_created", (q) =>
        q.eq("user_id", userId).eq("severity", severity).eq("chat_id", chatId),
      );
  }
  if (status) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_status_created", (q) =>
        q.eq("user_id", userId).eq("status", status),
      );
  }
  if (category) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_category_created", (q) =>
        q.eq("user_id", userId).eq("category", category),
      );
  }
  if (severity) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_severity_created", (q) =>
        q.eq("user_id", userId).eq("severity", severity),
      );
  }
  if (chatId) {
    return ctx.db
      .query("findings")
      .withIndex("by_user_chat_created", (q) =>
        q.eq("user_id", userId).eq("chat_id", chatId),
      );
  }
  return ctx.db
    .query("findings")
    .withIndex("by_user_and_created", (q) => q.eq("user_id", userId));
};

/**
 * Severity order needs the rank ahead of created_at in the index. Two rank
 * indexes cover every filter combination: the remaining facets are filtered
 * while reading, so callers bound the bytes a selective filter may scan.
 */
const getFindingsBySeverityRank = (
  ctx: FindingReadCtx,
  userId: string,
  { category, status, chatId, projectId }: FindingListFilters,
) => {
  let findings = projectId
    ? ctx.db
        .query("findings")
        .withIndex("by_user_project_severity_rank_created", (q) =>
          q.eq("user_id", userId).eq("project_id", projectId),
        )
    : ctx.db
        .query("findings")
        .withIndex("by_user_severity_rank_created", (q) =>
          q.eq("user_id", userId),
        );
  if (status)
    findings = findings.filter((q) => q.eq(q.field("status"), status));
  if (category)
    findings = findings.filter((q) => q.eq(q.field("category"), category));
  if (chatId)
    findings = findings.filter((q) => q.eq(q.field("chat_id"), chatId));
  return findings;
};

const getFindingsBySearch = (
  ctx: FindingReadCtx,
  userId: string,
  search: string,
  { severity, category, status, chatId, projectId }: FindingListFilters,
) =>
  ctx.db.query("findings").withSearchIndex("search_findings", (q) => {
    let builder = q.search("search_text", search).eq("user_id", userId);
    if (projectId) builder = builder.eq("project_id", projectId);
    if (status) builder = builder.eq("status", status);
    if (category) builder = builder.eq("category", category);
    if (severity) builder = builder.eq("severity", severity);
    if (chatId) builder = builder.eq("chat_id", chatId);
    return builder;
  });

const toFindingSummary = (finding: Doc<"findings">, chatTitle: string) => {
  const category =
    finding.category ??
    deriveFindingCategory({ cwe: finding.cwe, title: finding.title });
  const disposition = getFindingDisposition(finding);

  return {
    finding_id: finding.finding_id,
    title: finding.title,
    target: finding.target,
    ...(finding.endpoint ? { endpoint: finding.endpoint } : {}),
    severity: finding.severity,
    cvss_score: finding.cvss_score,
    category,
    status: finding.status ?? ("active" as const),
    chat_id: finding.chat_id,
    chat_title: chatTitle,
    created_at: finding.created_at,
    ...(finding.first_seen_at !== undefined
      ? { first_seen_at: finding.first_seen_at }
      : {}),
    ...(finding.last_seen_at !== undefined
      ? { last_seen_at: finding.last_seen_at }
      : {}),
    ...(finding.seen_count !== undefined
      ? { seen_count: finding.seen_count }
      : {}),
    ...(finding.project_id ? { project_id: finding.project_id } : {}),
    ...(finding.evidence_status
      ? { evidence_status: finding.evidence_status }
      : {}),
    ...(disposition ? { disposition } : {}),
  };
};

const toFindingDetail = (finding: Doc<"findings">, chatTitle: string) => ({
  ...toFindingSummary(finding, chatTitle),
  description: finding.description,
  impact: finding.impact,
  technical_analysis: finding.technical_analysis,
  poc_description: finding.poc_description,
  poc_script_code: finding.poc_script_code,
  remediation_steps: finding.remediation_steps,
  evidence: finding.evidence,
  ...(finding.evidence_refs ? { evidence_refs: finding.evidence_refs } : {}),
  ...(finding.evidence_verification
    ? { evidence_verification: finding.evidence_verification }
    : {}),
  assumptions: finding.assumptions,
  ...(finding.evidence_status_reason
    ? { evidence_status_reason: finding.evidence_status_reason }
    : {}),
  ...(finding.confidence ? { confidence: finding.confidence } : {}),
  ...(finding.counterevidence
    ? { counterevidence: finding.counterevidence }
    : {}),
  ...(finding.severity_change_conditions
    ? { severity_change_conditions: finding.severity_change_conditions }
    : {}),
  fix_effort: finding.fix_effort,
  cvss_breakdown: finding.cvss_breakdown,
  cvss_vector: finding.cvss_vector,
  ...(finding.method ? { method: finding.method } : {}),
  ...(finding.cve ? { cve: finding.cve } : {}),
  ...(finding.cwe ? { cwe: finding.cwe } : {}),
  ...(finding.code_locations ? { code_locations: finding.code_locations } : {}),
  message_id: finding.message_id,
  ...(finding.closure_reason ? { closure_reason: finding.closure_reason } : {}),
  ...(finding.closure_context
    ? { closure_context: finding.closure_context }
    : {}),
  ...(finding.closed_at ? { closed_at: finding.closed_at } : {}),
  updated_at: finding.updated_at,
  ...(finding.confidence_rationale
    ? { confidence_rationale: finding.confidence_rationale }
    : {}),
  ...(finding.correction_history
    ? { correction_history: finding.correction_history }
    : {}),
  ...(finding.correction_count !== undefined
    ? { correction_count: finding.correction_count }
    : {}),
  ...(finding.usefulness_feedback
    ? { usefulness_feedback: finding.usefulness_feedback }
    : {}),
});

const dedupeVersionValidator = v.object({
  finding_id: v.string(),
  updated_at: v.number(),
});

async function recentDedupeFindings(
  ctx: FindingReadCtx,
  userId: string,
  chatId: string,
  projectId?: Id<"projects">,
) {
  // Findings include captures, code and correction history. Bound bytes as well
  // as rows so unusually large reports cannot exhaust Convex's read budget.
  const baseQuery = projectId
    ? ctx.db
        .query("findings")
        .withIndex("by_user_project_created", (q) =>
          q.eq("user_id", userId).eq("project_id", projectId),
        )
    : ctx.db
        .query("findings")
        .withIndex("by_user_chat_created", (q) =>
          q.eq("user_id", userId).eq("chat_id", chatId),
        );
  const result = await baseQuery.order("desc").paginate({
    numItems: FINDING_DEDUPE_LIMIT,
    cursor: null,
    maximumBytesRead: FINDING_DEDUPE_RECENT_MAX_BYTES,
  });
  return result.page;
}

/**
 * The stored dedupe_key is a coarse lookup group, not proof of identity: it
 * case-folds paths and ignores code locations and evidence. A partial group is
 * incomplete evidence, so callers only reject on a strict match in loaded rows.
 *
 * Convex allows one paginated query per query function, and the recent window
 * uses it. Bound this indexed read manually instead: stop at the row limit or
 * once accumulated size reaches the soft byte cap, so at most one document can
 * cross that cap.
 */
async function dedupeGroupFindings(
  ctx: FindingReadCtx,
  userId: string,
  chatId: string,
  dedupeKey: string,
  projectId?: Id<"projects">,
) {
  const group: Doc<"findings">[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  const baseQuery = projectId
    ? ctx.db
        .query("findings")
        .withIndex("by_user_project_dedupe", (q) =>
          q
            .eq("user_id", userId)
            .eq("project_id", projectId)
            .eq("dedupe_key", dedupeKey),
        )
    : ctx.db
        .query("findings")
        .withIndex("by_user_chat_dedupe", (q) =>
          q
            .eq("user_id", userId)
            .eq("chat_id", chatId)
            .eq("dedupe_key", dedupeKey),
        );
  for await (const finding of baseQuery) {
    group.push(finding);
    seen.add(finding.finding_id);
    bytes += getConvexSize(finding);
    if (
      group.length >= FINDING_DEDUPE_GROUP_LIMIT ||
      bytes >= FINDING_DEDUPE_GROUP_MAX_BYTES
    )
      break;
  }
  if (
    projectId &&
    group.length < FINDING_DEDUPE_GROUP_LIMIT &&
    bytes < FINDING_DEDUPE_GROUP_MAX_BYTES
  ) {
    const aliases = await ctx.db
      .query("finding_dedupe_aliases")
      .withIndex("by_user_project_dedupe", (q) =>
        q
          .eq("user_id", userId)
          .eq("project_id", projectId)
          .eq("dedupe_key", dedupeKey),
      )
      .take(FINDING_DEDUPE_GROUP_LIMIT);
    for (const alias of aliases) {
      if (seen.has(alias.finding_id)) continue;
      const finding = await getFindingByPublicId(ctx, alias.finding_id);
      if (
        !finding ||
        finding.user_id !== userId ||
        finding.project_id !== projectId
      ) {
        continue;
      }
      group.push(finding);
      seen.add(finding.finding_id);
      bytes += getConvexSize(finding);
      if (
        group.length >= FINDING_DEDUPE_GROUP_LIMIT ||
        bytes >= FINDING_DEDUPE_GROUP_MAX_BYTES
      )
        break;
    }
  }
  return group;
}

/** Convex search uses at most 16 terms, so each field gets a fixed share. */
const dedupeSearchText = (
  report: Pick<FindingIdentitySource, "title" | "endpoint" | "cwe">,
) => {
  const terms = (value: string | null | undefined, limit: number) =>
    (value ?? "")
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .slice(0, limit);
  return [
    ...terms(report.title, 8),
    ...terms(report.endpoint, 6),
    ...terms(report.cwe, 2),
  ].join(" ");
};

/** Best text matches in the project, whatever their age. */
async function relevantDedupeFindings(
  ctx: FindingReadCtx,
  userId: string,
  projectId: Id<"projects">,
  report: FindingIdentitySource,
) {
  const matches: Doc<"findings">[] = [];
  const search = dedupeSearchText(report);
  if (!search) return matches;
  let bytes = 0;
  for await (const finding of getFindingsBySearch(ctx, userId, search, {
    projectId,
  })) {
    matches.push(finding);
    bytes += getConvexSize(finding);
    if (
      matches.length >= FINDING_DEDUPE_RELEVANT_LIMIT ||
      bytes >= FINDING_DEDUPE_RELEVANT_MAX_BYTES
    )
      break;
  }
  return matches;
}

/** Shared by the context query and create mutation so their snapshots agree. */
async function dedupeCandidates(
  ctx: FindingReadCtx,
  userId: string,
  chatId: string,
  dedupeKey: string,
  projectId?: Id<"projects">,
  report?: FindingIdentitySource,
) {
  const [recent, group, relevant] = await Promise.all([
    recentDedupeFindings(ctx, userId, chatId, projectId),
    dedupeGroupFindings(ctx, userId, chatId, dedupeKey, projectId),
    projectId && report
      ? relevantDedupeFindings(ctx, userId, projectId, report)
      : [],
  ]);
  return mergeFindingDedupeCandidates(
    mergeFindingDedupeCandidates(recent, group),
    relevant,
  );
}

async function ensureFindingSourceIncremented(
  ctx: MutationCtx,
  userId: string,
  chatId: string,
  chatTitle: string,
  timestamp: number,
) {
  const source = await getFindingSource(ctx, userId, chatId);
  if (source) {
    await ctx.db.patch(source._id, {
      chat_title: chatTitle,
      finding_count: source.finding_count + 1,
      latest_finding_at: Math.max(source.latest_finding_at, timestamp),
    });
  } else {
    await ctx.db.insert("finding_sources", {
      user_id: userId,
      chat_id: chatId,
      chat_title: chatTitle,
      finding_count: 1,
      latest_finding_at: timestamp,
    });
  }
}

async function reconcileFindingSourceAfterRemoval(
  ctx: MutationCtx,
  userId: string,
  chatId: string,
) {
  const source = await getFindingSource(ctx, userId, chatId);
  if (!source) return;
  const latestRemaining = await ctx.db
    .query("findings")
    .withIndex("by_user_chat_created", (q) =>
      q.eq("user_id", userId).eq("chat_id", chatId),
    )
    .order("desc")
    .first();
  if (latestRemaining) {
    await ctx.db.patch(source._id, {
      finding_count: Math.max(1, source.finding_count - 1),
      latest_finding_at: latestRemaining.created_at,
    });
  } else {
    await ctx.db.delete(source._id);
  }
}

/** Aliases only serve project scans, so a detached finding drops them. */
async function moveDedupeAliases(
  ctx: MutationCtx,
  finding: Doc<"findings">,
  projectId: Id<"projects"> | undefined,
) {
  const aliases = await ctx.db
    .query("finding_dedupe_aliases")
    .withIndex("by_finding_id", (q) => q.eq("finding_id", finding.finding_id))
    .collect();
  for (const alias of aliases) {
    if (alias.user_id !== finding.user_id) continue;
    if (projectId) await ctx.db.patch(alias._id, { project_id: projectId });
    else await ctx.db.delete(alias._id);
  }
}

/** Oldest other scan that can own the finding once `leavingChatId` is gone. */
async function findNextOwner(
  ctx: MutationCtx,
  finding: Doc<"findings">,
  leavingChatId: string,
  canOwn: (chat: Doc<"chats">) => boolean = () => true,
) {
  for await (const occurrence of ctx.db
    .query("finding_occurrences")
    .withIndex("by_finding_seen", (q) =>
      q.eq("finding_id", finding.finding_id),
    )) {
    if (
      occurrence.user_id !== finding.user_id ||
      occurrence.chat_id === leavingChatId
    )
      continue;
    const chat = await getChat(ctx, occurrence.chat_id);
    if (chat && chat.user_id === finding.user_id && canOwn(chat))
      return { occurrence, chat };
  }
  return null;
}

/**
 * Update a surviving finding after one of its occurrences was deleted. Reads
 * only the ends of the history: a daily scan can leave hundreds of rows.
 * Never changes updated_at.
 */
async function settleRemovedOccurrence(
  ctx: MutationCtx,
  finding: Doc<"findings">,
  nextOwner: Awaited<ReturnType<typeof findNextOwner>>,
) {
  const history = () =>
    ctx.db
      .query("finding_occurrences")
      .withIndex("by_finding_seen", (q) =>
        q.eq("finding_id", finding.finding_id),
      );
  const oldest = await history().order("asc").first();
  const newest = await history().order("desc").first();
  if (!oldest || !newest) return;
  const projectChanged =
    nextOwner !== null && nextOwner.chat.project_id !== finding.project_id;
  await ctx.db.patch(finding._id, {
    first_seen_at: oldest.seen_at,
    last_seen_at: newest.seen_at,
    seen_count: Math.max(1, (finding.seen_count ?? 1) - 1),
    ...(nextOwner
      ? {
          chat_id: nextOwner.occurrence.chat_id,
          message_id: nextOwner.occurrence.message_id,
          tool_call_id: nextOwner.occurrence.tool_call_id,
          ...(projectChanged ? { project_id: nextOwner.chat.project_id } : {}),
        }
      : {}),
  });
  if (projectChanged) {
    await moveDedupeAliases(ctx, finding, nextOwner.chat.project_id);
  }
  if (nextOwner)
    await ensureFindingSourceIncremented(
      ctx,
      finding.user_id,
      nextOwner.chat.id,
      nextOwner.chat.title,
      finding.created_at,
    );
}

async function recordProjectOccurrence(
  ctx: MutationCtx,
  {
    existing,
    chat,
    userId,
    messageId,
    toolCallId,
    severity,
    evidenceStatus,
    now,
  }: {
    existing: Doc<"findings">;
    chat: Doc<"chats">;
    userId: string;
    messageId: string;
    toolCallId: string;
    severity: Doc<"findings">["severity"];
    evidenceStatus?: Doc<"findings">["evidence_status"];
    now: number;
  },
) {
  if (existing.chat_id === chat.id) {
    return { duplicate: true as const };
  }
  const existingInChat = await ctx.db
    .query("finding_occurrences")
    .withIndex("by_finding_chat", (q) =>
      q.eq("finding_id", existing.finding_id).eq("chat_id", chat.id),
    )
    .first();
  if (existingInChat) {
    return { duplicate: true as const };
  }

  // Backfill the original occurrence row when collapsing onto a legacy finding
  // or a standalone finding that was later moved into a project.
  const originOccurrence = await ctx.db
    .query("finding_occurrences")
    .withIndex("by_finding_chat", (q) =>
      q.eq("finding_id", existing.finding_id).eq("chat_id", existing.chat_id),
    )
    .first();
  if (!originOccurrence) {
    const originChat = await getChat(ctx, existing.chat_id);
    const originSource = originChat
      ? null
      : await getFindingSource(ctx, userId, existing.chat_id);
    await ctx.db.insert("finding_occurrences", {
      finding_id: existing.finding_id,
      user_id: userId,
      ...(existing.project_id ? { project_id: existing.project_id } : {}),
      chat_id: existing.chat_id,
      chat_title:
        originChat?.title ?? originSource?.chat_title ?? "Deleted chat",
      message_id: existing.message_id,
      tool_call_id: existing.tool_call_id,
      seen_at: existing.first_seen_at ?? existing.created_at,
      severity: existing.severity,
      ...(existing.evidence_status
        ? { evidence_status: existing.evidence_status }
        : {}),
    });
  }

  await ctx.db.insert("finding_occurrences", {
    finding_id: existing.finding_id,
    user_id: userId,
    ...(chat.project_id ? { project_id: chat.project_id } : {}),
    chat_id: chat.id,
    chat_title: chat.title,
    message_id: messageId,
    tool_call_id: toolCallId,
    seen_at: now,
    severity,
    ...(evidenceStatus ? { evidence_status: evidenceStatus } : {}),
  });

  const firstSeenAt = existing.first_seen_at ?? existing.created_at;
  const lastSeenAt = Math.max(
    existing.last_seen_at ?? existing.created_at,
    now,
  );
  const seenCount = (existing.seen_count ?? 1) + 1;
  // Never modify updated_at, text, severity, or status on rescan.
  await ctx.db.patch(existing._id, {
    first_seen_at: firstSeenAt,
    last_seen_at: lastSeenAt,
    seen_count: seenCount,
  });

  return {
    duplicate: false as const,
    firstSeenAt,
    lastSeenAt,
    seenCount,
  };
}

/**
 * Project scope is opt-in per call: the caller owns the rollout decision, and
 * a caller that omits it keeps chat-scoped comparison and report access.
 */
const projectFindingsArg = v.optional(v.boolean());
const findingProjectScope = (
  chat: Doc<"chats">,
  args: { projectFindings?: boolean },
) => (args.projectFindings ? chat.project_id : undefined);

const findStrictDuplicate = (
  report: FindingIdentitySource,
  candidates: Doc<"findings">[],
) => candidates.find((finding) => sameFindingIdentity(report, finding));

export const getFindingDedupeContextForBackend = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    dedupeKey: v.string(),
    // Optional for older callers. Without a valid report, no exact match is
    // claimed and every candidate goes to semantic comparison.
    report: v.optional(v.any()),
    projectFindings: projectFindingsArg,
  },
  returns: v.object({
    exact_duplicate_id: v.union(v.string(), v.null()),
    candidates: v.array(
      v.object({
        finding_id: v.string(),
        updated_at: v.number(),
        summary: v.string(),
      }),
    ),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const chat = await getChat(ctx, args.chatId);
    if (
      !chat ||
      chat.user_id !== args.userId ||
      chat.deletion_started_at ||
      chat.canceled_at
    ) {
      throw new ConvexError("The source chat is no longer available.");
    }
    await assertUserCanAccessChatHistory(ctx, args.userId);
    const parsed =
      args.report === undefined
        ? undefined
        : createVulnerabilityReportInputSchema.safeParse(args.report);
    const report = parsed?.success ? parsed.data : undefined;
    // Derive the group from the validated report exactly as the create mutation
    // does, so both read the same candidates for the comparison snapshot.
    const findings = await dedupeCandidates(
      ctx,
      args.userId,
      args.chatId,
      report ? createFindingDedupeKey(report) : args.dedupeKey,
      findingProjectScope(chat, args),
      report,
    );
    const exact = report ? findStrictDuplicate(report, findings) : undefined;
    return {
      exact_duplicate_id: exact?.finding_id ?? null,
      candidates: findings.map((finding) => ({
        finding_id: finding.finding_id,
        updated_at: finding.updated_at,
        summary: findingComparisonSummary(finding),
      })),
    };
  },
});

/** Analytics only. Returns a category, never the matching finding or site. */
export const getEarlierChatMatchForBackend = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    target: v.string(),
    cwe: v.optional(v.string()),
  },
  returns: v.union(
    v.literal("none"),
    v.literal("same_site"),
    v.literal("same_weakness"),
    v.literal("unknown"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    await assertUserCanAccessChatHistory(ctx, args.userId);
    const { page, isDone } = await ctx.db
      .query("findings")
      .withIndex("by_user_and_created", (q) => q.eq("user_id", args.userId))
      .order("desc")
      .paginate({
        numItems: EARLIER_CHAT_MATCH_ROWS,
        cursor: null,
        maximumBytesRead: EARLIER_CHAT_MATCH_MAX_BYTES,
      });
    return classifyEarlierChatMatch(
      args,
      page.filter((finding) => finding.chat_id !== args.chatId),
      isDone,
    );
  },
});

export const createFindingForBackend = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    messageId: v.string(),
    toolCallId: v.string(),
    report: v.any(),
    comparisonSnapshot: v.optional(v.array(dedupeVersionValidator)),
    semanticDuplicateId: v.optional(v.string()),
    evidenceVerification: v.optional(
      v.object({
        checked_refs: v.array(v.string()),
        unavailable_refs: v.array(v.string()),
        warning: v.optional(v.string()),
      }),
    ),
    projectFindings: projectFindingsArg,
  },
  returns: v.union(
    v.object({
      success: v.literal(true),
      finding_id: v.string(),
      title: v.string(),
      target: v.string(),
      endpoint: v.optional(v.string()),
      severity: findingSeverityArgValidator,
      cvss_score: v.number(),
      warning: v.optional(v.string()),
      occurrence_recorded: v.optional(v.literal(true)),
      seen_count: v.optional(v.number()),
      first_seen_at: v.optional(v.number()),
      last_seen_at: v.optional(v.number()),
    }),
    v.object({
      success: v.literal(false),
      error: v.union(v.literal("validation"), v.literal("chat_not_found")),
      message: v.string(),
    }),
    v.object({
      success: v.literal(false),
      error: v.literal("duplicate"),
      duplicate_of: v.string(),
      message: v.string(),
    }),
    v.object({
      success: v.literal(false),
      error: v.literal("comparison_stale"),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const parsed = createVulnerabilityReportInputSchema.safeParse(args.report);
    if (!parsed.success) {
      return {
        success: false as const,
        error: "validation" as const,
        message: `The vulnerability report did not pass validation. Check fields: ${[...new Set(parsed.error.issues.map((issue) => issue.path[0]))].join(", ")}. Confidence, counterevidence and severity-change conditions are required; low/medium confidence needs a rationale.`,
      };
    }

    const chat = await getChat(ctx, args.chatId);
    if (
      !chat ||
      chat.user_id !== args.userId ||
      chat.deletion_started_at ||
      chat.canceled_at
    ) {
      return {
        success: false as const,
        error: "chat_not_found" as const,
        message: "The source chat is no longer available.",
      };
    }

    await assertUserCanAccessChatHistory(ctx, args.userId);
    const evidenceVerification = args.evidenceVerification
      ? evidenceVerificationSchema.parse(args.evidenceVerification)
      : undefined;
    const input = parsed.data;
    const dedupeKey = createFindingDedupeKey(input);
    const cvss = calculateCvss31(input.cvss_breakdown);
    const now = Date.now();
    const projectId = findingProjectScope(chat, args);
    // These indexed reads participate in Convex OCC: a concurrent create,
    // correction or deletion invalidates the model's comparison before commit.
    const current = await dedupeCandidates(
      ctx,
      args.userId,
      args.chatId,
      dedupeKey,
      projectId,
      input,
    );
    const duplicate = findStrictDuplicate(input, current);

    if (duplicate) {
      const saved = {
        success: true as const,
        ...(evidenceVerification?.warning
          ? { warning: evidenceVerification.warning }
          : {}),
        finding_id: duplicate.finding_id,
        title: duplicate.title,
        target: duplicate.target,
        ...(duplicate.endpoint ? { endpoint: duplicate.endpoint } : {}),
        severity: duplicate.severity,
        cvss_score: duplicate.cvss_score,
      };
      // The caller repeats a call whose reply was lost. The finding that call
      // already saved is its result, not a duplicate of itself.
      if (
        duplicate.message_id === args.messageId &&
        duplicate.tool_call_id === args.toolCallId
      )
        return saved;
      if (projectId && duplicate.project_id === projectId) {
        const occ = await recordProjectOccurrence(ctx, {
          existing: duplicate,
          chat,
          userId: args.userId,
          messageId: args.messageId,
          toolCallId: args.toolCallId,
          severity: cvss.severity,
          evidenceStatus: input.evidence_status,
          now,
        });
        if (!occ.duplicate) {
          return {
            ...saved,
            occurrence_recorded: true as const,
            seen_count: occ.seenCount,
            first_seen_at: occ.firstSeenAt,
            last_seen_at: occ.lastSeenAt,
          };
        }
      }
      return {
        success: false as const,
        error: "duplicate" as const,
        duplicate_of: duplicate.finding_id,
        message:
          "A matching finding already exists in this chat. Use get_report to inspect it; use update_vulnerability_report for new evidence.",
      };
    }

    if (args.comparisonSnapshot) {
      if (
        !sameFindingDedupeVersions(
          args.comparisonSnapshot,
          findingDedupeVersions(current),
        )
      ) {
        return { success: false as const, error: "comparison_stale" as const };
      }
      if (args.semanticDuplicateId) {
        const match = current.find(
          (finding) => finding.finding_id === args.semanticDuplicateId,
        );
        if (!match) {
          return {
            success: false as const,
            error: "validation" as const,
            message: "The duplicate comparison is invalid.",
          };
        }
        if (projectId && match.project_id === projectId) {
          const occ = await recordProjectOccurrence(ctx, {
            existing: match,
            chat,
            userId: args.userId,
            messageId: args.messageId,
            toolCallId: args.toolCallId,
            severity: cvss.severity,
            evidenceStatus: input.evidence_status,
            now,
          });
          if (!occ.duplicate) {
            return {
              success: true as const,
              occurrence_recorded: true as const,
              ...(evidenceVerification?.warning
                ? { warning: evidenceVerification.warning }
                : {}),
              finding_id: match.finding_id,
              title: match.title,
              target: match.target,
              ...(match.endpoint ? { endpoint: match.endpoint } : {}),
              severity: match.severity,
              cvss_score: match.cvss_score,
              seen_count: occ.seenCount,
              first_seen_at: occ.firstSeenAt,
              last_seen_at: occ.lastSeenAt,
            };
          }
        }
        return {
          success: false as const,
          error: "duplicate" as const,
          duplicate_of: match.finding_id,
          message:
            "This root cause is already reported in this chat. Use get_report to inspect it; use update_vulnerability_report for new evidence.",
        };
      }
    } else if (args.semanticDuplicateId) {
      return {
        success: false as const,
        error: "validation" as const,
        message: "The duplicate comparison is invalid.",
      };
    }

    const findingId = crypto.randomUUID();
    const method = input.method?.toUpperCase();
    const category = deriveFindingCategory({
      cwe: input.cwe,
      title: input.title,
    });

    await ctx.db.insert("findings", {
      finding_id: findingId,
      user_id: args.userId,
      chat_id: args.chatId,
      ...(chat.project_id ? { project_id: chat.project_id } : {}),
      ...(input.evidence_status
        ? {
            evidence_status: input.evidence_status,
            evidence_status_reason: input.evidence_status_reason,
          }
        : {}),
      message_id: args.messageId,
      tool_call_id: args.toolCallId,
      title: input.title,
      description: input.description,
      impact: input.impact,
      target: input.target,
      technical_analysis: input.technical_analysis,
      poc_description: input.poc_description,
      poc_script_code: input.poc_script_code,
      remediation_steps: input.remediation_steps,
      evidence: input.evidence,
      ...(input.evidence_refs ? { evidence_refs: input.evidence_refs } : {}),
      ...(evidenceVerification
        ? { evidence_verification: evidenceVerification }
        : {}),
      assumptions: input.assumptions,
      ...(input.confidence ? { confidence: input.confidence } : {}),
      ...(input.confidence_rationale
        ? { confidence_rationale: input.confidence_rationale }
        : {}),
      ...(input.counterevidence
        ? { counterevidence: input.counterevidence }
        : {}),
      ...(input.severity_change_conditions
        ? { severity_change_conditions: input.severity_change_conditions }
        : {}),
      fix_effort: input.fix_effort,
      cvss_breakdown: input.cvss_breakdown,
      cvss_score: cvss.score,
      cvss_vector: cvss.vector,
      severity: cvss.severity,
      severity_rank: FINDING_SEVERITY_RANK[cvss.severity],
      category,
      status: "active",
      ...(input.endpoint ? { endpoint: input.endpoint } : {}),
      ...(method ? { method } : {}),
      ...(input.cve ? { cve: input.cve } : {}),
      ...(input.cwe ? { cwe: input.cwe } : {}),
      ...(input.code_locations ? { code_locations: input.code_locations } : {}),
      dedupe_key: dedupeKey,
      search_text: createFindingSearchText(
        input,
        FINDING_CATEGORY_LABELS[category],
      ),
      created_at: now,
      updated_at: now,
      first_seen_at: now,
      last_seen_at: now,
      seen_count: 1,
    });

    if (projectId) {
      await ctx.db.insert("finding_occurrences", {
        finding_id: findingId,
        user_id: args.userId,
        project_id: projectId,
        chat_id: args.chatId,
        chat_title: chat.title,
        message_id: args.messageId,
        tool_call_id: args.toolCallId,
        seen_at: now,
        severity: cvss.severity,
        ...(input.evidence_status
          ? { evidence_status: input.evidence_status }
          : {}),
      });
    }

    await ensureFindingSourceIncremented(
      ctx,
      args.userId,
      args.chatId,
      chat.title,
      now,
    );

    return {
      success: true as const,
      ...(evidenceVerification?.warning
        ? { warning: evidenceVerification.warning }
        : {}),
      finding_id: findingId,
      title: input.title,
      target: input.target,
      ...(input.endpoint ? { endpoint: input.endpoint } : {}),
      severity: cvss.severity,
      cvss_score: cvss.score,
    };
  },
});

async function resolveFindingChatTitle(
  ctx: QueryCtx,
  userId: string,
  chatId: string,
): Promise<string> {
  // Prefer compact, write-quiet finding_sources rows so live finding queries
  // avoid subscribing to frequently mutated chats documents.
  const source = await getFindingSource(ctx, userId, chatId);
  if (source) return source.chat_title;
  const chat = await getChat(ctx, chatId);
  return chat?.title ?? "Deleted chat";
}

export const getFinding = query({
  args: { findingId: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    const finding = await getFindingByPublicId(ctx, args.findingId);
    if (!finding || finding.user_id !== identity.subject) return null;

    const chatTitle = await resolveFindingChatTitle(
      ctx,
      identity.subject,
      finding.chat_id,
    );
    return toFindingDetail(finding, chatTitle);
  },
});

/**
 * Projected single-finding subscription for inline chat transcript cards
 * (`SavedFindingCard`). Omits full report prose, evidence, PoC code, and
 * correction history (~8-60 KB -> ~400-600 B) and avoids chat-title lookup
 * and non-card reactive updates.
 */
export const getFindingCardSummary = query({
  args: { findingId: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    const finding = await getFindingByPublicId(ctx, args.findingId);
    if (!finding || finding.user_id !== identity.subject) return null;

    const disposition = getFindingDisposition(finding);
    return {
      finding_id: finding.finding_id,
      title: finding.title,
      target: finding.target,
      ...(finding.endpoint ? { endpoint: finding.endpoint } : {}),
      severity: finding.severity,
      cvss_score: finding.cvss_score,
      status: finding.status ?? ("active" as const),
      ...(finding.seen_count !== undefined
        ? { seen_count: finding.seen_count }
        : {}),
      ...(finding.evidence_status
        ? { evidence_status: finding.evidence_status }
        : {}),
      ...(disposition ? { disposition } : {}),
      has_evidence_warning: Boolean(finding.evidence_verification?.warning),
    };
  },
});

export const listFindingOccurrences = query({
  args: { findingId: v.string() },
  returns: v.array(
    v.object({
      occurrence_id: v.string(),
      finding_id: v.string(),
      chat_id: v.string(),
      chat_title: v.string(),
      chat_deleted: v.boolean(),
      message_id: v.string(),
      seen_at: v.number(),
      severity: v.optional(findingSeverityArgValidator),
      evidence_status: v.optional(
        v.union(
          v.literal("source_review_only"),
          v.literal("runtime_reproduced"),
          v.literal("inconclusive"),
        ),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    const finding = await getFindingByPublicId(ctx, args.findingId);
    if (!finding || finding.user_id !== identity.subject) return [];

    const rows = await ctx.db
      .query("finding_occurrences")
      .withIndex("by_finding_seen", (q) =>
        q.eq("finding_id", finding.finding_id),
      )
      .order("desc")
      .take(MAX_FINDING_OCCURRENCES_LIST);
    const owned = rows.filter((row) => row.user_id === identity.subject);

    if (owned.length === 0) {
      const chat = await getChat(ctx, finding.chat_id);
      const chatDeleted = !chat || Boolean(chat.deletion_started_at);
      return [
        {
          occurrence_id: `origin:${finding.finding_id}`,
          finding_id: finding.finding_id,
          chat_id: finding.chat_id,
          chat_title: chatDeleted ? "Deleted chat" : chat.title,
          chat_deleted: chatDeleted,
          message_id: finding.message_id,
          seen_at: finding.first_seen_at ?? finding.created_at,
          severity: finding.severity,
          ...(finding.evidence_status
            ? { evidence_status: finding.evidence_status }
            : {}),
        },
      ];
    }

    const uniqueChatIds = Array.from(new Set(owned.map((row) => row.chat_id)));
    const chatsById = new Map(
      await Promise.all(
        uniqueChatIds.map(
          async (chatId) => [chatId, await getChat(ctx, chatId)] as const,
        ),
      ),
    );

    return owned.map((row) => {
      const chat = chatsById.get(row.chat_id);
      const chatDeleted =
        !chat ||
        chat.user_id !== identity.subject ||
        Boolean(chat.deletion_started_at);
      return {
        occurrence_id: row._id as string,
        finding_id: row.finding_id,
        chat_id: row.chat_id,
        chat_title: chatDeleted ? "Deleted chat" : chat.title,
        chat_deleted: chatDeleted,
        message_id: row.message_id,
        seen_at: row.seen_at,
        ...(row.severity ? { severity: row.severity } : {}),
        ...(row.evidence_status
          ? { evidence_status: row.evidence_status }
          : {}),
      };
    });
  },
});

export const listFindings = query({
  args: {
    paginationOpts: paginationOptsValidator,
    search: v.optional(v.string()),
    severity: v.optional(findingSeverityArgValidator),
    category: v.optional(findingCategoryArgValidator),
    status: v.optional(findingStatusArgValidator),
    chatId: v.optional(v.string()),
    projectId: v.optional(v.id("projects")),
    // Search results stay in relevance order whatever the sort.
    sort: v.optional(v.union(v.literal("newest"), v.literal("severity"))),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { page: [], isDone: true, continueCursor: "" };
    }
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    if (args.projectId) {
      const project = await ctx.db.get(args.projectId);
      if (
        !project ||
        project.user_id !== identity.subject ||
        project.deletion_started_at !== undefined
      ) {
        return { page: [], isDone: true, continueCursor: "" };
      }
      if (args.chatId)
        throw new ConvexError(
          "Choose a project or source chat filter, not both",
        );
    }
    const search = normalizeSearchText(args.search);
    let result: PaginationResult<Doc<"findings">>;

    if (search) {
      result = await getFindingsBySearch(
        ctx,
        identity.subject,
        search,
        args,
      ).paginate(args.paginationOpts);
    } else if (args.sort === "severity" && !args.severity) {
      // With a severity filter every row has one rank, so the newest-first
      // facet indexes below already give this order.
      result = await getFindingsBySeverityRank(ctx, identity.subject, args)
        .order("desc")
        .paginate({
          ...args.paginationOpts,
          maximumBytesRead: SEVERITY_SORT_MAX_BYTES,
        });
    } else {
      result = await getFindingsByFacets(ctx, identity.subject, args)
        .order("desc")
        .paginate(args.paginationOpts);
    }

    const uniqueChatIds = Array.from(
      new Set(result.page.map((finding) => finding.chat_id)),
    );
    let summaries: Array<ReturnType<typeof toFindingSummary> | null>;

    if (args.projectId) {
      const chatsById = new Map(
        await Promise.all(
          uniqueChatIds.map(
            async (chatId) => [chatId, await getChat(ctx, chatId)] as const,
          ),
        ),
      );
      summaries = result.page.map((finding) => {
        const chat = chatsById.get(finding.chat_id);
        // Membership synchronization is batched. Never show a stale old-project
        // result while a move/detach is still catching up.
        if (
          !chat ||
          chat.project_id !== args.projectId ||
          chat.user_id !== identity.subject
        ) {
          return null;
        }
        return toFindingSummary(finding, chat.title);
      });
    } else {
      // Read synced chat titles from compact finding_sources rows so
      // listFindings avoids subscribing to full chats docs on every page.
      const sourcesByChatId = new Map(
        await Promise.all(
          uniqueChatIds.map(
            async (chatId) =>
              [
                chatId,
                await getFindingSource(ctx, identity.subject, chatId),
              ] as const,
          ),
        ),
      );
      summaries = result.page.map((finding) => {
        const source = sourcesByChatId.get(finding.chat_id);
        return toFindingSummary(finding, source?.chat_title ?? "Deleted chat");
      });
    }

    // Keep splitCursor and pageStatus with the cursors: usePaginatedQuery
    // splits a page that outgrew its read budget only when it is told to.
    return { ...result, page: summaries.filter((row) => row !== null) };
  },
});

/**
 * Totals for the filters listFindings takes, not for the pages a client has
 * loaded. Convex has no count operator, so this reads the matching index
 * range. The row and byte bounds keep an unusually large account inside one
 * query's read budget; `truncated` then marks every number as a lower bound.
 *
 * A project total follows each finding's stored project_id, as the index
 * does, and reads no chats. After a chat moves between projects it can differ
 * from the list, which hides stale rows at once, until the membership sync
 * has rewritten those findings.
 */
export const getFindingCounts = query({
  args: {
    search: v.optional(v.string()),
    severity: v.optional(findingSeverityArgValidator),
    category: v.optional(findingCategoryArgValidator),
    status: v.optional(findingStatusArgValidator),
    projectId: v.optional(v.id("projects")),
  },
  returns: v.object({
    active: v.number(),
    closed: v.number(),
    active_by_severity: v.object({
      critical: v.number(),
      high: v.number(),
      medium: v.number(),
      low: v.number(),
      info: v.number(),
    }),
    truncated: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const counts = {
      active: 0,
      closed: 0,
      active_by_severity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
      truncated: false,
    };
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return counts;
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    if (args.projectId) {
      const project = await ctx.db.get(args.projectId);
      if (
        !project ||
        project.user_id !== identity.subject ||
        project.deletion_started_at !== undefined
      )
        return counts;
    }
    const search = normalizeSearchText(args.search);
    // The default list order (best matches for a search, otherwise newest
    // first), so a truncated count covers the findings that list shows first.
    const findings = search
      ? getFindingsBySearch(ctx, identity.subject, search, args)
      : getFindingsByFacets(ctx, identity.subject, args).order("desc");

    let rows = 0;
    let bytes = 0;
    for await (const finding of findings) {
      if (rows >= MAX_FINDING_COUNT_ROWS || bytes >= MAX_FINDING_COUNT_BYTES) {
        counts.truncated = true;
        break;
      }
      rows += 1;
      bytes += getConvexSize(finding);
      if (finding.status === "closed") counts.closed += 1;
      else {
        counts.active += 1;
        counts.active_by_severity[finding.severity] += 1;
      }
    }
    return counts;
  },
});

export const getFindingSourceChats = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    const sources = await ctx.db
      .query("finding_sources")
      .withIndex("by_user_and_latest", (q) => q.eq("user_id", identity.subject))
      .order("desc")
      .take(MAX_FINDING_SOURCE_CHATS);

    return sources.map((source) => ({
      chat_id: source.chat_id,
      chat_title: source.chat_title,
    }));
  },
});

export const closeFinding = mutation({
  args: {
    findingId: v.string(),
    reason: findingClosureReasonArgValidator,
    context: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: "UNAUTHORIZED", message: "Unauthorized" });
    }
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    const parsed = closeFindingInputSchema.safeParse({
      reason: args.reason,
      context: args.context,
    });
    if (!parsed.success) {
      throw new ConvexError({
        code: "INVALID_CLOSURE",
        message: parsed.error.issues[0]?.message ?? "Invalid closure details",
      });
    }

    const finding = await getFindingByPublicId(ctx, args.findingId);
    if (!finding) return { closed: false, not_found: true };
    if (finding.user_id !== identity.subject) {
      throw new ConvexError({
        code: "ACCESS_DENIED",
        message: "Access denied",
      });
    }
    if (finding.status === "closed") {
      return { closed: false, already_closed: true };
    }

    const now = Date.now();
    await ctx.db.patch(finding._id, {
      status: "closed",
      category:
        finding.category ??
        deriveFindingCategory({ cwe: finding.cwe, title: finding.title }),
      closure_reason: parsed.data.reason,
      closure_context: parsed.data.context,
      closed_at: now,
      updated_at: now,
    });

    return { closed: true, closed_at: now };
  },
});

/**
 * Remove a deleted finding's cards from one message: the card at `source`, and
 * every update card naming the finding. Shared chats freeze and order messages
 * by `update_time`, so it must stay unchanged.
 */
async function scrubFindingCards(
  ctx: MutationCtx,
  args: {
    messageId: string;
    userId: string;
    findingId: string;
    source?: { chat_id: string; tool_call_id: string };
  },
) {
  const message = await ctx.db
    .query("messages")
    .withIndex("by_message_id", (q) => q.eq("id", args.messageId))
    .first();
  if (!message || message.user_id !== args.userId) return;
  const sourceToolCallId =
    args.source?.chat_id === message.chat_id
      ? args.source.tool_call_id
      : undefined;
  const parts = message.parts.filter(
    (part: any) =>
      !(
        (sourceToolCallId !== undefined &&
          part?.toolCallId === sourceToolCallId) ||
        (part?.type === "tool-update_vulnerability_report" &&
          part.input?.finding_id === args.findingId)
      ),
  );
  if (parts.length !== message.parts.length) {
    await preserveHeldVersion(
      ctx.db,
      "messages",
      message,
      "findings:deleteFinding",
    );
    await ctx.db.patch(message._id, { parts });
  }
}

/** One message per transaction: a finding can be updated in many large ones. */
export const scrubFindingCardsFromMessage = internalMutation({
  args: { messageId: v.string(), userId: v.string(), findingId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await scrubFindingCards(ctx, args);
    return null;
  },
});

export const deleteFinding = mutation({
  args: { findingId: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: "UNAUTHORIZED", message: "Unauthorized" });
    }
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    const finding = await getFindingByPublicId(ctx, args.findingId);
    if (!finding) return { deleted: false };
    if (finding.user_id !== identity.subject) {
      throw new ConvexError({
        code: "ACCESS_DENIED",
        message: "Access denied",
      });
    }

    await scrubFindingCards(ctx, {
      messageId: finding.message_id,
      userId: identity.subject,
      findingId: finding.finding_id,
      source: finding,
    });
    const updatedMessageIds = new Set(
      [...(finding.correction_history ?? []), finding.last_update].flatMap(
        (update) => (update ? [update.message_id] : []),
      ),
    );
    updatedMessageIds.delete(finding.message_id);
    for (const messageId of updatedMessageIds) {
      await ctx.scheduler.runAfter(
        0,
        internal.findings.scrubFindingCardsFromMessage,
        {
          messageId,
          userId: identity.subject,
          findingId: finding.finding_id,
        },
      );
    }

    await ctx.db.delete(finding._id);
    await ctx.scheduler.runAfter(0, internal.findingRetests.deleteForFinding, {
      findingId: finding.finding_id,
      userId: identity.subject,
    });
    await ctx.scheduler.runAfter(
      0,
      internal.findingAgentRetests.deleteForFinding,
      { findingId: finding.finding_id, userId: identity.subject },
    );
    await ctx.scheduler.runAfter(0, internal.findingHunts.deleteForFinding, {
      findingId: finding.finding_id,
      userId: identity.subject,
    });
    await ctx.scheduler.runAfter(
      0,
      internal.findingIndependentChecks.deleteForFinding,
      { findingId: finding.finding_id, userId: identity.subject },
    );
    await ctx.scheduler.runAfter(
      0,
      internal.findingBountyReports.deleteForFinding,
      { findingId: finding.finding_id, userId: identity.subject },
    );
    await ctx.scheduler.runAfter(
      0,
      internal.findings.deleteOccurrencesForFinding,
      { findingId: finding.finding_id, userId: identity.subject },
    );

    await reconcileFindingSourceAfterRemoval(
      ctx,
      identity.subject,
      finding.chat_id,
    );
    return { deleted: true };
  },
});

/** Clean up occurrences, scrubbed tool cards, and dedupe aliases for a deleted finding. */
export const deleteOccurrencesForFinding = internalMutation({
  args: { findingId: v.string(), userId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const occurrences = await ctx.db
      .query("finding_occurrences")
      .withIndex("by_finding_seen", (q) => q.eq("finding_id", args.findingId))
      .take(OCCURRENCE_CLEANUP_BATCH_SIZE + 1);
    const ownedOccurrences = occurrences
      .slice(0, OCCURRENCE_CLEANUP_BATCH_SIZE)
      .filter((row) => row.user_id === args.userId);
    for (const occ of ownedOccurrences) {
      await scrubFindingCards(ctx, {
        messageId: occ.message_id,
        userId: args.userId,
        findingId: args.findingId,
        source: occ,
      });
      await ctx.db.delete(occ._id);
    }

    const aliases = await ctx.db
      .query("finding_dedupe_aliases")
      .withIndex("by_finding_id", (q) => q.eq("finding_id", args.findingId))
      .take(OCCURRENCE_CLEANUP_BATCH_SIZE + 1);
    const ownedAliases = aliases
      .slice(0, OCCURRENCE_CLEANUP_BATCH_SIZE)
      .filter((row) => row.user_id === args.userId);
    for (const alias of ownedAliases) {
      await ctx.db.delete(alias._id);
    }

    if (
      (ownedOccurrences.length > 0 &&
        occurrences.length > OCCURRENCE_CLEANUP_BATCH_SIZE) ||
      (ownedAliases.length > 0 &&
        aliases.length > OCCURRENCE_CLEANUP_BATCH_SIZE)
    ) {
      await ctx.scheduler.runAfter(
        0,
        internal.findings.deleteOccurrencesForFinding,
        args,
      );
    }
    return null;
  },
});

const REATTACHED_CHILD_TABLES = [
  "finding_bounty_reports",
  "finding_variant_hunts",
  "finding_agent_retest_runs",
  "finding_independent_checks",
] as const;

/** Reattach finding child records after a surviving canonical finding changes owning chat. */
export const reattachFindingChildChats = internalMutation({
  args: {
    findingId: v.string(),
    userId: v.string(),
    fromChatId: v.string(),
    toChatId: v.string(),
    // Position of the continuation: one table and page per transaction.
    tableIndex: v.optional(v.number()),
    cursor: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const finding = await getFindingByPublicId(ctx, args.findingId);
    if (!finding || finding.user_id !== args.userId) {
      return null;
    }

    const tableIndex = args.tableIndex ?? 0;
    const table = REATTACHED_CHILD_TABLES[tableIndex];
    if (!table) return null;
    const rows =
      table === "finding_bounty_reports"
        ? ctx.db
            .query(table)
            .withIndex("by_finding_and_version", (q) =>
              q.eq("finding_id", args.findingId),
            )
        : ctx.db
            .query(table)
            .withIndex("by_finding_and_started", (q) =>
              q.eq("finding_id", args.findingId),
            );
    const batch = await rows.paginate({
      numItems: REATTACH_CHILD_BATCH_SIZE,
      cursor: args.cursor ?? null,
      // A bounty report row can be near 1 MiB.
      maximumBytesRead: 4_000_000,
    });
    for (const row of batch.page) {
      if (row.user_id === args.userId && row.chat_id !== finding.chat_id) {
        if (
          table === "finding_bounty_reports" ||
          table === "finding_independent_checks"
        ) {
          await ctx.db.patch(row._id, { chat_id: finding.chat_id });
        } else {
          const sourceRow = row as
            Doc<"finding_variant_hunts"> | Doc<"finding_agent_retest_runs">;
          await ctx.db.patch(sourceRow._id, {
            chat_id: finding.chat_id,
            source_chat_id: sourceRow.source_chat_id ?? sourceRow.chat_id,
            ...(sourceRow.status === "running"
              ? {
                  status: "finished" as const,
                  interrupted: true,
                  finished_at: Date.now(),
                  ...(table === "finding_agent_retest_runs"
                    ? { outcome: "inconclusive" as const }
                    : {}),
                }
              : {}),
          });
        }
      }
    }

    if (!batch.isDone || tableIndex + 1 < REATTACHED_CHILD_TABLES.length)
      await ctx.scheduler.runAfter(
        0,
        internal.findings.reattachFindingChildChats,
        {
          findingId: args.findingId,
          userId: args.userId,
          fromChatId: args.fromChatId,
          toChatId: finding.chat_id,
          ...(batch.isDone
            ? { tableIndex: tableIndex + 1 }
            : { tableIndex, cursor: batch.continueCursor }),
        },
      );
    return null;
  },
});

/**
 * Remove one bounded batch of finding_occurrences for a chat being deleted.
 * When a canonical finding still has occurrences in other chats, reattach
 * its chat_id/message_id/tool_call_id to the oldest remaining occurrence so
 * the finding survives deletion of its origin chat without modifying updated_at.
 */
export async function deleteFindingOccurrencesForChatBatch(
  ctx: MutationCtx,
  chat: Doc<"chats">,
): Promise<boolean> {
  const occurrences = await ctx.db
    .query("finding_occurrences")
    .withIndex("by_user_chat", (q) =>
      q.eq("user_id", chat.user_id).eq("chat_id", chat.id),
    )
    .take(OCCURRENCE_CLEANUP_BATCH_SIZE);
  if (occurrences.length === 0) return false;

  for (const occ of occurrences) {
    await ctx.db.delete(occ._id);
    const finding = await getFindingByPublicId(ctx, occ.finding_id);
    if (!finding || finding.user_id !== chat.user_id) continue;
    if (finding.chat_id !== chat.id) {
      await settleRemovedOccurrence(ctx, finding, null);
      continue;
    }
    // Prefer another scan in the finding's current project before falling back
    // to an occurrence outside it (which reconciles project_id and aliases).
    const nextOwner =
      (finding.project_id
        ? await findNextOwner(
            ctx,
            finding,
            chat.id,
            (other) => other.project_id === finding.project_id,
          )
        : null) ?? (await findNextOwner(ctx, finding, chat.id));
    if (nextOwner) await settleRemovedOccurrence(ctx, finding, nextOwner);
  }

  return true;
}

const reportErrorFields = {
  success: v.literal(false),
  error: v.union(
    v.literal("not_found"),
    v.literal("validation"),
    v.literal("conflict"),
    v.literal("duplicate"),
    v.literal("chat_not_found"),
  ),
  message: v.string(),
};
const reportErrorValidator = v.object(reportErrorFields);
const reportSummaryFields = {
  finding_id: v.string(),
  title: v.string(),
  target: v.string(),
  endpoint: v.optional(v.string()),
  severity: findingSeverityArgValidator,
  cvss_score: v.number(),
  category: findingCategoryArgValidator,
  status: findingStatusArgValidator,
  chat_id: v.string(),
  chat_title: v.string(),
  created_at: v.number(),
  updated_at: v.number(),
  first_seen_at: v.optional(v.number()),
  last_seen_at: v.optional(v.number()),
  seen_count: v.optional(v.number()),
  project_id: v.optional(v.id("projects")),
  evidence_status: v.optional(
    v.union(
      v.literal("source_review_only"),
      v.literal("runtime_reproduced"),
      v.literal("inconclusive"),
    ),
  ),
  disposition: v.optional(
    v.object({
      kind: v.union(
        v.literal("dismissed"),
        v.literal("closed"),
        v.literal("corrected"),
      ),
      label: v.string(),
      reason: v.string(),
      decided_at: v.optional(v.number()),
    }),
  ),
};
const reportSummaryValidator = v.object(reportSummaryFields);

const MAX_SUMMARY_FINDING_IDS = 25;

/**
 * Current owner-scoped summaries for the exact IDs a historical report list
 * recorded, so the transcript shows live metadata instead of its snapshot.
 * Missing, deleted or other users' findings are omitted, never guessed.
 */
export const getFindingSummaries = query({
  args: { findingIds: v.array(v.string()) },
  returns: v.array(reportSummaryValidator),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    await assertUserCanAccessChatHistory(ctx, identity.subject);
    if (args.findingIds.length > MAX_SUMMARY_FINDING_IDS)
      throw new ConvexError({
        code: "TOO_MANY_FINDINGS",
        message: `Request at most ${MAX_SUMMARY_FINDING_IDS} findings`,
      });
    const findingIds = [...new Set(args.findingIds)];
    const ownedFindings = (
      await Promise.all(
        findingIds.map(async (findingId) => {
          const finding = await getFindingByPublicId(ctx, findingId);
          return finding && finding.user_id === identity.subject
            ? finding
            : null;
        }),
      )
    ).filter((finding) => finding !== null);
    const uniqueChatIds = [
      ...new Set(ownedFindings.map((finding) => finding.chat_id)),
    ];
    const chatTitles = new Map(
      await Promise.all(
        uniqueChatIds.map(
          async (chatId) =>
            [
              chatId,
              await resolveFindingChatTitle(ctx, identity.subject, chatId),
            ] as const,
        ),
      ),
    );
    return ownedFindings.map((finding) => ({
      ...toFindingSummary(
        finding,
        chatTitles.get(finding.chat_id) ?? "Deleted chat",
      ),
      updated_at: finding.updated_at,
    }));
  },
});
const reportDetailValidator = v.object({
  ...reportSummaryFields,
  description: v.string(),
  impact: v.string(),
  technical_analysis: v.string(),
  poc_description: v.string(),
  poc_script_code: v.string(),
  remediation_steps: v.string(),
  evidence: v.string(),
  evidence_refs: v.optional(v.array(v.string())),
  evidence_verification: v.optional(
    v.object({
      checked_refs: v.array(v.string()),
      unavailable_refs: v.array(v.string()),
      warning: v.optional(v.string()),
    }),
  ),
  assumptions: v.string(),
  evidence_status_reason: v.optional(v.string()),
  confidence: v.optional(
    v.union(v.literal("low"), v.literal("medium"), v.literal("high")),
  ),
  confidence_rationale: v.optional(v.string()),
  correction_history: v.optional(v.array(findingRevisionValidator)),
  correction_count: v.optional(v.number()),
  usefulness_feedback: v.optional(findingFeedbackValidator),
  counterevidence: v.optional(v.string()),
  severity_change_conditions: v.optional(v.string()),
  fix_effort: v.union(
    v.literal("trivial"),
    v.literal("low"),
    v.literal("medium"),
    v.literal("high"),
  ),
  cvss_breakdown: v.object({
    attack_vector: v.union(
      v.literal("N"),
      v.literal("A"),
      v.literal("L"),
      v.literal("P"),
    ),
    attack_complexity: v.union(v.literal("L"), v.literal("H")),
    privileges_required: v.union(
      v.literal("N"),
      v.literal("L"),
      v.literal("H"),
    ),
    user_interaction: v.union(v.literal("N"), v.literal("R")),
    scope: v.union(v.literal("U"), v.literal("C")),
    confidentiality: v.union(v.literal("N"), v.literal("L"), v.literal("H")),
    integrity: v.union(v.literal("N"), v.literal("L"), v.literal("H")),
    availability: v.union(v.literal("N"), v.literal("L"), v.literal("H")),
  }),
  cvss_vector: v.string(),
  method: v.optional(v.string()),
  cve: v.optional(v.string()),
  cwe: v.optional(v.string()),
  code_locations: v.optional(
    v.array(
      v.object({
        file: v.string(),
        start_line: v.number(),
        end_line: v.number(),
        snippet: v.optional(v.string()),
        label: v.optional(v.string()),
        fix_before: v.optional(v.string()),
        fix_after: v.optional(v.string()),
      }),
    ),
  ),
  message_id: v.string(),
  closure_reason: v.optional(findingClosureReasonArgValidator),
  closure_context: v.optional(v.string()),
  closed_at: v.optional(v.number()),
});

const reportNotFound = () => ({
  success: false as const,
  error: "not_found" as const,
  message: "The report is not available in this chat.",
});

export const listReportsForBackend = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    paginationOpts: paginationOptsValidator,
    search: v.optional(v.string()),
    status: v.optional(findingStatusArgValidator),
    projectFindings: projectFindingsArg,
  },
  returns: v.union(
    reportErrorValidator,
    v.object({
      success: v.literal(true),
      reports: v.array(reportSummaryValidator),
      is_done: v.boolean(),
      next_cursor: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    await assertUserCanAccessChatHistory(ctx, args.userId);
    const chat = await getChat(ctx, args.chatId);
    if (!chat || chat.user_id !== args.userId || chat.deletion_started_at)
      return reportNotFound();
    if (
      !Number.isInteger(args.paginationOpts.numItems) ||
      args.paginationOpts.numItems < 1 ||
      args.paginationOpts.numItems > 25 ||
      (args.search?.length ?? 0) > MAX_SEARCH_LENGTH
    ) {
      return {
        success: false as const,
        error: "validation" as const,
        message:
          "Use a page size of 1–25 and search text of at most 200 characters.",
      };
    }
    const search = args.search?.trim();
    const projectId = findingProjectScope(chat, args);
    const reportQuery = search
      ? ctx.db.query("findings").withSearchIndex("search_findings", (q) => {
          let b = q.search("search_text", search).eq("user_id", args.userId);
          b = projectId
            ? b.eq("project_id", projectId)
            : b.eq("chat_id", args.chatId);
          if (args.status) b = b.eq("status", args.status);
          return b;
        })
      : getFindingsByFacets(ctx, args.userId, {
          ...(projectId ? { projectId } : { chatId: args.chatId }),
          status: args.status,
        }).order("desc");
    let page;
    try {
      page = await reportQuery.paginate(args.paginationOpts);
    } catch (error) {
      // Only a rejected continuation should ask the Agent to restart pagination.
      if (
        args.paginationOpts.cursor !== null &&
        ((error instanceof Error &&
          error.message === "Failed to parse cursor") ||
          (error instanceof ConvexError &&
            typeof error.data === "object" &&
            error.data?.isConvexSystemError === true &&
            error.data.paginationError === "InvalidCursor"))
      ) {
        return {
          success: false as const,
          error: "validation" as const,
          message:
            "The report cursor is invalid. Start again without a cursor and use only the next_cursor returned for the same search and status filters.",
        };
      }
      throw error;
    }
    let reports: Array<
      ReturnType<typeof toFindingSummary> & { updated_at: number }
    >;
    if (projectId) {
      const uniqueChatIds = Array.from(
        new Set(page.page.map((f) => f.chat_id)),
      );
      const chatsById = new Map(
        await Promise.all(
          uniqueChatIds.map(async (chatId) =>
            chatId === chat.id
              ? ([chatId, chat] as const)
              : ([chatId, await getChat(ctx, chatId)] as const),
          ),
        ),
      );
      reports = page.page
        .map((f) => {
          const sourceChat = chatsById.get(f.chat_id);
          if (
            !sourceChat ||
            sourceChat.user_id !== args.userId ||
            sourceChat.deletion_started_at ||
            sourceChat.project_id !== projectId
          ) {
            return null;
          }
          return {
            ...toFindingSummary(f, sourceChat.title),
            updated_at: f.updated_at,
          };
        })
        .filter((item) => item !== null);
    } else {
      reports = page.page.map((f) => ({
        ...toFindingSummary(f, chat.title),
        updated_at: f.updated_at,
      }));
    }
    return {
      success: true as const,
      reports,
      is_done: page.isDone,
      next_cursor: page.isDone ? null : page.continueCursor,
    };
  },
});

export const getReportForBackend = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    findingId: v.string(),
    projectFindings: projectFindingsArg,
  },
  returns: v.union(
    reportErrorValidator,
    v.object({ success: v.literal(true), report: reportDetailValidator }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    await assertUserCanAccessChatHistory(ctx, args.userId);
    const chat = await getChat(ctx, args.chatId);
    if (!chat || chat.user_id !== args.userId || chat.deletion_started_at)
      return reportNotFound();
    const finding = await getFindingByPublicId(ctx, args.findingId);
    if (!finding || finding.user_id !== args.userId) return reportNotFound();
    let chatTitle = chat.title;
    if (finding.chat_id !== args.chatId) {
      const projectId = findingProjectScope(chat, args);
      if (!projectId || finding.project_id !== projectId) {
        return reportNotFound();
      }
      const sourceChat = await getChat(ctx, finding.chat_id);
      if (
        !sourceChat ||
        sourceChat.user_id !== args.userId ||
        sourceChat.deletion_started_at ||
        sourceChat.project_id !== projectId
      ) {
        return reportNotFound();
      }
      chatTitle = sourceChat.title;
    }
    return {
      success: true as const,
      report: toFindingDetail(finding, chatTitle),
    };
  },
});

export const updateFindingForBackend = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    messageId: v.string(),
    toolCallId: v.string(),
    update: v.any(),
    evidenceVerification: v.optional(
      v.object({
        checked_refs: v.array(v.string()),
        unavailable_refs: v.array(v.string()),
        warning: v.optional(v.string()),
      }),
    ),
    projectFindings: projectFindingsArg,
  },
  returns: v.union(
    reportErrorValidator,
    v.object({
      success: v.literal(true),
      finding_id: v.string(),
      title: v.string(),
      target: v.string(),
      endpoint: v.optional(v.string()),
      severity: findingSeverityArgValidator,
      cvss_score: v.number(),
      updated_at: v.number(),
      warning: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    await assertUserCanAccessChatHistory(ctx, args.userId);
    const parsed = updateVulnerabilityReportInputSchema.safeParse(args.update);
    if (!parsed.success)
      return {
        success: false as const,
        error: "validation" as const,
        message: "The report changes did not pass validation.",
      };
    const chat = await getChat(ctx, args.chatId);
    if (
      !chat ||
      chat.user_id !== args.userId ||
      chat.deletion_started_at ||
      chat.canceled_at
    )
      return {
        success: false as const,
        error: "chat_not_found" as const,
        message: "The source chat is no longer available for updates.",
      };
    const update = parsed.data;
    const finding = await getFindingByPublicId(ctx, update.finding_id);
    if (!finding || finding.user_id !== args.userId) return reportNotFound();
    const projectId = findingProjectScope(chat, args);
    if (finding.chat_id !== args.chatId) {
      if (projectId && finding.project_id === projectId) {
        return {
          success: false as const,
          error: "validation" as const,
          message:
            "Findings created in another scan of this project are read-only here. Open the original chat to edit this report.",
        };
      }
      return reportNotFound();
    }
    if (finding.updated_at !== update.expected_updated_at)
      return {
        success: false as const,
        error: "conflict" as const,
        message:
          "The report changed. Read it again and reconcile the changes before updating.",
      };
    if (
      Object.hasOwn(update.changes, "evidence_status") !==
      Object.hasOwn(update.changes, "evidence_status_reason")
    )
      return {
        success: false as const,
        error: "validation" as const,
        message: "Supply the evidence status and its factual reason together.",
      };
    const merged = mergeFindingReportChanges(finding, update.changes);
    const changedBasis = EVIDENCE_BASIS_FIELDS.some(
      (key) =>
        Object.hasOwn(update.changes, key) &&
        JSON.stringify(merged[key]) !== JSON.stringify(finding[key]),
    );
    if (changedBasis && !Object.hasOwn(update.changes, "evidence_status")) {
      merged.evidence_status = undefined;
      merged.evidence_status_reason = undefined;
    }
    const report = createVulnerabilityReportInputSchema.safeParse(merged);
    if (!report.success)
      return {
        success: false as const,
        error: "validation" as const,
        message: `The complete report did not pass validation. Check fields: ${[...new Set(report.error.issues.map((issue) => issue.path[0]))].join(", ")}. Include missing assessment limits when correcting an older report.`,
      };
    const input = report.data;
    const dedupeKey = createFindingDedupeKey(input);
    const group = await dedupeGroupFindings(
      ctx,
      args.userId,
      args.chatId,
      dedupeKey,
      projectId,
    );
    if (
      findStrictDuplicate(
        input,
        group.filter((f) => f._id !== finding._id),
      )
    )
      return {
        success: false as const,
        error: "duplicate" as const,
        message: projectId
          ? "These changes would duplicate another finding in this project."
          : "These changes would duplicate another finding in this chat.",
      };
    const cvss = calculateCvss31(input.cvss_breakdown);
    const category = deriveFindingCategory({
      cwe: input.cwe,
      title: input.title,
    });
    const now = Math.max(Date.now(), finding.updated_at + 1);
    const evidenceVerification = Object.hasOwn(update.changes, "evidence_refs")
      ? args.evidenceVerification
        ? evidenceVerificationSchema.parse(args.evidenceVerification)
        : undefined
      : finding.evidence_verification;
    const previousDedupeKey = finding.dedupe_key;
    await ctx.db.patch(finding._id, {
      ...input,
      method: input.method?.toUpperCase(),
      // Explicit undefined clears optional fields rather than retaining their old values.
      endpoint: input.endpoint,
      cve: input.cve,
      cwe: input.cwe,
      code_locations: input.code_locations,
      confidence: input.confidence,
      confidence_rationale: input.confidence_rationale,
      counterevidence: input.counterevidence,
      severity_change_conditions: input.severity_change_conditions,
      evidence_refs: input.evidence_refs,
      evidence_verification: evidenceVerification,
      evidence_status: input.evidence_status,
      evidence_status_reason: input.evidence_status_reason,
      cvss_score: cvss.score,
      cvss_vector: cvss.vector,
      severity: cvss.severity,
      severity_rank: FINDING_SEVERITY_RANK[cvss.severity],
      category,
      dedupe_key: dedupeKey,
      search_text: createFindingSearchText(
        input,
        FINDING_CATEGORY_LABELS[category],
      ),
      updated_at: now,
      correction_count: (finding.correction_count ?? 0) + 1,
      correction_history: [
        ...(finding.correction_history ?? []),
        {
          updated_at: now,
          message_id: args.messageId,
          reason: update.reason,
          changed_fields: [
            ...Object.keys(update.changes),
            ...(changedBasis &&
            !Object.hasOwn(update.changes, "evidence_status")
              ? ["evidence_status", "evidence_status_reason"]
              : []),
          ].filter((key) => {
            const next =
              key === "method"
                ? input.method?.toUpperCase()
                : input[key as keyof typeof input];
            return (
              JSON.stringify(finding[key as keyof typeof finding]) !==
              JSON.stringify(next)
            );
          }),
          previous_severity: finding.severity,
          severity: cvss.severity,
          previous_cvss_score: finding.cvss_score,
          cvss_score: cvss.score,
          ...(finding.confidence
            ? { previous_confidence: finding.confidence }
            : {}),
          ...(input.confidence ? { confidence: input.confidence } : {}),
        },
      ].slice(-20),
      last_update: {
        message_id: args.messageId,
        tool_call_id: args.toolCallId,
        reason: update.reason,
      },
    });
    if (projectId && previousDedupeKey !== dedupeKey) {
      const existingAliases = await ctx.db
        .query("finding_dedupe_aliases")
        .withIndex("by_finding_id", (q) =>
          q.eq("finding_id", finding.finding_id),
        )
        .collect();
      const alreadyAliased = existingAliases.some(
        (alias) =>
          alias.user_id === args.userId &&
          alias.project_id === projectId &&
          alias.dedupe_key === previousDedupeKey,
      );
      if (!alreadyAliased) {
        if (existingAliases.length >= MAX_DEDUPE_ALIASES_PER_FINDING) {
          const oldestAlias = existingAliases.reduce((oldest, currentAlias) =>
            currentAlias.created_at < oldest.created_at ? currentAlias : oldest,
          );
          await ctx.db.delete(oldestAlias._id);
        }
        await ctx.db.insert("finding_dedupe_aliases", {
          user_id: args.userId,
          project_id: projectId,
          dedupe_key: previousDedupeKey,
          finding_id: finding.finding_id,
          created_at: now,
        });
      }
    }
    return {
      success: true as const,
      finding_id: finding.finding_id,
      title: input.title,
      target: input.target,
      ...(input.endpoint ? { endpoint: input.endpoint } : {}),
      severity: cvss.severity,
      cvss_score: cvss.score,
      updated_at: now,
      ...(evidenceVerification?.warning
        ? { warning: evidenceVerification.warning }
        : {}),
    };
  },
});

/** Deliberate, private feedback on a specific saved revision. Never modifies report content. */
export const submitFindingFeedback = mutation({
  args: {
    findingId: v.string(),
    expectedUpdatedAt: v.number(),
    answer: findingFeedbackAnswerValidator,
  },
  returns: v.union(
    v.object({ success: v.literal(true), changed: v.boolean() }),
    v.object({
      success: v.literal(false),
      error: v.union(v.literal("not_found"), v.literal("conflict")),
    }),
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity)
      throw new ConvexError({ code: "UNAUTHORIZED", message: "Unauthorized" });
    await assertUserCanAccessChatHistory(ctx, identity.subject);
    const finding = await getFindingByPublicId(ctx, args.findingId);
    if (!finding || finding.user_id !== identity.subject)
      return { success: false as const, error: "not_found" as const };
    const chat = await getChat(ctx, finding.chat_id);
    if (!chat || chat.user_id !== identity.subject || chat.deletion_started_at)
      return { success: false as const, error: "not_found" as const };
    if (finding.updated_at !== args.expectedUpdatedAt)
      return { success: false as const, error: "conflict" as const };
    if (
      finding.usefulness_feedback?.report_updated_at === finding.updated_at &&
      finding.usefulness_feedback.answer === args.answer
    )
      return { success: true as const, changed: false };
    await ctx.db.patch(finding._id, {
      usefulness_feedback: {
        answer: args.answer,
        report_updated_at: finding.updated_at,
        submitted_at: Date.now(),
      },
    });
    return { success: true as const, changed: true };
  },
});

/** Backfill existing records before enabling project navigation in an environment.
 * Run once with cursor:null; each bounded batch schedules its continuation.
 * Source chats remain authoritative, including concurrent moves/deletions.
 */
export const backfillFindingProjects = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const batch = await ctx.db.query("findings").order("asc").paginate({
      numItems: 20,
      cursor: args.cursor,
      maximumBytesRead: 1_000_000,
    });
    for (const finding of batch.page) {
      const chat = await getChat(ctx, finding.chat_id);
      const projectId =
        chat?.user_id === finding.user_id ? chat.project_id : undefined;
      if (finding.project_id !== projectId)
        await ctx.db.patch(finding._id, { project_id: projectId });
    }
    if (!batch.isDone)
      await ctx.scheduler.runAfter(
        0,
        internal.findings.backfillFindingProjects,
        { cursor: batch.continueCursor },
      );
    return null;
  },
});

/** Give findings saved before the Severity sort their severity_rank.
 * Run once with cursor:null after deploying the schema; each bounded batch
 * schedules its continuation. A finding that already holds the rank for its
 * severity is not written, so running it again changes nothing.
 */
export const backfillFindingSeverityRank = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const batch = await ctx.db.query("findings").order("asc").paginate({
      numItems: 20,
      cursor: args.cursor,
      maximumBytesRead: 1_000_000,
    });
    for (const finding of batch.page) {
      const rank = FINDING_SEVERITY_RANK[finding.severity];
      if (finding.severity_rank !== rank)
        await ctx.db.patch(finding._id, { severity_rank: rank });
    }
    if (!batch.isDone)
      await ctx.scheduler.runAfter(
        0,
        internal.findings.backfillFindingSeverityRank,
        { cursor: batch.continueCursor },
      );
    return null;
  },
});

/**
 * Settle a moved chat's occurrence: the finding stays in its old project while
 * another scan there still references it, and otherwise follows the chat.
 */
async function settleMovedChatOccurrence(
  ctx: MutationCtx,
  chat: Doc<"chats">,
  finding: Doc<"findings">,
  occurrence: Doc<"finding_occurrences">,
) {
  if (finding.project_id === chat.project_id) {
    await ctx.db.patch(occurrence._id, { project_id: chat.project_id });
    return;
  }
  const project = finding.project_id
    ? await ctx.db.get(finding.project_id)
    : null;
  // Deleting a project detaches every chat, so no scan is left behind.
  const projectEnded = !project || project.deletion_started_at !== undefined;

  if (finding.chat_id !== chat.id) {
    if (projectEnded && !chat.project_id) {
      // The finding is detached with its own chat; keep its history.
      await ctx.db.patch(occurrence._id, { project_id: undefined });
    } else {
      await ctx.db.delete(occurrence._id);
      await settleRemovedOccurrence(ctx, finding, null);
    }
    return;
  }

  const nextOwner = projectEnded
    ? null
    : await findNextOwner(
        ctx,
        finding,
        chat.id,
        (other) => other.project_id === finding.project_id,
      );
  if (!nextOwner) {
    // No other scan of the old project saw it: it follows its chat.
    await ctx.db.patch(finding._id, { project_id: chat.project_id });
    await ctx.db.patch(occurrence._id, { project_id: chat.project_id });
    await moveDedupeAliases(ctx, finding, chat.project_id);
    return;
  }

  // Canonical finding stays in its original project when other scans saw it.
  await ctx.db.delete(occurrence._id);
  await settleRemovedOccurrence(ctx, finding, nextOwner);
  await reconcileFindingSourceAfterRemoval(ctx, finding.user_id, chat.id);
  await ctx.scheduler.runAfter(0, internal.findings.reattachFindingChildChats, {
    findingId: finding.finding_id,
    userId: finding.user_id,
    fromChatId: chat.id,
    toChatId: nextOwner.chat.id,
  });
}

/** Follow current chat membership, never a captured project ID from an old job. */
export const syncChatFindingProject = internalMutation({
  args: {
    chatId: v.string(),
    userId: v.string(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const chat = await getChat(ctx, args.chatId);
    if (!chat || chat.user_id !== args.userId) return null;

    if (args.cursor === null) {
      const chatOccurrences = await ctx.db
        .query("finding_occurrences")
        .withIndex("by_user_chat", (q) =>
          q.eq("user_id", args.userId).eq("chat_id", args.chatId),
        )
        .collect();
      const mismatched = chatOccurrences.filter(
        (occ) => occ.project_id !== chat.project_id,
      );
      const batchOccurrences = mismatched.slice(0, 20);
      for (const occ of batchOccurrences) {
        const finding = await getFindingByPublicId(ctx, occ.finding_id);
        if (!finding || finding.user_id !== args.userId) {
          await ctx.db.delete(occ._id);
          continue;
        }
        await settleMovedChatOccurrence(ctx, chat, finding, occ);
      }
      if (mismatched.length > batchOccurrences.length) {
        await ctx.scheduler.runAfter(
          0,
          internal.findings.syncChatFindingProject,
          { ...args, cursor: null },
        );
        return null;
      }
    }

    const batch = await ctx.db
      .query("findings")
      .withIndex("by_user_chat_created", (q) =>
        q.eq("user_id", args.userId).eq("chat_id", args.chatId),
      )
      .paginate({
        numItems: 20,
        cursor: args.cursor,
        maximumBytesRead: 1_000_000,
      });
    for (const finding of batch.page) {
      const existingOcc = await ctx.db
        .query("finding_occurrences")
        .withIndex("by_finding_chat", (q) =>
          q.eq("finding_id", finding.finding_id).eq("chat_id", args.chatId),
        )
        .first();
      if (finding.project_id !== chat.project_id) {
        if (existingOcc) {
          // Another scan matched this finding after the pass above, which
          // recorded this chat's occurrence in the old project.
          await settleMovedChatOccurrence(ctx, chat, finding, existingOcc);
          continue;
        }
        await ctx.db.patch(finding._id, { project_id: chat.project_id });
        await moveDedupeAliases(ctx, finding, chat.project_id);
      }
      if (chat.project_id && !existingOcc) {
        await ctx.db.insert("finding_occurrences", {
          finding_id: finding.finding_id,
          user_id: args.userId,
          project_id: chat.project_id,
          chat_id: args.chatId,
          chat_title: chat.title,
          message_id: finding.message_id,
          tool_call_id: finding.tool_call_id,
          seen_at: finding.first_seen_at ?? finding.created_at,
          severity: finding.severity,
          ...(finding.evidence_status
            ? { evidence_status: finding.evidence_status }
            : {}),
        });
      }
    }
    if (!batch.isDone)
      await ctx.scheduler.runAfter(
        0,
        internal.findings.syncChatFindingProject,
        { ...args, cursor: batch.continueCursor },
      );
    return null;
  },
});

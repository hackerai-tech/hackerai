import {
  releaseHeldFileDeletionsForUser,
  scheduleFileDeletion,
} from "./lib/fileDeletion";
import { assertNoEvidenceHold } from "./lib/evidenceHolds";
import { mutation, type MutationCtx } from "./lib/serviceFunctions";
import { getDocumentSize, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { fileCountAggregate } from "./fileAggregate";
import { validateServiceKey } from "./lib/utils";
import { assertUserCanAccessChatHistory } from "./lib/suspensionGuards";
import { DELETION_COORDINATED_RESUME_CLAIM_VERSION } from "./lib/subscriptionPauseResume";

export const DELETED_USER_ID = "__deleted_user__";

// pendingFileDeletions receipts remain until storage confirms cleanup; the
// account API checks them before removing the external identity.
export const USER_DELETION_TABLE_POLICY = {
  delete: [
    "projects",
    "chats",
    "chat_history_access",
    "chat_summaries",
    "model_history",
    "agent_goals",
    "agent_steers",
    "queued_messages",
    "agent_queue_settings",
    "engagement_scope_events",
    "engagement_scopes",
    "messages",
    "message_file_refs",
    "files",
    "file_upload_reservations",
    "feedback",
    "findings",
    "finding_report_schedules",
    "finding_sources",
    "finding_occurrences",
    "finding_dedupe_aliases",
    "finding_agent_retest_runs",
    "finding_independent_checks",
    "finding_variant_hunts",
    "finding_bounty_reports",
    "finding_retest_recipes",
    "finding_retest_runs",
    "task_outcome_surveys",
    "notes",
    "user_customization",
    "cloud_network_settings",
    "extra_usage",
    "team_member_usage",
    // Shared-organization rows are anonymized in place so the organization's
    // automatic resume remains intact; all other pause rows are deleted.
    "subscription_pauses",
    "local_sandbox_tokens",
    "local_sandbox_connections",
    "local_sandbox_heartbeats",
    "agent_local_auto_continues",
    "agent_local_auto_continue_blocks",
    "cancellation_reason_details",
    "current_cancellation_reasons",
    "research_run_members",
    "research_user_profiles",
    "subagent_messages",
    "subagent_events",
    "subagent_work_items",
    "subagent_runs",
    "new_payer_enforcements",
    "new_payer_reviews",
    "payment_risk_shadow_payments",
    "payment_risk_shadow_reviews",
    "saved_login_envelopes",
    "saved_logins",
    "browser_handoffs",
    "active_run_steps",
    "checkout_recovery_emails",
    "renewal_switch_emails",
    "top_customer_emails",
    "email_opt_outs",
    // Account deletion is refused while a hold is active, so these rows
    // describe holds that have already ended.
    "data_holds",
    "data_hold_releases",
    "data_hold_archive",
  ],
  anonymize: [
    "usage_logs",
    "usage_settlement_operations",
    "usage_settlement_debits",
    "cancellation_reasons",
    "involuntary_churn_events",
    "referral_codes",
    "referral_attributions",
    "referral_rewards",
    "revenue_events",
    "extra_usage_purchases",
    "extra_usage_bundle_reservations",
    "extra_usage_bundle_attempts",
    "paid_start_events",
    "unit_economics_daily",
    "user_suspensions",
  ],
  retain: [
    // Operational tombstone that prevents stale authenticated requests from
    // recreating execution resources after account deletion begins.
    "user_deletion_fences",
    "team_extra_usage",
    "paid_start_mix_daily",
    "team_extra_usage_revenue_daily",
    // Unresolved Stripe writes must stay fenced even during account deletion.
    "billing_operations",
    "processed_webhooks",
    "processed_checkout_sessions",
    // Runs and reports can cover a single user. Deletion removes membership
    // and per-user profiles, but retains the run and its synthesized report.
    "research_runs",
    "research_reports",
    // Proof of agreement to the Terms (version and time only), kept to
    // resolve disputes under the Privacy Policy's retention section.
    "terms_acceptances",
  ],
} as const;

type AnyDoc = { _id: Id<any>; [key: string]: any };
type CleanupMode = "execute" | "dryRun";
type OrphanSubagentTable = "subagent_events" | "subagent_work_items";
type OrphanChatChildTable =
  "model_history" | "agent_steers" | "queued_messages";

// Convex counts full document payloads toward a mutation's 16 MiB read limit.
// Share one document budget across the entire cleanup pass; the account
// deletion route already repeats the mutation while `hasMore` is true.
const MAX_CLEANUP_DOCS_PER_MUTATION = 100;
// Leave headroom for delete/patch reads, file receipts, and aggregate updates.
const MAX_CLEANUP_READ_BYTES = 4 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 1024 * 1024;
// Orphan pages also read each parent and may delete each scanned document.
const MAX_ORPHAN_DOCS_PER_MUTATION = 4;
const MAX_RESIDUE_USER_IDS_PER_MUTATION = 1;
const MAX_RESUME_CLAIMS_PER_DELETION_START = 20;
const MAX_RELEASED_HELD_FILES_PER_MUTATION = 10;

type ReadBudget = {
  remaining: number;
  remainingBytes: number;
};

function chargeRead(budget: ReadBudget, doc: AnyDoc | null) {
  budget.remaining -= 1;
  if (doc) budget.remainingBytes -= getDocumentSize(doc);
}

function canReadDocument(budget: ReadBudget) {
  return budget.remaining > 0 && budget.remainingBytes >= MAX_DOCUMENT_BYTES;
}

type CleanupStats = {
  deleted: Record<string, number>;
  anonymized: Record<string, number>;
  retained: Record<string, number>;
  hasMore: boolean;
  orphanChatSummariesDeleted: number;
  orphanChatSummariesScanned: number;
  orphanChatSummariesIsDone: boolean;
  orphanChatSummariesContinueCursor?: string;
  orphanSubagentRowsTable?: OrphanSubagentTable;
  orphanSubagentRowsDeleted: number;
  orphanSubagentRowsScanned: number;
  orphanSubagentRowsIsDone: boolean;
  orphanSubagentRowsContinueCursor?: string;
  orphanChatChildRowsTable?: OrphanChatChildTable;
  orphanChatChildRowsDeleted: number;
  orphanChatChildRowsScanned: number;
  orphanChatChildRowsIsDone: boolean;
  orphanChatChildRowsContinueCursor?: string;
  s3ObjectsQueued: number;
};

type IndexedBatch<T extends AnyDoc> = {
  docs: T[];
  hasMore: boolean;
};

const cleanupStatsValidator = v.object({
  deleted: v.any(),
  anonymized: v.any(),
  retained: v.any(),
  hasMore: v.boolean(),
  orphanChatSummariesDeleted: v.number(),
  orphanChatSummariesScanned: v.number(),
  orphanChatSummariesIsDone: v.boolean(),
  orphanChatSummariesContinueCursor: v.optional(v.string()),
  orphanSubagentRowsTable: v.optional(
    v.union(v.literal("subagent_events"), v.literal("subagent_work_items")),
  ),
  orphanSubagentRowsDeleted: v.number(),
  orphanSubagentRowsScanned: v.number(),
  orphanSubagentRowsIsDone: v.boolean(),
  orphanSubagentRowsContinueCursor: v.optional(v.string()),
  orphanChatChildRowsTable: v.optional(
    v.union(
      v.literal("model_history"),
      v.literal("agent_steers"),
      v.literal("queued_messages"),
    ),
  ),
  orphanChatChildRowsDeleted: v.number(),
  orphanChatChildRowsScanned: v.number(),
  orphanChatChildRowsIsDone: v.boolean(),
  orphanChatChildRowsContinueCursor: v.optional(v.string()),
  s3ObjectsQueued: v.number(),
});

function createStats(): CleanupStats {
  return {
    deleted: {},
    anonymized: {},
    retained: Object.fromEntries(
      USER_DELETION_TABLE_POLICY.retain.map((table) => [table, 0]),
    ),
    hasMore: false,
    orphanChatSummariesDeleted: 0,
    orphanChatSummariesScanned: 0,
    orphanChatSummariesIsDone: true,
    orphanSubagentRowsDeleted: 0,
    orphanSubagentRowsScanned: 0,
    orphanSubagentRowsIsDone: true,
    orphanChatChildRowsDeleted: 0,
    orphanChatChildRowsScanned: 0,
    orphanChatChildRowsIsDone: true,
    s3ObjectsQueued: 0,
  };
}

function increment(
  target: Record<string, number>,
  table: string,
  count: number,
) {
  if (count === 0) return;
  target[table] = (target[table] ?? 0) + count;
}

function mergeStats(target: CleanupStats, source: CleanupStats) {
  for (const [table, count] of Object.entries(source.deleted)) {
    increment(target.deleted, table, count);
  }
  for (const [table, count] of Object.entries(source.anonymized)) {
    increment(target.anonymized, table, count);
  }
  target.hasMore ||= source.hasMore;
  target.orphanChatSummariesDeleted += source.orphanChatSummariesDeleted;
  target.orphanChatSummariesScanned += source.orphanChatSummariesScanned;
  target.s3ObjectsQueued += source.s3ObjectsQueued;
  target.orphanChatSummariesIsDone = source.orphanChatSummariesIsDone;
  target.orphanChatSummariesContinueCursor =
    source.orphanChatSummariesContinueCursor;
  target.orphanSubagentRowsTable = source.orphanSubagentRowsTable;
  target.orphanSubagentRowsDeleted += source.orphanSubagentRowsDeleted;
  target.orphanSubagentRowsScanned += source.orphanSubagentRowsScanned;
  target.orphanSubagentRowsIsDone = source.orphanSubagentRowsIsDone;
  target.orphanSubagentRowsContinueCursor =
    source.orphanSubagentRowsContinueCursor;
  target.orphanChatChildRowsTable = source.orphanChatChildRowsTable;
  target.orphanChatChildRowsDeleted += source.orphanChatChildRowsDeleted;
  target.orphanChatChildRowsScanned += source.orphanChatChildRowsScanned;
  target.orphanChatChildRowsIsDone = source.orphanChatChildRowsIsDone;
  target.orphanChatChildRowsContinueCursor =
    source.orphanChatChildRowsContinueCursor;
}

function uniqueDocs<T extends AnyDoc>(docs: Array<T | null | undefined>): T[] {
  const byId = new Map<string, T>();
  for (const doc of docs) {
    if (!doc) continue;
    byId.set(String(doc._id), doc);
  }
  return Array.from(byId.values());
}

async function collectByIndexBatch<T extends AnyDoc>(
  ctx: MutationCtx,
  budget: ReadBudget,
  table: string,
  indexName: string,
  build: (q: any) => any,
  requestedLimit = MAX_CLEANUP_DOCS_PER_MUTATION,
): Promise<IndexedBatch<T>> {
  // Keep one worst-case document available for dependent lookups. Chats need
  // an indexed summary plus a possible legacy latest-summary lookup.
  const reservedBytes =
    table === "chats" ? 2 * MAX_DOCUMENT_BYTES : MAX_DOCUMENT_BYTES;
  const limit = Math.min(requestedLimit, budget.remaining - 1);
  if (
    limit <= 0 ||
    budget.remainingBytes < MAX_DOCUMENT_BYTES + reservedBytes
  ) {
    return { docs: [], hasMore: true };
  }

  const docs: T[] = [];
  const query = (ctx.db.query(table as any) as any).withIndex(indexName, build);
  for await (const row of query) {
    chargeRead(budget, row);
    // Charge the lookahead as well, even though this pass does not delete it.
    if (docs.length === limit) return { docs, hasMore: true };
    docs.push(row);
    if (budget.remainingBytes < MAX_DOCUMENT_BYTES + reservedBytes) {
      return { docs, hasMore: true };
    }
  }
  return { docs, hasMore: false };
}

async function firstByIndex<T extends AnyDoc>(
  ctx: MutationCtx,
  table: string,
  indexName: string,
  build: (q: any) => any,
): Promise<T | null> {
  return await (ctx.db.query(table as any) as any)
    .withIndex(indexName, build)
    .first();
}

async function deleteDocs(
  ctx: MutationCtx,
  stats: CleanupStats,
  table: string,
  docs: Array<AnyDoc | null | undefined>,
  mode: CleanupMode,
) {
  const unique = uniqueDocs(docs);
  increment(stats.deleted, table, unique.length);
  if (mode === "dryRun") return;

  for (const doc of unique) {
    await ctx.db.delete(doc._id);
  }
}

async function anonymizeDocs(
  ctx: MutationCtx,
  stats: CleanupStats,
  table: string,
  docs: AnyDoc[],
  patchForDoc: (doc: AnyDoc) => Record<string, any>,
  mode: CleanupMode,
) {
  const unique = uniqueDocs(docs);
  increment(stats.anonymized, table, unique.length);
  if (mode === "dryRun") return;

  for (const doc of unique) {
    const patch = patchForDoc(doc);
    if (Object.keys(patch).length > 0) {
      await ctx.db.patch(doc._id, patch);
    }
  }
}

async function collectChatSummariesForChats(
  ctx: MutationCtx,
  budget: ReadBudget,
  chats: Doc<"chats">[],
  stats: CleanupStats,
) {
  const summaries: Doc<"chat_summaries">[] = [];
  const incompleteChatIds = new Set<string>();

  for (const chat of chats) {
    if (budget.remaining <= 1) {
      stats.hasMore = true;
      incompleteChatIds.add(chat.id);
      continue;
    }

    const batch = await collectByIndexBatch<Doc<"chat_summaries">>(
      ctx,
      budget,
      "chat_summaries",
      "by_chat_id",
      (q) => q.eq("chat_id", chat.id),
    );
    summaries.push(...batch.docs);

    if (batch.hasMore) {
      stats.hasMore = true;
      incompleteChatIds.add(chat.id);
      continue;
    }

    if (!chat.latest_summary_id) {
      continue;
    }

    if (summaries.some((summary) => summary._id === chat.latest_summary_id)) {
      continue;
    }

    if (!canReadDocument(budget)) {
      stats.hasMore = true;
      incompleteChatIds.add(chat.id);
      continue;
    }

    const latestSummary = await ctx.db.get(chat.latest_summary_id);
    chargeRead(budget, latestSummary);
    if (latestSummary) {
      summaries.push(latestSummary);
    }
  }

  return {
    summaries: uniqueDocs(summaries),
    incompleteChatIds,
  };
}

async function deleteFiles(
  ctx: MutationCtx,
  stats: CleanupStats,
  files: Doc<"files">[],
  mode: CleanupMode,
) {
  const unique = uniqueDocs(files);
  increment(stats.deleted, "files", unique.length);

  const s3Objects = unique.flatMap((file) =>
    file.s3_key
      ? [
          {
            s3Key: file.s3_key,
            ...(file.s3_region ? { s3Region: file.s3_region } : {}),
            ...(file.s3_bucket ? { s3Bucket: file.s3_bucket } : {}),
          },
        ]
      : [],
  );
  stats.s3ObjectsQueued += s3Objects.length;

  if (mode === "dryRun") return;

  for (const file of unique) {
    // The pass already refused a held account.
    const linkedReservation = file.upload_reservation_id
      ? await ctx.db.get(file.upload_reservation_id)
      : null;
    await scheduleFileDeletion(ctx, file, undefined, { notHeld: true });
    await fileCountAggregate.deleteIfExists(ctx, file);
    await ctx.db.delete(file._id);
    if (linkedReservation) {
      increment(stats.deleted, "file_upload_reservations", 1);
    }
  }
}

async function cleanupUserDataForUser(
  ctx: MutationCtx,
  userId: string,
  mode: CleanupMode,
  options: { preservedOrganizationIds?: string[] } = {},
) {
  const stats = createStats();
  const now = Date.now();
  let preflightReads = 0;
  const countReads = (documents: number) => {
    preflightReads += documents;
  };
  if (mode === "execute") {
    // Deleting or anonymizing a held account would destroy its evidence.
    await assertNoEvidenceHold(ctx.db, userId, countReads);
    if (
      await releaseHeldFileDeletionsForUser(
        ctx,
        userId,
        MAX_RELEASED_HELD_FILES_PER_MUTATION,
        countReads,
      )
    )
      stats.hasMore = true;
  }
  const budget: ReadBudget = {
    // At most 1 release + 5 indexed suspensions + 24 legacy resolutions +
    // 40 review/hold rows + 11 file receipts. A partial check refuses deletion.
    remaining: MAX_CLEANUP_DOCS_PER_MUTATION - preflightReads,
    remainingBytes: MAX_CLEANUP_READ_BYTES,
  };

  // A message may point to one feedback document that must be deleted first,
  // so reserve enough of the shared budget for those direct lookups.
  const messageLimit = Math.floor((budget.remaining - 1) / 2);
  const messagesBatch = await collectByIndexBatch<Doc<"messages">>(
    ctx,
    budget,
    "messages",
    "by_user_id",
    (q) => q.eq("user_id", userId),
    messageLimit,
  );
  const messages: Doc<"messages">[] = [];
  const feedback: Array<Doc<"feedback"> | null> = [];
  for (const message of messagesBatch.docs) {
    if (message.feedback_id) {
      if (!canReadDocument(budget)) {
        // Keep the message's pointer until its feedback can be deleted too.
        messagesBatch.hasMore = true;
        continue;
      }
      const doc = await ctx.db.get(message.feedback_id);
      chargeRead(budget, doc);
      feedback.push(doc);
    }
    messages.push(message);
  }

  // Limit candidates to leave room for dependent lookups; every read also
  // checks the shared budget.
  const chatLimit = Math.floor((budget.remaining - 1) / 4);
  const chatsBatch = await collectByIndexBatch<Doc<"chats">>(
    ctx,
    budget,
    "chats",
    "by_user_and_updated",
    (q) => q.eq("user_id", userId),
    chatLimit,
  );
  const chats = chatsBatch.docs;
  const { summaries: chatSummaries, incompleteChatIds } =
    await collectChatSummariesForChats(ctx, budget, chats, stats);

  // Keep the owning chat as the lookup key until every chat-scoped table
  // without a user index (and chat-bound state tables) is drained within this
  // mutation's shared read budget.
  const chatScopedGoalIds = new Set<string>();
  for (const chat of chats) {
    if (incompleteChatIds.has(chat.id)) continue;
    for (const [table, index, field] of [
      ["engagement_scope_events", "by_chat_source", "chat_id"],
      ["engagement_scopes", "by_chat_id", "chat_id"],
      ["model_history", "by_chat_id", "chat_id"],
      ["agent_steers", "by_chat_id", "chat_id"],
      ["queued_messages", "by_chat_and_sent", "chat_id"],
      ["agent_goals", "by_chatId", "chatId"],
    ] as const) {
      const batch = await collectByIndexBatch(ctx, budget, table, index, (q) =>
        q.eq(field, chat.id),
      );
      if (table === "agent_goals") {
        for (const doc of batch.docs) {
          chatScopedGoalIds.add(String(doc._id));
        }
      }
      await deleteDocs(ctx, stats, table, batch.docs, mode);
      if (batch.hasMore) {
        incompleteChatIds.add(chat.id);
        break;
      }
    }
  }

  const agentGoalsBatch = await collectByIndexBatch<Doc<"agent_goals">>(
    ctx,
    budget,
    "agent_goals",
    "by_userId_and_state",
    (q) => q.eq("userId", userId),
  );
  const agentQueueSettingsBatch = await collectByIndexBatch<
    Doc<"agent_queue_settings">
  >(ctx, budget, "agent_queue_settings", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );

  const projectsBatch = await collectByIndexBatch<Doc<"projects">>(
    ctx,
    budget,
    "projects",
    "by_user_and_updated",
    (q) => q.eq("user_id", userId),
  );
  const filesBatch = await collectByIndexBatch<Doc<"files">>(
    ctx,
    budget,
    "files",
    "by_user_id",
    (q) => q.eq("user_id", userId),
  );
  const messageFileRefsBatch = await collectByIndexBatch<
    Doc<"message_file_refs">
  >(ctx, budget, "message_file_refs", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const taskOutcomeSurveysBatch = await collectByIndexBatch<
    Doc<"task_outcome_surveys">
  >(ctx, budget, "task_outcome_surveys", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const notesBatch = await collectByIndexBatch<Doc<"notes">>(
    ctx,
    budget,
    "notes",
    "by_user_and_updated",
    (q) => q.eq("user_id", userId),
  );
  const findingsBatch = await collectByIndexBatch<Doc<"findings">>(
    ctx,
    budget,
    "findings",
    "by_user_and_created",
    (q) => q.eq("user_id", userId),
  );
  const findingReportSchedulesBatch = await collectByIndexBatch<
    Doc<"finding_report_schedules">
  >(ctx, budget, "finding_report_schedules", "by_user_and_state", (q) =>
    q.eq("user_id", userId),
  );
  const findingSourcesBatch = await collectByIndexBatch<Doc<"finding_sources">>(
    ctx,
    budget,
    "finding_sources",
    "by_user_and_latest",
    (q) => q.eq("user_id", userId),
  );
  const findingOccurrencesBatch = await collectByIndexBatch<
    Doc<"finding_occurrences">
  >(ctx, budget, "finding_occurrences", "by_user_chat", (q) =>
    q.eq("user_id", userId),
  );
  const findingDedupeAliasesBatch = await collectByIndexBatch<
    Doc<"finding_dedupe_aliases">
  >(ctx, budget, "finding_dedupe_aliases", "by_user_project_dedupe", (q) =>
    q.eq("user_id", userId),
  );
  const findingAgentRetestsBatch = await collectByIndexBatch<
    Doc<"finding_agent_retest_runs">
  >(ctx, budget, "finding_agent_retest_runs", "by_user_and_started", (q) =>
    q.eq("user_id", userId),
  );
  const findingIndependentChecksBatch = await collectByIndexBatch<
    Doc<"finding_independent_checks">
  >(ctx, budget, "finding_independent_checks", "by_user_and_chat", (q) =>
    q.eq("user_id", userId),
  );
  const findingVariantHuntsBatch = await collectByIndexBatch<
    Doc<"finding_variant_hunts">
  >(ctx, budget, "finding_variant_hunts", "by_user_and_started", (q) =>
    q.eq("user_id", userId),
  );
  const findingBountyReportsBatch = await collectByIndexBatch<
    Doc<"finding_bounty_reports">
  >(ctx, budget, "finding_bounty_reports", "by_user_and_created", (q) =>
    q.eq("user_id", userId),
  );
  const findingRetestRecipesBatch = await collectByIndexBatch<
    Doc<"finding_retest_recipes">
  >(ctx, budget, "finding_retest_recipes", "by_user", (q) =>
    q.eq("user_id", userId),
  );
  const findingRetestRunsBatch = await collectByIndexBatch<
    Doc<"finding_retest_runs">
  >(ctx, budget, "finding_retest_runs", "by_user_and_started", (q) =>
    q.eq("user_id", userId),
  );
  const cloudNetworkBatch = await collectByIndexBatch<
    Doc<"cloud_network_settings">
  >(ctx, budget, "cloud_network_settings", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const customizationBatch = await collectByIndexBatch<
    Doc<"user_customization">
  >(ctx, budget, "user_customization", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const newPayerEnforcementBatch = await collectByIndexBatch<
    Doc<"new_payer_enforcements">
  >(ctx, budget, "new_payer_enforcements", "by_user", (q) =>
    q.eq("user_id", userId),
  );
  const newPayerReviewBatch = await collectByIndexBatch<
    Doc<"new_payer_reviews">
  >(ctx, budget, "new_payer_reviews", "by_user", (q) =>
    q.eq("user_id", userId),
  );
  const paymentRiskShadowPaymentsBatch = await collectByIndexBatch<
    Doc<"payment_risk_shadow_payments">
  >(ctx, budget, "payment_risk_shadow_payments", "by_user", (q) =>
    q.eq("user_id", userId),
  );
  const paymentRiskShadowReviewsBatch = await collectByIndexBatch<
    Doc<"payment_risk_shadow_reviews">
  >(ctx, budget, "payment_risk_shadow_reviews", "by_user", (q) =>
    q.eq("user_id", userId),
  );
  const savedLoginEnvelopesBatch = await collectByIndexBatch<
    Doc<"saved_login_envelopes">
  >(ctx, budget, "saved_login_envelopes", "by_user_and_saved_login", (q) =>
    q.eq("user_id", userId),
  );
  const savedLoginsBatch = await collectByIndexBatch<Doc<"saved_logins">>(
    ctx,
    budget,
    "saved_logins",
    "by_user_and_project",
    (q) => q.eq("user_id", userId),
  );
  const browserHandoffsBatch = await collectByIndexBatch<
    Doc<"browser_handoffs">
  >(ctx, budget, "browser_handoffs", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const activeRunStepsBatch = await collectByIndexBatch<
    Doc<"active_run_steps">
  >(ctx, budget, "active_run_steps", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const checkoutRecoveryEmailsBatch = await collectByIndexBatch<
    Doc<"checkout_recovery_emails">
  >(ctx, budget, "checkout_recovery_emails", "by_user_and_created", (q) =>
    q.eq("user_id", userId),
  );
  const renewalSwitchEmailsBatch = await collectByIndexBatch<
    Doc<"renewal_switch_emails">
  >(ctx, budget, "renewal_switch_emails", "by_user_and_created", (q) =>
    q.eq("user_id", userId),
  );
  const topCustomerEmailsBatch = await collectByIndexBatch<
    Doc<"top_customer_emails">
  >(ctx, budget, "top_customer_emails", "by_user_and_created", (q) =>
    q.eq("user_id", userId),
  );
  const emailOptOutsBatch = await collectByIndexBatch<Doc<"email_opt_outs">>(
    ctx,
    budget,
    "email_opt_outs",
    "by_user_and_kind",
    (q) => q.eq("user_id", userId),
  );
  const dataHoldsBatch = await collectByIndexBatch<Doc<"data_holds">>(
    ctx,
    budget,
    "data_holds",
    "by_user_id",
    (q) => q.eq("user_id", userId),
  );
  const dataHoldReleasesBatch = await collectByIndexBatch<
    Doc<"data_hold_releases">
  >(ctx, budget, "data_hold_releases", "by_user_and_released_at", (q) =>
    q.eq("user_id", userId),
  );
  const dataHoldArchiveBatch = await collectByIndexBatch<
    Doc<"data_hold_archive">
  >(ctx, budget, "data_hold_archive", "by_user_and_archived_at", (q) =>
    q.eq("user_id", userId),
  );
  const localSandboxTokensBatch = await collectByIndexBatch<
    Doc<"local_sandbox_tokens">
  >(ctx, budget, "local_sandbox_tokens", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const localSandboxConnectionsBatch = await collectByIndexBatch<
    Doc<"local_sandbox_connections">
  >(ctx, budget, "local_sandbox_connections", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const localSandboxHeartbeatsBatch = await collectByIndexBatch<
    Doc<"local_sandbox_heartbeats">
  >(ctx, budget, "local_sandbox_heartbeats", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const localAutoContinuesBatch = await collectByIndexBatch<
    Doc<"agent_local_auto_continues">
  >(
    ctx,
    budget,
    "agent_local_auto_continues",
    "by_user_environment_state_stopped_at",
    (q) => q.eq("user_id", userId),
  );
  const localAutoContinueBlocksBatch = await collectByIndexBatch<
    Doc<"agent_local_auto_continue_blocks">
  >(ctx, budget, "agent_local_auto_continue_blocks", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const extraUsageBatch = await collectByIndexBatch<Doc<"extra_usage">>(
    ctx,
    budget,
    "extra_usage",
    "by_user_id",
    (q) => q.eq("user_id", userId),
  );
  const teamMemberUsageBatch = await collectByIndexBatch<
    Doc<"team_member_usage">
  >(ctx, budget, "team_member_usage", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const subscriptionPausesBatch = await collectByIndexBatch<
    Doc<"subscription_pauses">
  >(ctx, budget, "subscription_pauses", "by_user_requested", (q) =>
    q.eq("user_id", userId),
  );
  const currentCancellationReasonsBatch = await collectByIndexBatch<
    Doc<"current_cancellation_reasons">
  >(ctx, budget, "current_cancellation_reasons", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const cancellationReasonDetailsBatch = await collectByIndexBatch<
    Doc<"cancellation_reason_details">
  >(
    ctx,
    budget,
    "cancellation_reason_details",
    "by_user_id_and_created_at",
    (q) => q.eq("user_id", userId),
  );
  const researchUserProfilesBatch = await collectByIndexBatch<
    Doc<"research_user_profiles">
  >(ctx, budget, "research_user_profiles", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const researchRunMembersBatch = await collectByIndexBatch<
    Doc<"research_run_members">
  >(ctx, budget, "research_run_members", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const subagentMessagesBatch = await collectByIndexBatch<
    Doc<"subagent_messages">
  >(ctx, budget, "subagent_messages", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const subagentEventsBatch = await collectByIndexBatch<Doc<"subagent_events">>(
    ctx,
    budget,
    "subagent_events",
    "by_user_id",
    (q) => q.eq("user_id", userId),
  );
  const subagentWorkItemsBatch = await collectByIndexBatch<
    Doc<"subagent_work_items">
  >(ctx, budget, "subagent_work_items", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const subagentRunsBatch = await collectByIndexBatch<Doc<"subagent_runs">>(
    ctx,
    budget,
    "subagent_runs",
    "by_user_id",
    (q) => q.eq("user_id", userId),
  );
  const deletionBatches = [
    projectsBatch,
    chatsBatch,
    agentGoalsBatch,
    agentQueueSettingsBatch,
    filesBatch,
    messageFileRefsBatch,
    findingsBatch,
    findingReportSchedulesBatch,
    findingSourcesBatch,
    findingOccurrencesBatch,
    findingDedupeAliasesBatch,
    findingAgentRetestsBatch,
    findingIndependentChecksBatch,
    findingVariantHuntsBatch,
    findingBountyReportsBatch,
    findingRetestRecipesBatch,
    findingRetestRunsBatch,
    notesBatch,
    taskOutcomeSurveysBatch,
    cloudNetworkBatch,
    customizationBatch,
    messagesBatch,
    localSandboxTokensBatch,
    localSandboxConnectionsBatch,
    localSandboxHeartbeatsBatch,
    localAutoContinuesBatch,
    localAutoContinueBlocksBatch,
    extraUsageBatch,
    teamMemberUsageBatch,
    subscriptionPausesBatch,
    cancellationReasonDetailsBatch,
    researchRunMembersBatch,
    researchUserProfilesBatch,
    subagentMessagesBatch,
    subagentEventsBatch,
    subagentWorkItemsBatch,
    subagentRunsBatch,
    newPayerEnforcementBatch,
    newPayerReviewBatch,
    paymentRiskShadowPaymentsBatch,
    paymentRiskShadowReviewsBatch,
    savedLoginEnvelopesBatch,
    savedLoginsBatch,
    browserHandoffsBatch,
    activeRunStepsBatch,
    checkoutRecoveryEmailsBatch,
    emailOptOutsBatch,
    dataHoldsBatch,
    dataHoldReleasesBatch,
    dataHoldArchiveBatch,
  ];
  stats.hasMore ||= deletionBatches.some((batch) => batch.hasMore);

  const projects = projectsBatch.docs;
  const files = filesBatch.docs;
  const findings = findingsBatch.docs;
  const findingSources = findingSourcesBatch.docs;
  const notes = notesBatch.docs;
  const customization = customizationBatch.docs;
  const localSandboxTokens = localSandboxTokensBatch.docs;
  const localSandboxConnections = localSandboxConnectionsBatch.docs;
  const extraUsage = extraUsageBatch.docs;
  const teamMemberUsage = teamMemberUsageBatch.docs;
  const subscriptionPauses = subscriptionPausesBatch.docs;
  const cancellationReasonDetails = cancellationReasonDetailsBatch.docs;
  const researchRunMembers = researchRunMembersBatch.docs;
  const researchUserProfiles = researchUserProfilesBatch.docs;
  const subagentMessages = subagentMessagesBatch.docs;
  const subagentEvents = subagentEventsBatch.docs;
  const subagentWorkItems = subagentWorkItemsBatch.docs;
  const subagentRuns = subagentRunsBatch.docs;

  // Check dependent tables before access reads can consume their scan reserve.
  // Otherwise near-limit chats can repeatedly block all cleanup progress.
  const chatAccess = new Map<string, Doc<"chat_history_access">>();
  for (const chat of chats) {
    if (!canReadDocument(budget)) {
      incompleteChatIds.add(chat.id);
      continue;
    }
    const access = await ctx.db
      .query("chat_history_access")
      .withIndex("by_chat_id", (q) => q.eq("chat_id", chat.id))
      .unique();
    chargeRead(budget, access);
    if (access) chatAccess.set(chat.id, access);
  }

  const chatsReadyToDelete =
    messagesBatch.hasMore ||
    subagentMessagesBatch.hasMore ||
    subagentEventsBatch.hasMore ||
    subagentWorkItemsBatch.hasMore ||
    subagentRunsBatch.hasMore
      ? []
      : chats.filter((chat) => !incompleteChatIds.has(chat.id));
  if (chatsReadyToDelete.length < chats.length) {
    stats.hasMore = true;
  }

  const preservedOrganizationIds = new Set(
    options.preservedOrganizationIds ?? [],
  );
  const subscriptionPausesToAnonymize = subscriptionPauses.filter(
    (pause) =>
      pause.organization_id !== undefined &&
      preservedOrganizationIds.has(pause.organization_id),
  );
  const subscriptionPausesReadyToDelete = subscriptionPauses.filter(
    (pause) =>
      !subscriptionPausesToAnonymize.includes(pause) &&
      pause.status !== "resuming",
  );
  const heldSubscriptionPauses =
    subscriptionPauses.length -
    subscriptionPausesToAnonymize.length -
    subscriptionPausesReadyToDelete.length;
  // A resume worker may already be creating a new Stripe subscription. Keep
  // the deletion fence and this row until that worker settles, then a later
  // cleanup pass can safely remove the terminal row.
  if (heldSubscriptionPauses > 0) {
    stats.hasMore = true;
  }

  await deleteDocs(
    ctx,
    stats,
    "task_outcome_surveys",
    taskOutcomeSurveysBatch.docs,
    mode,
  );
  await deleteDocs(ctx, stats, "feedback", feedback, mode);
  await deleteDocs(ctx, stats, "messages", messages, mode);
  await deleteDocs(ctx, stats, "chat_summaries", chatSummaries, mode);
  await deleteDocs(
    ctx,
    stats,
    "agent_goals",
    agentGoalsBatch.docs.filter(
      (doc) => !chatScopedGoalIds.has(String(doc._id)),
    ),
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "agent_queue_settings",
    agentQueueSettingsBatch.docs,
    mode,
  );
  await deleteDocs(ctx, stats, "subagent_messages", subagentMessages, mode);
  await deleteDocs(ctx, stats, "subagent_events", subagentEvents, mode);
  await deleteDocs(ctx, stats, "subagent_work_items", subagentWorkItems, mode);
  await deleteDocs(ctx, stats, "subagent_runs", subagentRuns, mode);
  await deleteDocs(
    ctx,
    stats,
    "new_payer_enforcements",
    newPayerEnforcementBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "new_payer_reviews",
    newPayerReviewBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "payment_risk_shadow_payments",
    paymentRiskShadowPaymentsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "payment_risk_shadow_reviews",
    paymentRiskShadowReviewsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "chat_history_access",
    chatsReadyToDelete.map((chat) => chatAccess.get(chat.id)),
    mode,
  );
  await deleteDocs(ctx, stats, "chats", chatsReadyToDelete, mode);
  await deleteDocs(ctx, stats, "projects", projects, mode);
  await deleteDocs(
    ctx,
    stats,
    "message_file_refs",
    messageFileRefsBatch.docs,
    mode,
  );
  await deleteFiles(ctx, stats, files, mode);
  // Deleting unconfirmed files releases their linked upload_reservation_id via
  // contentDeletionGuard; only collect and sweep remaining orphan reservations
  // once file cleanup has finished so we never delete the same reservation twice.
  if (!filesBatch.hasMore) {
    const remainingReservationsBatch = await collectByIndexBatch<
      Doc<"file_upload_reservations">
    >(ctx, budget, "file_upload_reservations", "by_user_id", (q) =>
      q.eq("user_id", userId),
    );
    stats.hasMore ||= remainingReservationsBatch.hasMore;
    await deleteDocs(
      ctx,
      stats,
      "file_upload_reservations",
      remainingReservationsBatch.docs,
      mode,
    );
  }
  await deleteDocs(ctx, stats, "findings", findings, mode);
  await deleteDocs(
    ctx,
    stats,
    "finding_report_schedules",
    findingReportSchedulesBatch.docs,
    mode,
  );
  await deleteDocs(ctx, stats, "finding_sources", findingSources, mode);
  await deleteDocs(
    ctx,
    stats,
    "finding_occurrences",
    findingOccurrencesBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "finding_dedupe_aliases",
    findingDedupeAliasesBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "finding_agent_retest_runs",
    findingAgentRetestsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "finding_independent_checks",
    findingIndependentChecksBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "finding_variant_hunts",
    findingVariantHuntsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "finding_bounty_reports",
    findingBountyReportsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "finding_retest_recipes",
    findingRetestRecipesBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "finding_retest_runs",
    findingRetestRunsBatch.docs,
    mode,
  );
  await deleteDocs(ctx, stats, "notes", notes, mode);
  await deleteDocs(
    ctx,
    stats,
    "cloud_network_settings",
    cloudNetworkBatch.docs,
    mode,
  );
  await deleteDocs(ctx, stats, "user_customization", customization, mode);
  await deleteDocs(
    ctx,
    stats,
    "local_sandbox_tokens",
    localSandboxTokens,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "local_sandbox_connections",
    localSandboxConnections,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "local_sandbox_heartbeats",
    localSandboxHeartbeatsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "agent_local_auto_continues",
    localAutoContinuesBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "agent_local_auto_continue_blocks",
    localAutoContinueBlocksBatch.docs,
    mode,
  );
  await deleteDocs(ctx, stats, "extra_usage", extraUsage, mode);
  await deleteDocs(ctx, stats, "team_member_usage", teamMemberUsage, mode);
  await deleteDocs(
    ctx,
    stats,
    "subscription_pauses",
    subscriptionPausesReadyToDelete,
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "subscription_pauses",
    subscriptionPausesToAnonymize,
    () => ({ user_id: DELETED_USER_ID, updated_at: now }),
    mode,
  );
  stats.hasMore ||= currentCancellationReasonsBatch.hasMore;
  await deleteDocs(
    ctx,
    stats,
    "current_cancellation_reasons",
    currentCancellationReasonsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "cancellation_reason_details",
    cancellationReasonDetails,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "research_run_members",
    researchRunMembers,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "research_user_profiles",
    researchUserProfiles,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "saved_login_envelopes",
    savedLoginEnvelopesBatch.docs,
    mode,
  );
  await deleteDocs(ctx, stats, "saved_logins", savedLoginsBatch.docs, mode);
  await deleteDocs(
    ctx,
    stats,
    "browser_handoffs",
    browserHandoffsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "active_run_steps",
    activeRunStepsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "checkout_recovery_emails",
    checkoutRecoveryEmailsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "renewal_switch_emails",
    renewalSwitchEmailsBatch.docs,
    mode,
  );
  await deleteDocs(
    ctx,
    stats,
    "top_customer_emails",
    topCustomerEmailsBatch.docs,
    mode,
  );
  await deleteDocs(ctx, stats, "email_opt_outs", emailOptOutsBatch.docs, mode);
  await deleteDocs(ctx, stats, "data_holds", dataHoldsBatch.docs, mode);
  await deleteDocs(
    ctx,
    stats,
    "data_hold_archive",
    dataHoldArchiveBatch.docs,
    mode,
  );

  const cancellationReasonsBatch = await collectByIndexBatch<
    Doc<"cancellation_reasons">
  >(ctx, budget, "cancellation_reasons", "by_user_started", (q) =>
    q.eq("user_id", userId),
  );
  const usageLogsBatch = await collectByIndexBatch<Doc<"usage_logs">>(
    ctx,
    budget,
    "usage_logs",
    "by_user",
    (q) => q.eq("user_id", userId),
  );
  const settlementOperationsBatch = await collectByIndexBatch<
    Doc<"usage_settlement_operations">
  >(ctx, budget, "usage_settlement_operations", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const settlementDebitsBatch = await collectByIndexBatch<
    Doc<"usage_settlement_debits">
  >(ctx, budget, "usage_settlement_debits", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const involuntaryChurnEventsBatch = await collectByIndexBatch<
    Doc<"involuntary_churn_events">
  >(ctx, budget, "involuntary_churn_events", "by_user_and_occurred", (q) =>
    q.eq("user_id", userId),
  );
  const referralCodesBatch = await collectByIndexBatch<Doc<"referral_codes">>(
    ctx,
    budget,
    "referral_codes",
    "by_user_id",
    (q) => q.eq("user_id", userId),
  );
  const referredAttributionsBatch = await collectByIndexBatch<
    Doc<"referral_attributions">
  >(ctx, budget, "referral_attributions", "by_referred_user_id", (q) =>
    q.eq("referred_user_id", userId),
  );
  const referrerAttributionsBatch = await collectByIndexBatch<
    Doc<"referral_attributions">
  >(ctx, budget, "referral_attributions", "by_referrer_user_id", (q) =>
    q.eq("referrer_user_id", userId),
  );
  const referralRewardsByUserBatch = await collectByIndexBatch<
    Doc<"referral_rewards">
  >(ctx, budget, "referral_rewards", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const referralRewardsByReferrerBatch = await collectByIndexBatch<
    Doc<"referral_rewards">
  >(ctx, budget, "referral_rewards", "by_referrer_user_id", (q) =>
    q.eq("referrer_user_id", userId),
  );
  const referralRewardsByReferredBatch = await collectByIndexBatch<
    Doc<"referral_rewards">
  >(ctx, budget, "referral_rewards", "by_referred_user_id", (q) =>
    q.eq("referred_user_id", userId),
  );
  const userSuspensionsBatch = await collectByIndexBatch<
    Doc<"user_suspensions">
  >(ctx, budget, "user_suspensions", "by_user_id", (q) =>
    q.eq("user_id", userId),
  );
  const revenueByUserBatch = await collectByIndexBatch<Doc<"revenue_events">>(
    ctx,
    budget,
    "revenue_events",
    "by_user_occurred",
    (q) => q.eq("user_id", userId),
  );
  const revenueByEntityBatch = await collectByIndexBatch<Doc<"revenue_events">>(
    ctx,
    budget,
    "revenue_events",
    "by_entity_occurred",
    (q) => q.eq("entity_type", "user").eq("entity_id", userId),
  );
  const extraUsagePurchasesBatch = await collectByIndexBatch<
    Doc<"extra_usage_purchases">
  >(ctx, budget, "extra_usage_purchases", "by_user_created_at", (q) =>
    q.eq("user_id", userId),
  );
  const bundleReservationsBatch = await collectByIndexBatch<
    Doc<"extra_usage_bundle_reservations">
  >(ctx, budget, "extra_usage_bundle_reservations", "by_user_attempt", (q) =>
    q.eq("user_id", userId),
  );
  const bundleAttemptsBatch = await collectByIndexBatch<
    Doc<"extra_usage_bundle_attempts">
  >(ctx, budget, "extra_usage_bundle_attempts", "by_user_attempt", (q) =>
    q.eq("user_id", userId),
  );
  const paidStartsByUserBatch = await collectByIndexBatch<
    Doc<"paid_start_events">
  >(ctx, budget, "paid_start_events", "by_user_day", (q) =>
    q.eq("user_id", userId),
  );
  const paidStartsByEntityBatch = await collectByIndexBatch<
    Doc<"paid_start_events">
  >(ctx, budget, "paid_start_events", "by_entity_day", (q) =>
    q.eq("entity_type", "user").eq("entity_id", userId),
  );
  const unitEconomicsByUserBatch = await collectByIndexBatch<
    Doc<"unit_economics_daily">
  >(ctx, budget, "unit_economics_daily", "by_user_day", (q) =>
    q.eq("user_id", userId),
  );
  const unitEconomicsByEntityBatch = await collectByIndexBatch<
    Doc<"unit_economics_daily">
  >(ctx, budget, "unit_economics_daily", "by_entity_day", (q) =>
    q.eq("entity_type", "user").eq("entity_id", userId),
  );

  const anonymizeBatches = [
    cancellationReasonsBatch,
    usageLogsBatch,
    settlementOperationsBatch,
    settlementDebitsBatch,
    involuntaryChurnEventsBatch,
    referralCodesBatch,
    referredAttributionsBatch,
    referrerAttributionsBatch,
    referralRewardsByUserBatch,
    referralRewardsByReferrerBatch,
    referralRewardsByReferredBatch,
    userSuspensionsBatch,
    revenueByUserBatch,
    revenueByEntityBatch,
    extraUsagePurchasesBatch,
    bundleReservationsBatch,
    bundleAttemptsBatch,
    paidStartsByUserBatch,
    paidStartsByEntityBatch,
    unitEconomicsByUserBatch,
    unitEconomicsByEntityBatch,
  ];
  stats.hasMore ||= anonymizeBatches.some((batch) => batch.hasMore);

  const cancellationReasons = cancellationReasonsBatch.docs;
  const usageLogs = usageLogsBatch.docs;
  const involuntaryChurnEvents = involuntaryChurnEventsBatch.docs;
  const referralCodes = referralCodesBatch.docs;
  const referredAttributions = referredAttributionsBatch.docs;
  const referrerAttributions = referrerAttributionsBatch.docs;
  const referralRewardsByUser = referralRewardsByUserBatch.docs;
  const referralRewardsByReferrer = referralRewardsByReferrerBatch.docs;
  const referralRewardsByReferred = referralRewardsByReferredBatch.docs;
  const userSuspensions = userSuspensionsBatch.docs;
  const revenueByUser = revenueByUserBatch.docs;
  const revenueByEntity = revenueByEntityBatch.docs;
  const extraUsagePurchases = extraUsagePurchasesBatch.docs;
  const paidStartsByUser = paidStartsByUserBatch.docs;
  const paidStartsByEntity = paidStartsByEntityBatch.docs;
  const unitEconomicsByUser = unitEconomicsByUserBatch.docs;
  const unitEconomicsByEntity = unitEconomicsByEntityBatch.docs;

  await anonymizeDocs(
    ctx,
    stats,
    "cancellation_reasons",
    cancellationReasons,
    () => ({
      user_id: DELETED_USER_ID,
      reason_details_id: undefined,
      updated_at: now,
    }),
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "usage_logs",
    usageLogs,
    () => ({
      user_id: DELETED_USER_ID,
      chat_id: undefined,
      assistant_message_id: undefined,
    }),
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "usage_settlement_operations",
    settlementOperationsBatch.docs,
    () => ({ user_id: DELETED_USER_ID }),
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "usage_settlement_debits",
    settlementDebitsBatch.docs,
    () => ({ user_id: DELETED_USER_ID }),
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "involuntary_churn_events",
    involuntaryChurnEvents,
    (event) => ({
      user_id: DELETED_USER_ID,
      idempotency_key: `${event.stripe_event_id}:${DELETED_USER_ID}:${event._id}`,
    }),
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "referral_codes",
    referralCodes,
    (code) => ({
      user_id: DELETED_USER_ID,
      status: "deactivated",
      deactivated_at: code.deactivated_at ?? now,
      deactivated_reason: "account_deleted",
      updated_at: now,
    }),
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "referral_attributions",
    [...referredAttributions, ...referrerAttributions],
    (attribution) => ({
      referred_user_id:
        attribution.referred_user_id === userId
          ? DELETED_USER_ID
          : attribution.referred_user_id,
      referrer_user_id:
        attribution.referrer_user_id === userId
          ? DELETED_USER_ID
          : attribution.referrer_user_id,
      updated_at: now,
    }),
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "referral_rewards",
    [
      ...referralRewardsByUser,
      ...referralRewardsByReferrer,
      ...referralRewardsByReferred,
    ],
    (reward) => ({
      ...(reward.user_id === userId ? { user_id: undefined } : {}),
      ...(reward.referrer_user_id === userId
        ? { referrer_user_id: undefined }
        : {}),
      ...(reward.referred_user_id === userId
        ? { referred_user_id: undefined }
        : {}),
    }),
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "user_suspensions",
    userSuspensions,
    () => ({ user_id: DELETED_USER_ID, updated_at: now }),
    mode,
  );
  // A release must outlive what it released, or the next pass would see a
  // released ban or flag again and refuse a half-deleted account.
  if (
    !userSuspensionsBatch.hasMore &&
    !newPayerReviewBatch.hasMore &&
    !dataHoldsBatch.hasMore
  )
    await deleteDocs(
      ctx,
      stats,
      "data_hold_releases",
      dataHoldReleasesBatch.docs,
      mode,
    );

  const anonymizeEntityLedger = (row: AnyDoc) => ({
    ...(row.entity_type === "user" && row.entity_id === userId
      ? { entity_id: DELETED_USER_ID }
      : {}),
    ...(row.user_id === userId ? { user_id: undefined } : {}),
  });
  await anonymizeDocs(
    ctx,
    stats,
    "revenue_events",
    [...revenueByUser, ...revenueByEntity],
    anonymizeEntityLedger,
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "extra_usage_purchases",
    extraUsagePurchases,
    () => ({ user_id: DELETED_USER_ID, updated_at: now }),
    mode,
  );
  // Bundle holds mirror the purchase ledger: amounts and Stripe references stay
  // for reconciliation; the user link and the chat-scoped return path do not.
  await anonymizeDocs(
    ctx,
    stats,
    "extra_usage_bundle_reservations",
    bundleReservationsBatch.docs,
    () => ({
      user_id: DELETED_USER_ID,
      return_path: undefined,
      updated_at: now,
    }),
    mode,
  );
  // Attempt mappings keep their link to the retained hold, not to the user.
  await anonymizeDocs(
    ctx,
    stats,
    "extra_usage_bundle_attempts",
    bundleAttemptsBatch.docs,
    () => ({ user_id: DELETED_USER_ID, updated_at: now }),
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "paid_start_events",
    [...paidStartsByUser, ...paidStartsByEntity],
    anonymizeEntityLedger,
    mode,
  );
  await anonymizeDocs(
    ctx,
    stats,
    "unit_economics_daily",
    [...unitEconomicsByUser, ...unitEconomicsByEntity],
    (row) => ({
      ...anonymizeEntityLedger(row),
      updated_at: now,
    }),
    mode,
  );

  return stats;
}

async function cleanupOrphanChatSummaries(
  ctx: MutationCtx,
  mode: CleanupMode,
  opts: { cursor?: string | null; numItems: number },
) {
  const stats = createStats();
  const page = await (ctx.db.query("chat_summaries") as any).paginate({
    cursor: opts.cursor ?? null,
    numItems: Math.min(opts.numItems, MAX_ORPHAN_DOCS_PER_MUTATION),
  });

  stats.orphanChatSummariesScanned = page.page.length;
  stats.orphanChatSummariesIsDone = page.isDone;
  stats.orphanChatSummariesContinueCursor = page.continueCursor ?? undefined;
  stats.hasMore = !page.isDone;

  const orphanSummaries: Doc<"chat_summaries">[] = [];
  for (const summary of page.page as Doc<"chat_summaries">[]) {
    const chat = await firstByIndex<Doc<"chats">>(
      ctx,
      "chats",
      "by_chat_id",
      (q) => q.eq("id", summary.chat_id),
    );
    if (!chat) {
      orphanSummaries.push(summary);
    }
  }

  stats.orphanChatSummariesDeleted = orphanSummaries.length;
  await deleteDocs(ctx, stats, "chat_summaries", orphanSummaries, mode);
  return stats;
}

async function cleanupOrphanSubagentRows(
  ctx: MutationCtx,
  mode: CleanupMode,
  table: OrphanSubagentTable,
  opts: { cursor?: string | null; numItems: number },
) {
  const stats = createStats();
  const page = await (ctx.db.query(table) as any).paginate({
    cursor: opts.cursor ?? null,
    numItems: Math.min(opts.numItems, MAX_ORPHAN_DOCS_PER_MUTATION),
  });

  stats.orphanSubagentRowsTable = table;
  stats.orphanSubagentRowsScanned = page.page.length;
  stats.orphanSubagentRowsIsDone = page.isDone;
  stats.orphanSubagentRowsContinueCursor = page.continueCursor ?? undefined;
  stats.hasMore = !page.isDone;

  const orphanRows: Array<Doc<"subagent_events"> | Doc<"subagent_work_items">> =
    [];
  for (const row of page.page as Array<
    Doc<"subagent_events"> | Doc<"subagent_work_items">
  >) {
    const run = await firstByIndex<Doc<"subagent_runs">>(
      ctx,
      "subagent_runs",
      "by_subagent_id",
      (q) => q.eq("subagent_id", row.subagent_id),
    );
    if (!run) orphanRows.push(row);
  }

  stats.orphanSubagentRowsDeleted = orphanRows.length;
  await deleteDocs(ctx, stats, table, orphanRows, mode);
  return stats;
}

async function cleanupOrphanChatChildRows(
  ctx: MutationCtx,
  mode: CleanupMode,
  table: OrphanChatChildTable,
  opts: { cursor?: string | null; numItems: number },
) {
  const stats = createStats();
  const page = await (ctx.db.query(table) as any).paginate({
    cursor: opts.cursor ?? null,
    numItems: Math.min(opts.numItems, MAX_ORPHAN_DOCS_PER_MUTATION),
  });

  stats.orphanChatChildRowsTable = table;
  stats.orphanChatChildRowsScanned = page.page.length;
  stats.orphanChatChildRowsIsDone = page.isDone;
  stats.orphanChatChildRowsContinueCursor = page.continueCursor ?? undefined;
  stats.hasMore = !page.isDone;

  const orphanRows: Array<
    Doc<"model_history"> | Doc<"agent_steers"> | Doc<"queued_messages">
  > = [];
  for (const row of page.page as Array<
    Doc<"model_history"> | Doc<"agent_steers"> | Doc<"queued_messages">
  >) {
    const chat = await firstByIndex<Doc<"chats">>(
      ctx,
      "chats",
      "by_chat_id",
      (q) => q.eq("id", row.chat_id),
    );
    if (!chat) orphanRows.push(row);
  }

  stats.orphanChatChildRowsDeleted = orphanRows.length;
  await deleteDocs(ctx, stats, table, orphanRows, mode);
  return stats;
}

/**
 * Preserve the legacy public function as a fail-closed compatibility shim.
 * Account deletion must run through the server route so Trigger runs and
 * provider resources are terminated before their durable identifiers vanish.
 */
export const deleteAllUserData = mutation({
  args: {},
  returns: cleanupStatsValidator,
  handler: async (ctx) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new Error("Unauthorized: User not authenticated");
    }

    throw new Error(
      "Direct user data deletion is disabled; use the secure account deletion endpoint",
    );
  },
});

export const beginUserDataDeletionByService = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    // A banned or held account cannot be deleted; check before the fence is
    // written, and again on a retry after a later ban or hold.
    await assertUserCanAccessChatHistory(ctx, args.userId);
    await assertNoEvidenceHold(ctx.db, args.userId);
    const existing = await ctx.db
      .query("user_deletion_fences")
      .withIndex("by_user_id", (q) => q.eq("user_id", args.userId))
      .unique();
    if (!existing) {
      const resumingPauses = await ctx.db
        .query("subscription_pauses")
        .withIndex("by_user_status", (q) =>
          q.eq("user_id", args.userId).eq("status", "resuming"),
        )
        .take(MAX_RESUME_CLAIMS_PER_DELETION_START + 1);

      if (
        resumingPauses.length > MAX_RESUME_CLAIMS_PER_DELETION_START ||
        resumingPauses.some(
          (pause) =>
            pause.resume_claim_version !==
              DELETION_COORDINATED_RESUME_CLAIM_VERSION ||
            pause.resume_side_effect_authorized_at !== undefined,
        )
      ) {
        return false;
      }

      // These versioned claims have not crossed the Stripe side-effect
      // barrier, so canceling them and inserting the fence in this same
      // transaction safely gives deletion ownership of the user.
      const canceledAt = Date.now();
      for (const pause of resumingPauses) {
        await ctx.db.patch(pause._id, {
          status: "canceled",
          canceled_at: canceledAt,
          resume_claimed_at: undefined,
          resume_claim_version: undefined,
          resume_side_effect_authorized_at: undefined,
          updated_at: canceledAt,
        });
      }
      await ctx.db.insert("user_deletion_fences", {
        user_id: args.userId,
        started_at: canceledAt,
      });
    }
    return true;
  },
});

export const deleteAllUserDataByService = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    preservedOrganizationIds: v.optional(v.array(v.string())),
  },
  returns: cleanupStatsValidator,
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    await assertUserCanAccessChatHistory(ctx, args.userId);
    return await cleanupUserDataForUser(ctx, args.userId, "execute", {
      preservedOrganizationIds: args.preservedOrganizationIds,
    });
  },
});

export const cleanupDeletedUserResidue = mutation({
  args: {
    serviceKey: v.string(),
    userIds: v.optional(v.array(v.string())),
    dryRun: v.optional(v.boolean()),
    deleteOrphanChatSummaries: v.optional(v.boolean()),
    orphanSubagentTable: v.optional(
      v.union(v.literal("subagent_events"), v.literal("subagent_work_items")),
    ),
    orphanChatChildTable: v.optional(
      v.union(
        v.literal("model_history"),
        v.literal("agent_steers"),
        v.literal("queued_messages"),
      ),
    ),
    orphanCursor: v.optional(v.union(v.string(), v.null())),
    orphanNumItems: v.optional(v.number()),
  },
  returns: cleanupStatsValidator,
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const mode: CleanupMode = args.dryRun === false ? "execute" : "dryRun";
    const stats = createStats();
    const userIds = args.userIds ?? [];
    const orphanOperations =
      Number(args.deleteOrphanChatSummaries === true) +
      Number(args.orphanSubagentTable !== undefined) +
      Number(args.orphanChatChildTable !== undefined);

    if (userIds.length === 0 && orphanOperations === 0) {
      throw new Error("Pass at least one userId or select one orphan cleanup");
    }

    if (userIds.length > 0 && orphanOperations > 0) {
      throw new Error(
        "Run user data cleanup and orphan cleanup in separate mutations to keep Convex transactions bounded",
      );
    }

    if (orphanOperations > 1) {
      throw new Error(
        "Run each orphan cleanup in a separate mutation to keep Convex transactions bounded",
      );
    }

    if (userIds.length > MAX_RESIDUE_USER_IDS_PER_MUTATION) {
      throw new Error(
        "cleanupDeletedUserResidue processes one userId per mutation to keep Convex transactions bounded",
      );
    }

    for (const userId of userIds) {
      mergeStats(stats, await cleanupUserDataForUser(ctx, userId, mode));
    }

    if (args.deleteOrphanChatSummaries) {
      mergeStats(
        stats,
        await cleanupOrphanChatSummaries(ctx, mode, {
          cursor: args.orphanCursor,
          numItems: Math.min(Math.max(args.orphanNumItems ?? 500, 1), 1000),
        }),
      );
    }

    if (args.orphanSubagentTable) {
      mergeStats(
        stats,
        await cleanupOrphanSubagentRows(ctx, mode, args.orphanSubagentTable, {
          cursor: args.orphanCursor,
          numItems: Math.min(Math.max(args.orphanNumItems ?? 100, 1), 100),
        }),
      );
    }

    if (args.orphanChatChildTable) {
      mergeStats(
        stats,
        await cleanupOrphanChatChildRows(ctx, mode, args.orphanChatChildTable, {
          cursor: args.orphanCursor,
          numItems: Math.min(Math.max(args.orphanNumItems ?? 100, 1), 1000),
        }),
      );
    }

    return stats;
  },
});

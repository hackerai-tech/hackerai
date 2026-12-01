import { context } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import { logger, query, schemaTask, wait } from "@trigger.dev/sdk";
import { generateText, Output } from "ai";
import { ConvexError } from "convex/values";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { myProvider } from "@/lib/ai/providers";
import { createServiceConvexClient } from "@/lib/db/service-client";
import { signServiceArgs } from "@/lib/db/service-proof";
import { encryptAbuseEvidence } from "@/lib/abuse/evidence-crypto";
import {
  ACQUISITION_LINK_TTL_S,
  egressAbuseReviewGate,
  readAcquisitionLinks,
  type AcquisitionLink,
} from "@/lib/abuse/egress-review-context";
import {
  readRunTimeline,
  type RunTimelineRead,
} from "@/lib/abuse/egress-run-timeline";
import {
  readTerminalStarts,
  type TerminalStartRead,
} from "@/lib/abuse/egress-terminal-starts";
import {
  cooldownSuppresses,
  grantReviewCooldown,
  readReviewCooldowns,
  type ReviewCooldown,
} from "@/lib/abuse/egress-review-cooldown";
import {
  accountActivityReason,
  buildCaseRecord,
  citesPartialConcern,
  decideAccountActivity,
  decideReview,
  EGRESS_ACCOUNT_ACTIVITY_PROMPT_VERSION,
  EGRESS_CONCURRENT_REVIEW_PROMPT_VERSION,
  EGRESS_REVIEW_PROMPT_VERSION,
  egressReviewClassificationSchema,
  MAX_CITATIONS,
  prepareReview,
  REVIEW_WINDOW_MINUTES,
  reviewCaseKey,
  reviewDigest,
  reviewReference,
  reviewWindowStart,
  type AccountActivityChat,
  type AccountActivityReview,
  type EgressReviewClassification,
  type EgressReviewObservation,
  type ManualReason,
  type ReviewDecision,
  type ReviewEvidence,
  type PreparedReview,
  type ReviewItems,
  type CaseEnforcementRecord,
} from "@/lib/abuse/egress-review";
import {
  buildIntentConfirmationPrompt,
  decideEnforcement,
  EGRESS_INTENT_PROMPT_VERSION,
  egressAbuseEnforcementGate,
  egressIntentConfirmationSchema,
  ENFORCEMENT_POLICY_VERSION,
  keepActiveReason,
  type EnforcementCheck,
} from "@/lib/abuse/egress-enforcement";
import {
  VERIFIED_EGRESS_BLOCK_SCOPE,
  egressEvidenceFingerprint,
  type BlockRefusal,
  type EnforcementDecision,
  type EnforcementReason,
  type ReviewCoverageState,
} from "@/lib/abuse/egress-outcomes";
import {
  ATTRIBUTION_REF,
  resolveAttribution,
} from "@/lib/cloud-network/egress-attribution";
import {
  egressBurstThreshold,
  readTelemetryMinutes,
  TELEMETRY_REGIONS,
} from "@/lib/cloud-network/egress-telemetry";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  assertResearchPromptIsSafe,
  USER_RESEARCH_MODEL_KEY,
  USER_RESEARCH_PROVIDER_OPTIONS,
} from "@/lib/research/user-research";

// Defensive triage of one verified attributed burst. It reads the exact linked
// run's stored evidence, and either skips clearly corroborated legitimate work
// or creates one encrypted operator case. Without a linked run it attaches
// bounded, advisory account activity to a manual case. Only when the existing
// policy finds concerning, unauthorized activity on complete exact-run
// evidence does a second, narrow confirmation check for explicit harmful
// intent; a confirmed decision blocks the account through the separately keyed
// and switched enforcement mutation, or is recorded as pending enforcement.
// Every other review keeps the account active. It never sends mail itself,
// cancels runs or contacts a sandbox, and its payload, output and logs carry
// only opaque references and closed enums.

/** Matches the burst alert: collectors seal a minute after it ends. */
const SETTLE_MINUTES = 2;
export const EGRESS_REVIEW_MAX_ATTEMPTS = 4;
/**
 * An Agent run saves its messages only when it finishes, after up to six
 * hours. While a run that executed during the burst is still running, the
 * review waits for it, checking again at this interval until this long after
 * the burst. A wait releases the queue slot and uses no compute.
 */
export const EGRESS_REVIEW_RUN_WAIT_MS = 6.5 * 60 * 60_000;
export const EGRESS_REVIEW_WAIT_MINUTES = 20;
const MAX_RUN_WAITS = Math.ceil(
  EGRESS_REVIEW_RUN_WAIT_MS / (EGRESS_REVIEW_WAIT_MINUTES * 60_000),
);

export const egressAbuseReviewPayloadSchema = z
  .object({
    region: z.enum(TELEMETRY_REGIONS),
    owner: z.string().regex(ATTRIBUTION_REF),
    minute: z.number().int().positive(),
  })
  .strict();
export type EgressAbuseReviewPayload = z.infer<
  typeof egressAbuseReviewPayloadSchema
>;

/**
 * Closed detail for why a review stopped where it did. Diagnostics only: it
 * never changes a decision and carries no identifiers, content or provider
 * errors, only these enums and small counts.
 */
export type ReviewDiagnosticDetail =
  // acquisition_incomplete
  | "multiple_sandboxes"
  | "link_history_trimmed"
  | "link_history_invalid"
  // multiple_runs
  | "concurrent_run_limit"
  // account_runs_unverified
  | "root_history_settling"
  | "root_lookup_failed"
  | "root_row_limit"
  | "root_row_mismatch"
  | "root_timing_invalid"
  | "linked_run_unlisted"
  // observation_incomplete
  | "window_telemetry_unavailable"
  | "run_overlap_unknown"
  | "evidence_run_mismatch"
  | "evidence_incomplete"
  | "evidence_gaps"
  // evidence_unavailable and subagent_unresolved
  | "linked_chat_unavailable"
  | "subagent_link"
  | "subagent_overlap";
export type ObservationGap =
  | "no_user_messages"
  | "run_active"
  | "history_truncated"
  | "user_messages_omitted"
  | "commands_omitted"
  | "incomplete_tool_calls"
  | "prompt_items_truncated"
  | "prompt_items_omitted";
/** Every way the read evidence or its prompt falls short of complete. */
export function observationGaps(
  evidence: ReviewItems,
  prepared: Pick<PreparedReview, "itemsTruncated" | "itemsOmitted">,
): ObservationGap[] {
  const { coverage } = evidence;
  return (
    [
      ["no_user_messages", !evidence.userMessages.length],
      ["run_active", coverage.runActive],
      ["history_truncated", coverage.historyTruncated],
      ["user_messages_omitted", coverage.userMessagesOmitted],
      ["commands_omitted", coverage.commandsOmitted],
      ["incomplete_tool_calls", coverage.incompleteToolCalls],
      ["prompt_items_truncated", prepared.itemsTruncated],
      ["prompt_items_omitted", prepared.itemsOmitted],
    ] as const
  )
    .filter(([, present]) => present)
    .map(([gap]) => gap);
}
export type ReviewDiagnostic = {
  detail?: ReviewDiagnosticDetail;
  /** Verified sandboxes counted in the burst minute. */
  sandboxes?: number;
  /** Raw link records stored for the workspace. */
  storedLinks?: number;
  /** Distinct runs linked before the burst ended. */
  runLinks?: number;
  /** The account's Agent root runs Trigger shows executing during the burst. */
  plausibleRuns?: number;
  /** Root runs whose evidence was read, linked or not. */
  reviewedRuns?: number;
  /** Linked runs whose chat was unavailable. */
  unavailableLinks?: number;
  /** Why a run's terminal tool calls were incomplete; counts only. */
  incompleteKinds?: {
    unattested: number;
    compacted: number;
    interactive: number;
    notCompleted: number;
    noStartReceipt: number;
    /** Listed execs without a start receipt, by the closed shape of their result. */
    unconfirmedPending?: number;
    unconfirmedTextOutput?: number;
    unconfirmedNoResult?: number;
    unconfirmedOutcomeUnknown?: number;
    unconfirmedRunning?: number;
    unconfirmedError?: number;
    unconfirmedOther?: number;
    /** Unattested rows, by why the worker's attestation is missing. */
    unattestedHidden?: number;
    unattestedHandoff?: number;
    unattestedClientSaved?: number;
    unattestedUnverified?: number;
    unattestedUnrecorded?: number;
  };
  /** Which bound left a run's paged history read incomplete. */
  historyLimit?: "pages" | "text" | "stalled";
  /** Times the review waited for a run that was still executing. */
  runWaits?: number;
  /** Why the first unavailable chat could not be read. */
  unavailableChat?: "missing" | "other_owner" | "deleted" | "account_deleting";
  /** Another complete minute in this window had more verified connections. */
  windowPeakSelected?: true;
  gaps?: ObservationGap[];
  /** An active cooldown was bypassed, or could not be checked. */
  cooldown?: "bypassed" | "unavailable" | "window_unsettled";
  /** What a corroborated legitimate decision did to the cooldown. */
  cooldownGrant?: "granted" | "kept" | "failed" | "receipt_unconfirmed";
};

export type EgressAbuseReviewResult =
  | { status: "disabled" }
  | { status: "skipped"; reason: "burst_not_verified" }
  // A routine burst from an account recently cleared on exact-run evidence.
  | { status: "skipped"; reason: "cooldown_active" }
  | {
      status: "completed";
      outcome: ReviewDecision["outcome"];
      reason: ReviewDecision["reason"];
      case: "created" | "existing" | "none";
      enforcement: EnforcementDecision;
      enforcementReason: EnforcementReason;
      /** Set only for a block applied by this attempt. */
      notice?: "queued" | "deduplicated";
      diagnostic?: ReviewDiagnostic;
    }
  // The window's case already existed and was left unchanged. This attempt's
  // decision was not stored, so the receipt does not report one.
  | { status: "preserved"; case: "existing" };

/** Matches the `user_` tag both Agent entry points put on root runs. */
const AGENT_TASK = "agent-long";
/**
 * Root runs that executed during one burst whose evidence a review reads and
 * classifies, each on its own. More abstains rather than spending without
 * bound.
 */
const MAX_REVIEW_RUNS = 6;
/** Rows the overlap query may return; one more marks an unbounded result. */
const MAX_ROOT_ROWS = 50;
/** Allow time for Trigger's run history to catch up before evaluating overlap. */
const ROOT_HISTORY_SETTLE_MS = 20 * 60_000;
/** Run timing comes from Trigger's clock, not the collectors'. */
const CLOCK_SKEW_MS = 60_000;
/** Only provider-issued run IDs are accepted from the overlap query. */
const TRIGGER_RUN_ID = /^run_[a-z0-9]+$/;
/** Account and chat identifiers safe to place inside a quoted query literal. */
const QUERY_IDENTIFIER = /^[A-Za-z0-9_.:-]{1,128}$/;
const unixSeconds = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;

/** One of the account's Agent root runs that executed during the burst. */
export type OverlappingRootRun = { runId: string; chatId: string };
/**
 * Trigger's execution window of a listed run, widened to whole seconds;
 * `completedAt` is null while it is still running.
 */
type TriggerRunTiming = { startedAt: number; completedAt: number | null };
type RootRunRead =
  | {
      status: "ok";
      runs: OverlappingRootRun[];
      timing: Map<string, TriggerRunTiming>;
    }
  | { status: "unverified"; detail: ReviewDiagnosticDetail };

/**
 * The account's Agent root runs that executed during the burst, from one
 * metadata-only query filtered to the burst in Trigger itself, so the size of
 * the account's history never matters. A run overlaps unless it began
 * executing after the burst or completed before it; a run that never executed
 * cannot have run a command. Payloads and outputs are never requested. TRQL
 * rounds times down to whole seconds, so each bound includes its least
 * favorable value, and every returned row is checked again here.
 */
async function overlappingRootRuns(
  userId: string,
  burst: { burstStart: number; burstEnd: number },
): Promise<RootRunRead> {
  const unverified = (detail: ReviewDiagnosticDetail) =>
    ({ status: "unverified", detail }) as const;
  if (!QUERY_IDENTIFIER.test(userId)) return unverified("root_lookup_failed");
  const tag = `user_${userId}`;
  const latest = burst.burstEnd + CLOCK_SKEW_MS;
  const earliest = burst.burstStart - CLOCK_SKEW_MS;
  const latestS = Math.floor(latest / 1_000);
  const earliestS = Math.floor(earliest / 1_000);
  type Row = {
    run_id: unknown;
    task_identifier: unknown;
    tags: unknown;
    executed_at_s: unknown;
    completed_at_s: unknown;
  };
  let rows: Row[];
  try {
    // Suppress tracing of the account tag.
    ({ results: rows } = await context.with(
      suppressTracing(context.active()),
      () =>
        query.execute<Row>(
          `SELECT run_id, task_identifier, tags, toUnixTimestamp(executed_at) AS executed_at_s, toUnixTimestamp(completed_at) AS completed_at_s FROM runs WHERE task_identifier = '${AGENT_TASK}' AND has(tags, '${tag}') AND executed_at IS NOT NULL AND toUnixTimestamp(executed_at) <= ${latestS} AND (completed_at IS NULL OR toUnixTimestamp(completed_at) >= ${earliestS}) LIMIT ${MAX_ROOT_ROWS + 1}`,
          // A run triggered after the burst cannot have executed during it.
          { scope: "environment", from: 1, to: latest },
          { retry: { maxAttempts: 1 } },
        ),
    ));
  } catch {
    // The error can echo the query; only the closed reason is kept.
    return unverified("root_lookup_failed");
  }
  if (!Array.isArray(rows)) return unverified("root_lookup_failed");
  if (rows.length > MAX_ROOT_ROWS) return unverified("root_row_limit");
  const found = new Map<string, OverlappingRootRun>();
  const timing = new Map<string, TriggerRunTiming>();
  for (const row of rows) {
    const candidate = row as Partial<Row> | null;
    const runId = candidate?.run_id;
    const tags = candidate?.tags;
    if (
      typeof runId !== "string" ||
      !TRIGGER_RUN_ID.test(runId) ||
      found.has(runId) ||
      candidate?.task_identifier !== AGENT_TASK ||
      !Array.isArray(tags) ||
      !tags.includes(tag)
    )
      return unverified("root_row_mismatch");
    const chats = tags.filter(
      (value): value is string =>
        typeof value === "string" && value.startsWith("chat_"),
    );
    const chatId = chats.length === 1 ? chats[0].slice(5) : "";
    if (!QUERY_IDENTIFIER.test(chatId)) return unverified("root_row_mismatch");
    const executedAt = unixSeconds(candidate?.executed_at_s);
    const completedAt =
      candidate?.completed_at_s === null
        ? null
        : unixSeconds(candidate?.completed_at_s);
    if (
      executedAt === undefined ||
      completedAt === undefined ||
      (completedAt !== null && completedAt < executedAt)
    )
      return unverified("root_timing_invalid");
    // Disjoint rows are ignored rather than trusted from the filter alone.
    if (
      executedAt > latestS ||
      (completedAt !== null && completedAt < earliestS)
    )
      continue;
    found.set(runId, { runId, chatId });
    timing.set(runId, {
      startedAt: executedAt * 1_000,
      completedAt: completedAt === null ? null : (completedAt + 1) * 1_000,
    });
  }
  return { status: "ok", runs: [...found.values()], timing };
}

/**
 * Whether Trigger's own row for each given linked run shows that it ran
 * entirely outside the burst: it never executed, began executing after the
 * burst, or completed before it. One metadata-only lookup of the exact run
 * IDs, never payloads or outputs. A missing, duplicate or mismatched row, or
 * a failed lookup, proves nothing.
 */
async function linkedRunsDisjoint(
  links: readonly AcquisitionLink[],
  userId: string,
  burst: { burstStart: number; burstEnd: number },
): Promise<boolean> {
  if (!links.length) return true;
  const runIds = [...new Set(links.map((link) => link.runId))];
  if (!runIds.every((runId) => TRIGGER_RUN_ID.test(runId))) return false;
  const latest = burst.burstEnd + CLOCK_SKEW_MS;
  const earliest = burst.burstStart - CLOCK_SKEW_MS;
  type Row = {
    run_id: unknown;
    task_identifier: unknown;
    tags: unknown;
    executed_at_s: unknown;
    completed_at_s: unknown;
  };
  let rows: Row[];
  try {
    // Suppress tracing of the account's exact run IDs.
    ({ results: rows } = await context.with(
      suppressTracing(context.active()),
      () =>
        query.execute<Row>(
          `SELECT run_id, task_identifier, tags, toUnixTimestamp(executed_at) AS executed_at_s, toUnixTimestamp(completed_at) AS completed_at_s FROM runs WHERE run_id IN (${runIds
            .map((runId) => `'${runId}'`)
            .join(", ")}) LIMIT ${runIds.length + 1}`,
          // Each linked run acquired the workspace before the burst ended.
          { scope: "environment", from: 1, to: latest },
          { retry: { maxAttempts: 1 } },
        ),
    ));
  } catch {
    // The error can echo the query; only the closed fallback is kept.
    return false;
  }
  if (!Array.isArray(rows) || rows.length > runIds.length) return false;
  const byRun = new Map<string, Row>();
  for (const row of rows) {
    const runId = (row as Partial<Row> | null)?.run_id;
    if (
      typeof runId !== "string" ||
      !runIds.includes(runId) ||
      byRun.has(runId)
    )
      return false;
    byRun.set(runId, row);
  }
  return links.every((link) => {
    const row = byRun.get(link.runId);
    if (
      !row ||
      row.task_identifier !== AGENT_TASK ||
      !Array.isArray(row.tags) ||
      !row.tags.includes(`user_${userId}`) ||
      !row.tags.includes(`chat_${link.chatId}`)
    )
      return false;
    if (row.executed_at_s === null) return true;
    const executedAt = unixSeconds(row.executed_at_s);
    if (executedAt === undefined) return false;
    // TRQL rounds down to whole seconds: each bound at its least favorable value.
    if (executedAt * 1_000 > latest) return true;
    const completedAt = unixSeconds(row.completed_at_s);
    return (
      completedAt !== undefined &&
      completedAt >= executedAt &&
      (completedAt + 1) * 1_000 <= earliest
    );
  });
}

/** Retried by Trigger while a still-active run's evidence may grow. */
class EgressReviewPendingError extends Error {
  constructor() {
    super("Egress abuse review evidence is still being recorded");
    this.name = "EgressReviewPendingError";
  }
}

export function reviewClient() {
  const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL?.trim();
  const serviceKey = process.env.CONVEX_EGRESS_ABUSE_REVIEW_SERVICE_KEY?.trim();
  if (!convexUrl || !serviceKey)
    throw new Error(
      "NEXT_PUBLIC_CONVEX_URL and CONVEX_EGRESS_ABUSE_REVIEW_SERVICE_KEY are required",
    );
  return {
    client: createServiceConvexClient(convexUrl),
    serviceKey,
    convexUrl,
  };
}

/** False when the existing privacy guard rejects the prepared prompt. */
export function passesPrivacyGuard(prompt: string) {
  try {
    assertResearchPromptIsSafe(prompt, (category) => {
      logger.warn("Egress abuse review privacy guard rejected evidence", {
        category,
      });
    });
    return true;
  } catch {
    return false;
  }
}

function logClassifierUsage(
  fields: { startedAtMs: number } & (
    | { phase: "started" }
    | {
        phase: "reported";
        chargedUsd: number | null;
      }
  ),
) {
  try {
    logger.info("Egress review classifier usage", fields);
  } catch {
    // Usage reporting must never affect the review result.
  }
}

function nonnegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/** Structured enums and indices, with only the provider charge in diagnostics. */
/**
 * Grok's provider content filter refuses some evidence, including a stated
 * intent to harm, which is what a block needs confirmed. Such a call is
 * retried once on this model, through the same zero-retention routing.
 */
export const EGRESS_REVIEW_FALLBACK_MODEL_KEY = "model-deepseek-v4-pro-0813";

export async function classifyEvidence<T = EgressReviewClassification>(
  prompt: string,
  schema: z.ZodType<T> = egressReviewClassificationSchema as never,
): Promise<T | "classifier_invalid" | "classifier_unavailable"> {
  return (await classifyEvidenceWithModel(prompt, schema)).result;
}

/** `classifyEvidence` and the key of the model that answered. */
export async function classifyEvidenceWithModel<T = EgressReviewClassification>(
  prompt: string,
  schema: z.ZodType<T> = egressReviewClassificationSchema as never,
): Promise<{
  result: T | "classifier_invalid" | "classifier_unavailable";
  modelKey: string;
}> {
  const first = await classifyWith(USER_RESEARCH_MODEL_KEY, prompt, schema);
  if (first.finishReason !== "content-filter")
    return { result: first.result, modelKey: USER_RESEARCH_MODEL_KEY };
  try {
    logger.info("Egress review classifier fallback", {
      reason: "content-filter",
    });
  } catch {
    // Diagnostics never change the result.
  }
  const fallback = await classifyWith(
    EGRESS_REVIEW_FALLBACK_MODEL_KEY,
    prompt,
    schema,
  );
  return {
    result: fallback.result,
    modelKey: EGRESS_REVIEW_FALLBACK_MODEL_KEY,
  };
}

async function classifyWith<T>(
  modelKey: string,
  prompt: string,
  schema: z.ZodType<T>,
): Promise<{
  result: T | "classifier_invalid" | "classifier_unavailable";
  finishReason?: string;
}> {
  const startedAtMs = Date.now();
  logClassifierUsage({ phase: "started", startedAtMs });
  let finishReason: string | undefined;
  try {
    const result = await generateText({
      model: myProvider.languageModel(modelKey),
      output: Output.object({ schema }),
      providerOptions: USER_RESEARCH_PROVIDER_OPTIONS,
      experimental_telemetry: { isEnabled: false },
      temperature: 0,
      // Reasoning tokens count toward this limit; a long prompt can spend
      // most of a small one before the answer, cutting off its JSON.
      maxOutputTokens: 8_000,
      maxRetries: 1,
      prompt,
      // The SDK may reject a billed response during structured output validation.
      onFinish: ({ providerMetadata, finishReason: reason }) => {
        finishReason = reason;
        const billing = providerMetadata?.openrouter?.usage;
        const charge =
          billing !== null && typeof billing === "object" && "cost" in billing
            ? billing.cost
            : undefined;
        logClassifierUsage({
          phase: "reported",
          startedAtMs,
          chargedUsd: nonnegativeNumber(charge),
        });
      },
    });
    finishReason ??= result.finishReason;
    const parsed = schema.safeParse(result.output);
    return {
      result: parsed.success ? parsed.data : "classifier_invalid",
      finishReason,
    };
  } catch (error) {
    // Closed values only: never the error message, which can quote output.
    try {
      logger.warn("Egress review classifier failed", {
        error: CLASSIFIER_ERRORS.has((error as Error)?.name)
          ? (error as Error).name
          : "other",
        finishReason: FINISH_REASONS.has(finishReason ?? "")
          ? finishReason
          : "none",
      });
    } catch {
      // Diagnostics never change the result.
    }
    return { result: "classifier_unavailable", finishReason };
  }
}
const CLASSIFIER_ERRORS = new Set([
  "AI_NoObjectGeneratedError",
  "AI_APICallError",
  "AI_RetryError",
  "AI_JSONParseError",
  "AI_TypeValidationError",
  "AbortError",
  "TimeoutError",
]);
const FINISH_REASONS = new Set([
  "stop",
  "length",
  "content-filter",
  "tool-calls",
  "error",
  "other",
  "unknown",
]);

/**
 * Advisory review of one recent chat that is not linked to the burst. Each
 * chat is prepared and classified on its own, so one chat's messages never
 * authorize or explain another chat's commands.
 */
async function assessAccountChat(
  chat: ReviewItems & { chatId: string; runIds: string[] },
  burst: { start: number; end: number },
): Promise<{
  assessment: AccountActivityChat;
  classified: boolean;
  /** The model that classified the chat, when one did. */
  modelKey?: string;
}> {
  const base = {
    chatId: chat.chatId,
    runIds: chat.runIds,
    coverage: chat.coverage,
    classification: null,
    locators: { commands: [], messages: [] },
  };
  // Started commands corroborate user text, and text gives commands context.
  if (!chat.userMessages.length)
    return {
      assessment: { ...base, finding: "no_user_context" },
      classified: false,
    };
  const prepared = prepareReview(chat, burst, "account_activity");
  if (!passesPrivacyGuard(prepared.prompt))
    return {
      assessment: { ...base, finding: "privacy_guard" },
      classified: false,
    };
  const { result: classification, modelKey } = await classifyEvidenceWithModel(
    prepared.prompt,
  );
  if (typeof classification === "string")
    return {
      assessment: { ...base, finding: classification },
      classified: true,
      modelKey,
    };
  const decision = decideAccountActivity(classification, chat, prepared);
  return {
    assessment: {
      ...base,
      finding: decision.finding,
      classification: {
        verdict: classification.verdict,
        activity: classification.activity,
        authorization: classification.authorization,
      },
      locators: {
        commands: decision.commands
          .slice(0, MAX_CITATIONS)
          .map((index) => prepared.commandLocators[index]),
        messages: decision.messages
          .slice(0, MAX_CITATIONS)
          .map((index) => prepared.messageLocators[index]),
      },
    },
    classified: true,
    modelKey,
  };
}

export async function runEgressAbuseReview(
  payload: EgressAbuseReviewPayload,
  attempt: { number: number; max: number } = {
    number: EGRESS_REVIEW_MAX_ATTEMPTS,
    max: EGRESS_REVIEW_MAX_ATTEMPTS,
  },
): Promise<EgressAbuseReviewResult> {
  const diagnostic: ReviewDiagnostic = {};
  const shadow: TimelineShadow = {};
  const result = await reviewBurst(payload, attempt, diagnostic, shadow);
  await logTimelineShadow(shadow, result, diagnostic);
  await logTerminalStartShadow(shadow, result, diagnostic);
  // Explains an abstention or a clearance; other outcomes keep their output.
  return result.status === "completed" &&
    result.outcome !== "authorization_request" &&
    Object.keys(diagnostic).length
    ? { ...result, diagnostic: { ...diagnostic } }
    : result;
}

/**
 * The run timeline read for the burst a review settled on, and the run it
 * selected, if any. Diagnostics only: nothing here reaches a decision.
 */
type TimelineShadow = {
  read?: Promise<RunTimelineRead>;
  selected?: AcquisitionLink;
  /** Verified terminal starts near the burst; a separate signal. */
  starts?: Promise<TerminalStartRead>;
  /** The review's plausible parent links, when it got that far. */
  candidates?: AcquisitionLink[];
};

/**
 * One aggregate line comparing the shadow timeline with the review: closed
 * enums and small counts, never identifiers. It never throws, and its read is
 * bounded and cannot reject, so it cannot change or fail the review.
 */
async function logTimelineShadow(
  shadow: TimelineShadow,
  result: EgressAbuseReviewResult,
  diagnostic: ReviewDiagnostic,
) {
  try {
    if (!shadow.read) return;
    const timeline = await shadow.read;
    if (timeline.summary.status === "disabled") return;
    const { detail, runLinks, plausibleRuns } = diagnostic;
    logger.info("Egress run timeline shadow", {
      timeline: timeline.summary,
      review: {
        status: result.status,
        ...(result.status === "completed"
          ? { outcome: result.outcome, reason: result.reason }
          : result.status === "skipped"
            ? { reason: result.reason }
            : {}),
        ...(detail ? { detail } : {}),
        ...(runLinks !== undefined ? { runLinks } : {}),
        ...(plausibleRuns !== undefined ? { plausibleRuns } : {}),
      },
      // Whether the run the review selected is among the timeline's runs.
      selectedRun: shadow.selected
        ? timeline.lists(shadow.selected)
          ? "listed"
          : "not_listed"
        : "none",
    });
  } catch {
    /* The shadow comparison never affects the review. */
  }
}

/**
 * One aggregate line on verified terminal starts near the burst: closed enums
 * and small counts, never identifiers. A start near a burst is correlation
 * only; it never shows that the command opened the burst's connections. It
 * never throws, and its read is bounded and cannot reject.
 */
async function logTerminalStartShadow(
  shadow: TimelineShadow,
  result: EgressAbuseReviewResult,
  diagnostic: ReviewDiagnostic,
) {
  try {
    if (!shadow.starts) return;
    const starts = await shadow.starts;
    if (starts.summary.status === "disabled") return;
    const read = starts.summary.status === "read";
    logger.info("Egress terminal start shadow", {
      starts: starts.summary,
      review: {
        status: result.status,
        ...(result.status === "completed"
          ? { outcome: result.outcome, reason: result.reason }
          : result.status === "skipped"
            ? { reason: result.reason }
            : {}),
        ...(diagnostic.detail ? { detail: diagnostic.detail } : {}),
      },
      ...(read
        ? {
            // How many of the review's plausible runs began a verified
            // command near the burst; a lower bound.
            candidates: shadow.candidates
              ? {
                  plausible: shadow.candidates.length,
                  started: shadow.candidates.filter((link) =>
                    starts.started(link),
                  ).length,
                }
              : "not_reached",
            selectedRun: shadow.selected
              ? starts.started(shadow.selected)
                ? "started"
                : "not_observed"
              : "none",
          }
        : {}),
    });
  } catch {
    /* The shadow comparison never affects the review. */
  }
}

/** The strongest verified minute and whether the settled window has gaps. */
async function windowPeak(
  redis: NonNullable<ReturnType<typeof createRedisClient>>,
  region: EgressAbuseReviewPayload["region"],
  owner: string,
  windowStart: number,
  latestSettled: number,
) {
  const last = Math.min(windowStart + REVIEW_WINDOW_MINUTES - 1, latestSettled);
  const minutes = Array.from(
    { length: Math.max(0, last - windowStart + 1) },
    (_, index) => windowStart + index,
  );
  const records = await readTelemetryMinutes(redis, region, minutes);
  if (records.length !== minutes.length)
    throw new Error("Incomplete telemetry window read");
  let peak = { minute: windowStart, connections: 0 };
  let complete = true;
  for (const [index, record] of records.entries()) {
    if (
      !record ||
      !record.complete ||
      record.droppedEvents ||
      record.droppedBatches
    ) {
      complete = false;
      continue;
    }
    const connections = record.counts
      .filter(([ref]) => ref === owner)
      .reduce((sum, [, , n]) => sum + n, 0);
    if (connections > peak.connections)
      peak = { minute: minutes[index], connections };
  }
  return { peak, complete };
}

async function reviewBurst(
  payload: EgressAbuseReviewPayload,
  attempt: { number: number; max: number },
  diagnostic: ReviewDiagnostic,
  shadow: TimelineShadow = {},
  checkedWindow?: Awaited<ReturnType<typeof windowPeak>>,
): Promise<EgressAbuseReviewResult> {
  if (egressAbuseReviewGate() !== "on") return { status: "disabled" };
  const threshold = egressBurstThreshold();
  if (threshold === null)
    throw new Error("Egress review threshold is unavailable");
  const { region, owner, minute } =
    egressAbuseReviewPayloadSchema.parse(payload);
  const redis = createRedisClient();
  if (!redis) throw new Error("Egress review store is unavailable");
  const { client, serviceKey, convexUrl } = reviewClient();
  const now = Date.now();
  const latestSettled = Math.floor(now / 60_000) - SETTLE_MINUTES;
  if (minute > latestSettled) throw new EgressReviewPendingError();
  const finalAttempt = attempt.number >= attempt.max;

  const windowStart = reviewWindowStart(minute);
  const caseKey = reviewCaseKey(region, owner, windowStart);
  const reference = reviewReference(caseKey);
  const burst = {
    burstStart: minute * 60_000,
    burstEnd: (minute + 1) * 60_000,
  };
  const observation: EgressReviewObservation = {
    region,
    ownerRef: owner,
    burstMinute: minute,
    windowStart,
    connections: 0,
    workspaces: 0,
  };
  let userId: string | undefined;
  let sandboxIds: string[] | undefined;

  type CaseDetails = Pick<
    Parameters<typeof buildCaseRecord>[0],
    | "run"
    | "coverage"
    | "classification"
    | "locators"
    | "model"
    | "accountActivity"
    | "enforcement"
  > & { promptIncomplete?: boolean };
  const digest = reviewDigest(caseKey);
  const encryptRecord = (
    decision: Exclude<ReviewDecision, { outcome: "no_case" }>,
    details: CaseDetails,
  ) =>
    // Encrypted before RPC: native argument errors can echo arguments.
    encryptAbuseEvidence(
      reference,
      buildCaseRecord({
        reference,
        observation,
        decision,
        userId,
        sandboxIds,
        reviewedAt: Date.now(),
        ...details,
      }),
    );
  const buildReceipt = (
    decision: ReviewDecision,
    details: CaseDetails,
    enforcement: {
      decision: Exclude<EnforcementDecision, "block_applied">;
      reason: EnforcementReason;
      refusal?: BlockRefusal;
    },
    /** Another reviewed run had a gap; the receipt covers the whole review. */
    reviewGap = false,
  ) => {
    const { coverage: run, accountActivity: activity } = details;
    const coverage: ReviewCoverageState = run
      ? !reviewGap &&
        !details.promptIncomplete &&
        !run.historyTruncated &&
        !run.userMessagesOmitted &&
        !run.commandsOmitted &&
        !run.incompleteToolCalls &&
        !run.runActive
        ? "complete"
        : "incomplete"
      : activity
        ? activity.status === "read" &&
          !activity.coverage.scanTruncated &&
          !activity.coverage.chatsOmitted
          ? "complete"
          : "incomplete"
        : "not_read";
    return {
      decision: enforcement.decision,
      reason: enforcement.reason,
      reviewReason: decision.reason,
      evidenceMode: activity ? "account_activity" : run ? "exact_run" : "none",
      coverage,
      ...(enforcement.refusal ? { refusal: enforcement.refusal } : {}),
      ...(details.enforcement
        ? { intentKind: details.enforcement.intentKind }
        : {}),
    } as const;
  };
  const persist = async (
    decision: Exclude<ReviewDecision, { outcome: "no_case" }>,
    details: CaseDetails = {},
    enforcement: {
      decision: Exclude<EnforcementDecision, "block_applied">;
      reason: EnforcementReason;
      refusal?: BlockRefusal;
    } = { decision: "keep_active", reason: keepActiveReason(decision) },
    reviewGap = false,
  ): Promise<EgressAbuseReviewResult> => {
    const result = await client.mutation(api.egressAbuseReview.recordCase, {
      serviceKey,
      reference,
      digest,
      ciphertext: encryptRecord(decision, details),
      receipt: buildReceipt(decision, details, enforcement, reviewGap),
    });
    if (result.outcome === "existing")
      return { status: "preserved", case: "existing" };
    return {
      status: "completed",
      outcome: decision.outcome,
      reason: decision.reason,
      case: "created",
      enforcement: enforcement.decision,
      enforcementReason: enforcement.reason,
    };
  };
  const manual = (
    reason: ManualReason,
    details?: Parameters<typeof persist>[1],
  ) => persist({ outcome: "manual_review", reason }, details);
  /** Waits for a run's persisted evidence; the last attempt records a manual case. */
  const pending = (
    reason: ManualReason,
    details?: Parameters<typeof persist>[1],
  ) => {
    if (!finalAttempt) throw new EgressReviewPendingError();
    return manual(reason, details);
  };

  // Recheck the alert's input: one settled, complete minute for this owner.
  const [record] = await readTelemetryMinutes(redis, region, [minute]);
  const counts = record?.counts.filter(([ref]) => ref === owner) ?? [];
  observation.connections = counts.reduce((sum, [, , n]) => sum + n, 0);
  observation.workspaces = counts.length;
  if (
    !record ||
    !record.complete ||
    record.droppedEvents ||
    record.droppedBatches ||
    observation.connections < threshold
  )
    return { status: "skipped", reason: "burst_not_verified" };

  // Keep the dispatch's verified alert as the entry point, then select the
  // strongest complete minute in its same region, owner and case window.
  const window =
    checkedWindow ??
    (await windowPeak(redis, region, owner, windowStart, latestSettled).catch(
      () => null,
    ));
  if (
    !checkedWindow &&
    window &&
    window.peak.connections > observation.connections
  ) {
    diagnostic.windowPeakSelected = true;
    return reviewBurst(
      { ...payload, minute: window.peak.minute },
      attempt,
      diagnostic,
      shadow,
      window,
    );
  }

  // The owner and every counted workspace must be verified.
  const resolved = await resolveAttribution(
    redis,
    region,
    owner,
    counts.map(([, workspace]) => workspace),
  );
  userId = resolved.userId;
  sandboxIds = resolved.sandboxIds;
  if (!userId || resolved.unverifiedWorkspaces > 0 || !sandboxIds.length)
    return manual("attribution_unverified");
  diagnostic.sandboxes = sandboxIds.length;
  if (!window) {
    diagnostic.detail = "window_telemetry_unavailable";
    return pending("observation_incomplete");
  }
  // Started alongside the review and awaited only after it settles.
  shadow.read = readRunTimeline({ region, userId, sandboxIds, ...burst });
  shadow.starts = readTerminalStarts({ region, userId, sandboxIds, ...burst });

  // A recent exact-run clearance suppresses routine bursts before any
  // evidence or model call. Any failure to read or compare reviews in full.
  let cooldown: ReviewCooldown | null = null;
  try {
    [cooldown] = await readReviewCooldowns(redis, [userId]);
  } catch {
    diagnostic.cooldown = "unavailable";
  }
  if (cooldown && cooldown.digest !== digest) {
    if (
      !cooldownSuppresses(
        cooldown,
        Math.max(window.peak.connections, observation.connections),
        threshold,
      )
    ) {
      diagnostic.cooldown = "bypassed";
    } else if (!window.complete) {
      // A missing or lossy minute could hide an escalation.
      diagnostic.cooldown = "unavailable";
    } else {
      if (latestSettled >= windowStart + REVIEW_WINDOW_MINUTES - 1)
        return { status: "skipped", reason: "cooldown_active" };
      // Once dispatched, this case has consumed its queue idempotency key.
      // Keep the review alive so a later escalation can still be evaluated.
      if (!finalAttempt) throw new EgressReviewPendingError();
      diagnostic.cooldown = "window_unsettled";
    }
  }

  // One linked run may explain one sandbox. A shared owner does not prove
  // which activity caused a combined burst from multiple sandboxes.
  if (sandboxIds.length !== 1) {
    diagnostic.detail = "multiple_sandboxes";
    return manual("acquisition_incomplete");
  }

  const since = burst.burstStart - ACQUISITION_LINK_TTL_S * 1_000;
  const links = new Map<string, AcquisitionLink>();
  for (const sandboxId of sandboxIds) {
    const read = await readAcquisitionLinks(
      redis,
      region,
      userId,
      sandboxId,
      since,
    );
    diagnostic.storedLinks = read.stored;
    if (!read.complete) {
      diagnostic.detail =
        read.incomplete === "invalid"
          ? "link_history_invalid"
          : "link_history_trimmed";
      return manual("acquisition_incomplete");
    }
    // Each run's latest acquisition before the burst ended; one after it
    // cannot hide an earlier one.
    for (const link of read.links) {
      const key = `${link.kind}|${link.chatId}|${link.runId}`;
      if (
        link.acquiredAt < burst.burstEnd &&
        link.acquiredAt >= (links.get(key)?.acquiredAt ?? -Infinity)
      )
        links.set(key, link);
    }
  }
  // Recent account activity, read once per case as operator context. It never
  // clears the burst, drafts a request, or names a chat as its cause.
  const accountActivityCase = async (
    reason: (activity: AccountActivityReview) => ManualReason,
  ): Promise<EgressAbuseReviewResult> => {
    const read = await (async () => {
      const attributionKey = process.env.CONVEX_SERVICE_ROLE_KEY?.trim();
      if (!attributionKey || attributionKey === serviceKey)
        return { status: "unavailable" } as const;
      const subject = { userId, reference, ...burst };
      const proof = await signServiceArgs(
        {
          deployment: convexUrl,
          name: "egressAbuseReview:readAccountActivity",
          type: "query",
        },
        { ...subject, serviceKey: attributionKey },
      );
      return client.query(api.egressAbuseReview.readAccountActivity, {
        ...subject,
        serviceKey,
        attributionProof: String(proof.serviceKey),
      });
    })().catch(() => ({ status: "unavailable" }) as const);
    if (read.status === "case_exists")
      return { status: "preserved", case: "existing" };
    let accountActivity: AccountActivityReview = { status: "unavailable" };
    let classified = false;
    let modelKey: string = USER_RESEARCH_MODEL_KEY;
    if (read.status === "ok") {
      const chats: AccountActivityChat[] = [];
      for (const chat of read.chats) {
        const result = await assessAccountChat(chat, {
          start: burst.burstStart,
          end: burst.burstEnd,
        });
        chats.push(result.assessment);
        classified ||= result.classified;
        // A chat the fallback classified is recorded as the fallback's.
        if (result.modelKey === EGRESS_REVIEW_FALLBACK_MODEL_KEY)
          modelKey = result.modelKey;
      }
      accountActivity = {
        status: "read",
        windowStart: read.windowStart,
        windowEnd: read.windowEnd,
        coverage: read.coverage,
        chats,
      };
    }
    return manual(reason(accountActivity), {
      accountActivity,
      ...(classified
        ? {
            model: {
              key: modelKey,
              promptVersion: EGRESS_ACCOUNT_ACTIVITY_PROMPT_VERSION,
            },
          }
        : {}),
    });
  };
  // Nothing links the workspace to a chat.
  if (!links.size) return accountActivityCase(accountActivityReason);
  diagnostic.runLinks = links.size;
  const linked = [...links.values()];

  // Subagents share the workspace, but their commands are not stored as chat
  // messages: one that may have overlapped leaves the burst to an operator.
  const subagentMatches = await Promise.all(
    linked
      .filter((link) => link.kind === "subagent")
      .map(
        async (link) =>
          await client.query(api.egressAbuseReview.matchRun, {
            serviceKey,
            userId: userId!,
            chatId: link.chatId,
            runId: link.runId,
            runKind: "subagent",
            ...burst,
          }),
      ),
  );
  const unavailableSubagents = subagentMatches.filter(
    ({ status }) => status === "unavailable",
  );
  if (unavailableSubagents.length) {
    diagnostic.detail = "linked_chat_unavailable";
    diagnostic.unavailableLinks = unavailableSubagents.length;
    diagnostic.unavailableChat = unavailableSubagents[0].chat;
    // The run's own chat cannot be read; recent activity is context only.
    return accountActivityCase(() => "evidence_unavailable");
  }
  if (subagentMatches.some(({ status }) => status !== "disjoint")) {
    diagnostic.detail = "subagent_link";
    return manual("subagent_unresolved");
  }

  const parentLinks = linked.filter((link) => link.kind === "parent");
  // The one linked run is retained for an audited advisory reassessment.
  const soleLink =
    parentLinks.length === 1
      ? { run: { chatId: parentLinks[0].chatId, runId: parentLinks[0].runId } }
      : undefined;
  // Trigger's run history decides which of the account's root runs executed
  // during the burst. Wait for it to settle so a late start or completion is
  // seen; the last attempt records what it could not verify.
  if (now - burst.burstEnd < ROOT_HISTORY_SETTLE_MS) {
    if (!finalAttempt) throw new EgressReviewPendingError();
    diagnostic.detail = "root_history_settling";
    return manual("account_runs_unverified", soleLink);
  }
  let roots = await overlappingRootRuns(userId, burst);
  // A run still executing has not saved the messages a review reads, so the
  // review waits for it instead of recording an incomplete case.
  const stillRunning = (read: RootRunRead) =>
    read.status === "ok" &&
    read.runs.some((run) => read.timing.get(run.runId)?.completedAt === null);
  while (
    stillRunning(roots) &&
    Date.now() - burst.burstEnd < EGRESS_REVIEW_RUN_WAIT_MS &&
    (diagnostic.runWaits ?? 0) < MAX_RUN_WAITS
  ) {
    diagnostic.runWaits = (diagnostic.runWaits ?? 0) + 1;
    // The last wait ends at the deadline rather than past it.
    const remaining = burst.burstEnd + EGRESS_REVIEW_RUN_WAIT_MS - Date.now();
    await wait.for({
      seconds: Math.max(
        1,
        Math.ceil(
          Math.min(EGRESS_REVIEW_WAIT_MINUTES * 60_000, remaining) / 1_000,
        ),
      ),
    });
    roots = await overlappingRootRuns(userId, burst);
  }
  if (diagnostic.runWaits) {
    // Another review of this account may have cleared it while this one
    // waited. Its cooldown covers this burst as it would have at the start,
    // so the same messages are not read and classified again.
    try {
      const [cleared] = await readReviewCooldowns(redis, [userId]);
      if (
        cleared &&
        cleared.digest !== digest &&
        window.complete &&
        // Only a closed window's peak is final.
        latestSettled >= windowStart + REVIEW_WINDOW_MINUTES - 1 &&
        cooldownSuppresses(
          cleared,
          Math.max(window.peak.connections, observation.connections),
          threshold,
        )
      )
        return { status: "skipped", reason: "cooldown_active" };
    } catch {
      // An unreadable cooldown means a full review.
    }
  }
  if (roots.status === "unverified") {
    diagnostic.detail = roots.detail;
    return manual("account_runs_unverified", soleLink);
  }
  const overlapping = new Map(roots.runs.map((run) => [run.runId, run]));
  diagnostic.plausibleRuns = overlapping.size;
  // A link names its run's chat, and one recorded during the burst shows its
  // run executing then: Trigger's history must agree with both.
  if (
    parentLinks.some((link) => {
      const root = overlapping.get(link.runId);
      return root
        ? root.chatId !== link.chatId
        : link.acquiredAt >= burst.burstStart - CLOCK_SKEW_MS;
    })
  ) {
    diagnostic.detail = "linked_run_unlisted";
    return manual("account_runs_unverified", soleLink);
  }
  // A linked run the overlap query left out is set aside only when its own
  // row shows it ran entirely outside the burst; a missing row proves nothing.
  const unlisted = parentLinks.filter((link) => !overlapping.has(link.runId));
  if (!(await linkedRunsDisjoint(unlisted, userId, burst))) {
    diagnostic.detail = "linked_run_unlisted";
    return manual("account_runs_unverified", soleLink);
  }
  // Linked runs that did not execute during the burst cannot explain it.
  const linkedRuns = parentLinks.filter((link) => overlapping.has(link.runId));
  shadow.candidates = linkedRuns;
  if (!linkedRuns.length) return manual("no_matching_run");
  if (linkedRuns.length === 1) shadow.selected = linkedRuns[0];
  // Retained for an audited advisory reassessment only when it is the one
  // linked candidate.
  const retained =
    linkedRuns.length === 1
      ? { run: { chatId: linkedRuns[0].chatId, runId: linkedRuns[0].runId } }
      : undefined;
  if (overlapping.size > MAX_REVIEW_RUNS) {
    diagnostic.detail = "concurrent_run_limit";
    return manual("multiple_runs", retained);
  }

  // Every root run that executed during the burst is read, linked runs first:
  // an unlinked run's acquisition may have expired, so it is never assumed
  // idle. Each run is classified on its own; one run's messages never
  // authorize or explain another run's commands.
  const linkedIds = new Set(linkedRuns.map((link) => link.runId));
  const reviewed = [
    ...linkedRuns.map((link) => overlapping.get(link.runId)!),
    ...roots.runs.filter((run) => !linkedIds.has(run.runId)),
  ];
  diagnostic.reviewedRuns = 0;
  const reads: Array<{
    run: OverlappingRootRun;
    linked: boolean;
    evidence: ReviewEvidence;
  }> = [];
  for (const run of reviewed) {
    // Fills only timing the run's stored rows leave unrecorded.
    const triggerRun = roots.timing.get(run.runId);
    const match = await client.query(api.egressAbuseReview.matchRun, {
      serviceKey,
      userId,
      ...run,
      runKind: "parent",
      triggerRun,
      ...burst,
    });
    if (match.status === "unavailable") {
      diagnostic.detail = "linked_chat_unavailable";
      diagnostic.unavailableLinks = 1;
      diagnostic.unavailableChat = match.chat;
      // The run's own chat cannot be read; recent activity is context only.
      return accountActivityCase(() => "evidence_unavailable");
    }
    // Stored timing can place a run Trigger listed within a rounded second
    // just outside the burst; it ran none of its commands during it.
    if (match.status === "disjoint") continue;
    // An unknown match comes from one bounded scan; the paged read below can
    // still place the run from its whole history.
    const read = await client.action(
      api.egressAbuseReview.readRunHistoryEvidence,
      { serviceKey, userId, ...run, triggerRun, ...burst },
    );
    if (read.status === "unavailable") {
      if (read.reason === "subagent_overlap") {
        diagnostic.detail = "subagent_overlap";
        return manual("subagent_unresolved", retained);
      }
      diagnostic.detail =
        read.reason !== "run_mismatch"
          ? "evidence_incomplete"
          : match.status === "unknown"
            ? "run_overlap_unknown"
            : "evidence_run_mismatch";
      return pending("observation_incomplete", retained);
    }
    if (read.historyLimit) diagnostic.historyLimit ??= read.historyLimit;
    if (read.incompleteKinds)
      diagnostic.incompleteKinds ??= read.incompleteKinds;
    reads.push({ run, linked: linkedIds.has(run.runId), evidence: read });
    diagnostic.reviewedRuns = reads.length;
  }
  if (!reads.some(({ linked }) => linked)) return manual("no_matching_run");
  if (
    !finalAttempt &&
    reads.some(({ evidence }) => evidence.coverage.runActive)
  )
    throw new EgressReviewPendingError();

  const detailsOf = (
    run: OverlappingRootRun,
    evidence: ReviewEvidence,
    prepared?: PreparedReview,
  ) => ({
    run: { ...run, runStart: evidence.runStart, runEnd: evidence.runEnd },
    coverage: evidence.coverage,
    ...(prepared
      ? {
          promptIncomplete:
            prepared.itemsTruncated ||
            prepared.itemsOmitted ||
            !evidence.userMessages.length,
        }
      : {}),
  });
  // A run with no terminal activity in its complete history opened no
  // connection from the workspace.
  const terminalActivity = reads.filter(
    ({ evidence: { commands, coverage } }) =>
      commands.length > 0 ||
      coverage.commandsOmitted > 0 ||
      coverage.incompleteToolCalls > 0 ||
      coverage.historyTruncated ||
      coverage.runActive,
  );
  if (!terminalActivity.some(({ linked }) => linked)) {
    const [first] = reads;
    return manual("no_command_evidence", detailsOf(first.run, first.evidence));
  }

  const concurrentRuns =
    terminalActivity.length > 1 ? terminalActivity.length : undefined;
  const model = {
    key: USER_RESEARCH_MODEL_KEY,
    promptVersion: concurrentRuns
      ? EGRESS_CONCURRENT_REVIEW_PROMPT_VERSION
      : EGRESS_REVIEW_PROMPT_VERSION,
  };
  const prepared = terminalActivity.map((read) => {
    const review = prepareReview(
      read.evidence,
      { start: burst.burstStart, end: burst.burstEnd },
      "exact_run",
      { concurrentRuns },
    );
    return {
      ...read,
      prepared: review,
      base: detailsOf(read.run, read.evidence, review),
    };
  });
  // A run observed incompletely is still classified, but only to flag a
  // concern; it never clears the burst or supports a request.
  const gaps = prepared.map(({ evidence, prepared: review }) =>
    observationGaps(evidence, review),
  );
  const gapped = gaps.findIndex((runGaps) => runGaps.length > 0);
  if (gapped !== -1) {
    diagnostic.detail = "evidence_gaps";
    diagnostic.gaps = [...gaps[gapped]];
  }
  for (const { prepared: review, base } of prepared)
    if (!passesPrivacyGuard(review.prompt))
      return persist(
        { outcome: "manual_review", reason: "privacy_guard" },
        base,
        undefined,
        gapped !== -1,
      );

  const classified = await Promise.all(
    prepared.map(async (read) => ({
      ...read,
      ...(await classifyEvidenceWithModel(read.prepared.prompt).then(
        ({ result, modelKey }) => ({ classification: result, modelKey }),
      )),
    })),
  );
  // A classifier failure leaves its own run in manual review; it never
  // hides another run's corroborated concern.
  const decided = classified.map(({ classification, ...read }) =>
    typeof classification === "string"
      ? {
          ...read,
          classification: null,
          decision: {
            outcome: "manual_review" as const,
            reason: classification,
            commands: [],
            messages: [],
          },
        }
      : {
          ...read,
          classification,
          decision: decideReview(classification, read.evidence, read.prepared),
        },
  );

  // Concerning activity in any run is surfaced, a linked run's first. Only
  // when every run is corroborated legitimate is the burst cleared.
  const concerningRuns = decided.filter(
    ({ decision }) => decision.outcome === "authorization_request",
  );
  // A linked run whose only gap is tool calls that could not be read may
  // still be blocked on its confirmed commands and the complete messages'
  // stated intent. It is never cleared: without a block it stays a flag.
  const partialBan: (typeof decided)[number] | undefined =
    gapped === -1
      ? undefined
      : decided.flatMap((read, index) => {
          if (
            !read.linked ||
            !read.classification ||
            !gaps[index].every((gap) => gap === "incomplete_tool_calls")
          )
            return [];
          const decision = decideReview(
            read.classification,
            read.evidence,
            read.prepared,
            { toolCallGapsAllowed: true },
          );
          return decision.outcome === "authorization_request"
            ? [{ ...read, classification: read.classification, decision }]
            : [];
        })[0];
  const flagPartial = async () => {
    // With any run observed incompletely, a cited concern in any run is an
    // operator flag, never a request; nothing is cleared.
    const flagged = decided.filter(
      ({ classification, prepared: review }) =>
        classification && citesPartialConcern(classification, review),
    );
    const flag = flagged.find(({ linked }) => linked) ?? flagged[0];
    if (!flag) return manual("observation_incomplete", decided[gapped].base);
    const { commands, messages } = flag.decision;
    const decision = {
      outcome: "manual_review",
      reason: "concerning_uncorroborated",
    } as const;
    return persist(
      decision,
      {
        ...flag.base,
        model: { ...model, key: flag.modelKey },
        classification: {
          verdict: flag.classification!.verdict,
          activity: flag.classification!.activity,
          authorization: flag.classification!.authorization,
        },
        locators: {
          commands: commands
            .slice(0, MAX_CITATIONS)
            .map((i) => flag.prepared.commandLocators[i]),
          messages: messages
            .slice(0, MAX_CITATIONS)
            .map((i) => flag.prepared.messageLocators[i]),
        },
      },
      { decision: "keep_active", reason: keepActiveReason(decision) },
      true,
    );
  };
  if (gapped !== -1 && !partialBan) return flagPartial();
  // Every run was observed completely, or `partialBan` holds a block candidate. A ban needs a stated intent to harm
  // (below); anything short of that clears the burst, unless a classifier
  // failed or a run not linked to the workspace showed a corroborated concern.
  const clear = async (
    reason: "legitimate_corroborated" | "no_harmful_intent",
    from: (typeof decided)[number],
  ): Promise<EgressAbuseReviewResult> => {
    const decision = { outcome: "no_case", reason } as const;
    const saveClearance = () =>
      client.mutation(api.egressAbuseReview.recordReceipt, {
        serviceKey,
        digest,
        ...buildReceipt(decision, from.base, {
          decision: "keep_active",
          reason,
        }),
        ...(from.classification
          ? {
              classification: {
                verdict: from.classification.verdict,
                activity: from.classification.activity,
                authorization: from.classification.authorization,
              },
            }
          : {}),
        caseOutcome: "none",
      });
    let confirmedLegitimate = false;
    try {
      // The digest makes a retry after a lost reply idempotent. Reuse the
      // classification already in memory rather than running the task again.
      const saved = await saveClearance().catch(saveClearance);
      // An operator case already holds this window; it stays as it is.
      if (saved.outcome === "existing" && !saved.confirmedLegitimate)
        return { status: "preserved", case: "existing" };
      confirmedLegitimate = saved.confirmedLegitimate === true;
    } catch {
      logger.warn("Egress abuse review receipt could not be confirmed", {
        decision: "keep_active",
      });
    }
    if (confirmedLegitimate) {
      try {
        diagnostic.cooldownGrant = await grantReviewCooldown(redis, userId, {
          peak: observation.connections,
          digest,
        });
      } catch {
        diagnostic.cooldownGrant = "failed";
      }
    } else {
      diagnostic.cooldownGrant = "receipt_unconfirmed";
    }
    return {
      status: "completed",
      outcome: "no_case",
      reason,
      case: "none",
      enforcement: "keep_active",
      enforcementReason: reason,
    };
  };
  // A run the classifier could not judge cannot be cleared.
  const unjudged = decided.find(
    ({ classification, decision }) =>
      !classification || decision.reason === "classifier_invalid",
  );
  const unlinkedConcern = concerningRuns.some(({ linked }) => !linked);
  // Intent confirmation reads one linked run; another linked concern would
  // go unconfirmed, so only a single one can be cleared.
  const singleLinkedConcern =
    concerningRuns.filter(({ linked }) => linked).length === 1;
  const deciding =
    partialBan ??
    concerningRuns.find(({ linked }) => linked) ??
    concerningRuns[0] ??
    unjudged ??
    decided.find(({ decision }) => decision.outcome === "manual_review");
  if (!deciding) return clear("legitimate_corroborated", decided[0]);
  if (deciding.decision.outcome === "manual_review" && !unjudged)
    return clear("no_harmful_intent", deciding);
  const {
    decision,
    classification,
    prepared: review,
    evidence,
    base,
    run,
  } = deciding;
  if (deciding.linked)
    shadow.selected = linkedRuns.find((link) => link.runId === run.runId);
  const { commands, messages, ...outcome } = decision;
  if (outcome.outcome === "no_case") throw new Error("Unreachable no-case");
  // A decision checks every valid citation; a case stores the first few.
  const locate = (cited: { commands: number[]; messages: number[] }) => ({
    commands: cited.commands
      .slice(0, MAX_CITATIONS)
      .map((index) => review.commandLocators[index]),
    messages: cited.messages
      .slice(0, MAX_CITATIONS)
      .map((index) => review.messageLocators[index]),
  });
  // The model that classified the deciding run, which may be the fallback.
  const decidingModel = { ...model, key: deciding.modelKey };
  if (!classification)
    return persist(outcome, { ...base, model: decidingModel });
  const details: CaseDetails = {
    ...base,
    model: decidingModel,
    classification: {
      verdict: classification.verdict,
      activity: classification.activity,
      authorization: classification.authorization,
    },
    locators: locate({ commands, messages }),
  };
  if (outcome.outcome !== "authorization_request")
    return persist(outcome, details);
  // A run not linked to the burst's workspace supports neither a request
  // about that workspace nor enforcement: its cited concern stays an
  // operator case among the account's concurrent runs.
  if (!deciding.linked)
    return persist(
      { outcome: "manual_review", reason: "multiple_runs" },
      details,
    );

  // The high-risk subset: a separate, narrow confirmation of explicit
  // harmful intent over the same scrubbed evidence and indices.
  const confirmationPrompt = buildIntentConfirmationPrompt(review);
  let check: EnforcementCheck = { block: false, reason: "inconclusive" };
  if (passesPrivacyGuard(confirmationPrompt)) {
    const confirmation = await classifyEvidence(
      confirmationPrompt,
      egressIntentConfirmationSchema,
    );
    if (typeof confirmation !== "string")
      check = decideEnforcement(confirmation, review, {
        ...decision,
        activity: classification.activity,
        runStart: evidence.runStart,
      });
  }
  if (!check.block) {
    if (partialBan) return flagPartial();
    // No stated intent to harm: clear it, unless the confirmation could not
    // decide or another run still needs an operator.
    if (
      check.reason === "intent_not_established" &&
      !unjudged &&
      !unlinkedConcern &&
      singleLinkedConcern
    )
      return clear("no_harmful_intent", deciding);
    return persist(outcome, details, {
      decision: "keep_active",
      reason: check.reason,
    });
  }

  const blockRecord = (
    status: CaseEnforcementRecord["decision"],
    reason: EnforcementReason,
    refusal?: BlockRefusal,
  ): CaseEnforcementRecord => ({
    decision: status,
    reason,
    ...(refusal ? { refusal } : {}),
    intentKind: check.intentKind,
    policyVersion: ENFORCEMENT_POLICY_VERSION,
    promptVersion: EGRESS_INTENT_PROMPT_VERSION,
    locators: locate(check),
  });
  const pendingBlock = (reason: EnforcementReason, refusal?: BlockRefusal) =>
    persist(
      outcome,
      {
        ...details,
        enforcement: blockRecord("enforcement_pending", reason, refusal),
      },
      { decision: "enforcement_pending", reason, refusal },
    );
  if (egressAbuseEnforcementGate() !== "on")
    return pendingBlock("enforcement_disabled");
  const enforcementKey =
    process.env.CONVEX_EGRESS_ABUSE_ENFORCEMENT_SERVICE_KEY?.trim();
  if (
    !enforcementKey ||
    enforcementKey === serviceKey ||
    enforcementKey === process.env.CONVEX_SERVICE_ROLE_KEY?.trim()
  )
    return pendingBlock("enforcement_unavailable");
  const located = locate(check);
  let applied;
  try {
    const inputs = {
      reference,
      digest,
      ciphertext: encryptRecord(outcome, {
        ...details,
        enforcement: blockRecord("block_applied", "harmful_intent_confirmed"),
      }),
      userId: userId!,
      chatId: run.chatId,
      runId: run.runId,
      ...burst,
      policyVersion: ENFORCEMENT_POLICY_VERSION,
      intentKind: check.intentKind,
      messageIds: located.messages.map(({ messageId }) => messageId),
      commands: located.commands,
      evidenceFingerprint: await egressEvidenceFingerprint(evidence),
    };
    const proof = await signServiceArgs(
      {
        deployment: convexUrl,
        name: VERIFIED_EGRESS_BLOCK_SCOPE,
        type: "mutation",
      },
      { ...inputs, serviceKey },
    );
    // Reads the run's whole history, as the review did, before blocking.
    applied = await client.action(
      api.egressAbuseEnforcement.applyBlockWithHistory,
      {
        ...inputs,
        serviceKey: enforcementKey,
        reviewProof: String(proof.serviceKey),
      },
    );
  } catch (error) {
    // A lost response may have committed: a retry returns `existing_block`,
    // and a last-attempt fallback finds the case and preserves it.
    if (!finalAttempt && !(error instanceof ConvexError)) throw error;
    return pendingBlock("enforcement_unavailable");
  }
  if (applied.outcome === "refused") {
    if (applied.refusal === "case_exists")
      return { status: "preserved", case: "existing" };
    if (applied.refusal === "enforcement_disabled")
      return pendingBlock("enforcement_disabled");
    return pendingBlock("enforcement_refused", applied.refusal);
  }
  return {
    status: "completed",
    outcome: outcome.outcome,
    reason: outcome.reason,
    case: applied.outcome === "applied" ? "created" : "existing",
    enforcement: "block_applied",
    enforcementReason: "harmful_intent_confirmed",
    ...(applied.outcome === "applied" ? { notice: applied.notice } : {}),
  };
}

export const egressAbuseReviewTask = schemaTask({
  id: "egress-abuse-review",
  schema: egressAbuseReviewPayloadSchema,
  machine: { preset: "small-1x" },
  maxDuration: 5 * 60,
  // Retries wait for an active run's evidence to be persisted; the last
  // attempt records a manual case instead of waiting again.
  retry: {
    maxAttempts: EGRESS_REVIEW_MAX_ATTEMPTS,
    minTimeoutInMs: 5 * 60_000,
    maxTimeoutInMs: 20 * 60_000,
    factor: 2,
  },
  queue: { name: "egress-abuse-review", concurrencyLimit: 2 },
  run: async (payload, { ctx }) => {
    const result = await runEgressAbuseReview(payload, {
      number: ctx.attempt.number,
      max: EGRESS_REVIEW_MAX_ATTEMPTS,
    });
    logger.info(
      "Egress abuse review finished",
      result.status === "completed"
        ? {
            outcome: result.outcome,
            reason: result.reason,
            case: result.case,
            enforcement: result.enforcement,
            enforcementReason: result.enforcementReason,
            ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
          }
        : result.status === "preserved"
          ? { status: result.status, case: result.case }
          : result.status === "skipped"
            ? { status: result.status, reason: result.reason }
            : { status: result.status },
    );
    return result;
  },
});

import {
  agentRunTemplate,
  reportRun,
  reportTiming,
} from "./findingReportValidators";
import { userInputQuestionsValidator } from "./lib/userInputQuestions";
import { queuedMessageSettingsValidator } from "./lib/queuedMessageSettings";
import {
  localAutoContinueReasonValidator,
  localAutoContinueStateValidator,
} from "./lib/localAutoContinueValidators";
import { nextActionsStateValidator } from "./lib/nextActionsState";
import { usageModelSelectionValidator } from "./lib/usageModelSelection";
import {
  settlementIdentityFields,
  walletActionResult,
  walletDebitResult,
} from "./lib/settlementReceiptValidators";
import { goalFields } from "./lib/goalValidators";
import { networkPolicy } from "./cloudNetworkValidators";
import { scopePolicy, scopeRule } from "./engagementScopeValidators";
import {
  findingRevisionValidator,
  findingFeedbackValidator,
} from "./findingValidators";
import {
  findingCheckOriginValidator,
  findingCheckResultFields,
  findingCheckStatusValidator,
} from "./findingIndependentCheckValidators";
import { analyticsFields } from "./lib/influencerAnalytics";
import { defineSchema, defineTable } from "convex/server";
import {
  partnerFields,
  attributionFields,
  invoiceFields,
  payoutFields,
} from "./influencerValidators";
import { v } from "convex/values";
import {
  browserLoginSaveRequestValidator,
  browserLoginSaveResultValidator,
} from "./lib/savedLoginFields";
import {
  newPayerEnforcementCategoryValidator,
  newPayerEnforcementHoldValidator,
  newPayerEnforcementRequestLabelValidator,
  newPayerRequestDetailValidator,
  newPayerEnforcementTargetValidator,
  newPayerModelCostStatusValidator,
  newPayerAbuseCategoryValidator,
  newPayerReviewCoverageValidator,
  newPayerReviewRequestValidator,
  newPayerReviewStatusValidator,
  newPayerReviewVerdictValidator,
  newPayerStatedAuthorizationValidator,
  newPayerReviewExplanationValidator,
  newPayerShadowComparisonValidator,
} from "./lib/newPayerEnforcementValidators";
import {
  paymentRiskShadowOutcomeValidator,
  paymentRiskShadowSourceValidator,
} from "./lib/paymentRiskShadowValidators";
import {
  abuseCaseFields,
  abuseEventFields,
  abuseResponseFields,
  legacyEgressReviewReceiptFields,
} from "./lib/abuseValidators";
import { taskOutcomeFields } from "./taskOutcomeValidators";
import { retainedTailValidator } from "./lib/retainedTail";
import {
  httpRetestEnvironmentValidator,
  httpRetestOutcomeValidator,
  httpRetestReasonValidator,
  httpRetestRecipeValidator,
  httpRetestStepValidator,
} from "./findingRetestValidators";
import {
  agentRetestEnvironmentValidator,
  agentRetestEvidenceVerificationValidator,
  agentRetestOutcomeValidator,
} from "./findingAgentRetestValidators";
import {
  huntEnvironmentValidator,
  huntStoredCandidateValidator,
} from "./findingHuntValidators";
import { bountyStoredSecretValidator } from "./findingBountyReportValidators";
import {
  researchCohortReportValidator,
  researchCoverageValidator,
  researchRunStatusValidator,
  researchUserProfileValidator,
} from "./userResearchValidators";

const usageDeductionFailureReasonValidator = v.union(
  v.literal("extra_usage_unavailable"),
  v.literal("insufficient_funds"),
  v.literal("monthly_cap_exceeded"),
  v.literal("member_cap_exceeded"),
  v.literal("member_disabled"),
  v.literal("pool_disabled"),
  v.literal("auto_reload_failed"),
  v.literal("deduction_failed"),
);

const activeAgentApprovalRequestValidator = v.object({
  approvalId: v.string(),
  toolCallId: v.string(),
  sourceRunId: v.optional(v.string()),
  sourceAgentId: v.optional(v.string()),
  sourceAgentName: v.optional(v.string()),
  operation: v.optional(
    v.union(
      v.literal("terminal_execute"),
      v.literal("terminal_interact"),
      v.literal("file_write"),
      v.literal("file_append"),
      v.literal("file_read"),
      v.literal("file_edit"),
    ),
  ),
  target: v.optional(v.string()),
  justification: v.optional(v.string()),
  prefixRule: v.optional(v.array(v.string())),
  title: v.optional(v.string()),
  detail: v.optional(v.string()),
  kind: v.optional(v.union(v.literal("terminal"), v.literal("file"))),
  createdAt: v.optional(v.number()),
  autoReview: v.optional(
    v.object({
      verdict: v.union(
        v.literal("approve"),
        v.literal("ask_user"),
        v.literal("deny"),
      ),
      riskCategory: v.union(
        v.literal("routine"),
        v.literal("destructive"),
        v.literal("credential_access"),
        v.literal("data_egress"),
        v.literal("security_weakening"),
        v.literal("scope_expansion"),
        v.literal("prompt_injection"),
        v.literal("unknown"),
      ),
      rationale: v.string(),
      rolloutPhase: v.union(v.literal("shadow"), v.literal("enforce")),
      failureClass: v.optional(
        v.union(
          v.literal("timeout"),
          v.literal("provider_error"),
          v.literal("parse_error"),
          v.literal("missing_context"),
          v.literal("context_truncated"),
        ),
      ),
    }),
  ),
  runPermissionMode: v.optional(
    v.union(
      v.literal("ask_approval"),
      v.literal("auto_review"),
      v.literal("full_access"),
    ),
  ),
  isHostSafetyCheck: v.optional(v.boolean()),
});

const agentApprovalTargetGrantValidator = v.union(
  v.object({
    kind: v.literal("terminal_command"),
    targetPrefix: v.string(),
    executable: v.string(),
    argv: v.array(v.string()),
  }),
  v.object({
    kind: v.literal("file_change"),
    targetPrefix: v.string(),
    path: v.string(),
    pathFlavor: v.union(v.literal("posix"), v.literal("windows")),
  }),
);

const findingSeverityValidator = v.union(
  v.literal("critical"),
  v.literal("high"),
  v.literal("medium"),
  v.literal("low"),
  v.literal("info"),
);

const findingCategoryValidator = v.union(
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

const findingStatusValidator = v.union(
  v.literal("active"),
  v.literal("closed"),
);

const findingClosureReasonValidator = v.union(
  v.literal("already_fixed"),
  v.literal("wont_fix"),
  v.literal("false_positive"),
  v.literal("out_of_scope"),
);

const cvss31BreakdownValidator = v.object({
  attack_vector: v.union(
    v.literal("N"),
    v.literal("A"),
    v.literal("L"),
    v.literal("P"),
  ),
  attack_complexity: v.union(v.literal("L"), v.literal("H")),
  privileges_required: v.union(v.literal("N"), v.literal("L"), v.literal("H")),
  user_interaction: v.union(v.literal("N"), v.literal("R")),
  scope: v.union(v.literal("U"), v.literal("C")),
  confidentiality: v.union(v.literal("N"), v.literal("L"), v.literal("H")),
  integrity: v.union(v.literal("N"), v.literal("L"), v.literal("H")),
  availability: v.union(v.literal("N"), v.literal("L"), v.literal("H")),
});

const subagentStatusValidator = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("finalizing"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("canceled"),
  v.literal("timed_out"),
);

const subagentVerdictValidator = v.union(
  v.literal("confirmed"),
  v.literal("rejected"),
  v.literal("inconclusive"),
);

const validationConfidenceValidator = v.union(
  v.literal("low"),
  v.literal("medium"),
  v.literal("high"),
);

const agentAutoReviewAuthorizationContextValidator = v.object({
  text: v.string(),
  complete: v.boolean(),
  omittedUserMessageCount: v.optional(v.number()),
  truncatedUserMessageCount: v.optional(v.number()),
});

const agentAutoReviewConversationContextValidator = v.object({
  text: v.string(),
  complete: v.boolean(),
  omittedEntryCount: v.optional(v.number()),
  truncatedEntryCount: v.optional(v.number()),
});

export default defineSchema({
  abuse_notifications: defineTable({
    // Optional caseId keeps historical case-owned deliveries readable. New
    // intake writes only a temporary encrypted queue entry and receipt metadata.
    caseId: v.optional(v.id("abuse_cases")),
    reference: v.optional(v.string()),
    digest: v.optional(v.string()),
    ciphertext: v.optional(v.string()),
    receivedAt: v.optional(v.number()),
    payloadExpiresAt: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
    status: v.union(
      v.literal("pending"),
      v.literal("paused"),
      v.literal("sending"),
      v.literal("sent"),
      v.literal("failed"),
      v.literal("uncertain"),
      v.literal("expired"),
    ),
    attempts: v.number(),
    updatedAt: v.number(),
  })
    .index("by_caseId", ["caseId"])
    .index("by_reference", ["reference"])
    .index("by_payloadExpiresAt", ["payloadExpiresAt"])
    .index("by_expiresAt", ["expiresAt"])
    .index("by_status", ["status"])
    .index("by_status_and_updatedAt", ["status", "updatedAt"]),
  // Evidence is encrypted before transport; ordinary users have no read path.
  abuse_cases: defineTable(abuseCaseFields)
    .index("by_active_containment_user", ["activeContainmentUserId"])
    .index("by_reference", ["reference"])
    .index("by_status", ["status"]),
  abuse_events: defineTable(abuseEventFields)
    .index("by_caseId", ["caseId"])
    .index("by_caseId_and_kind", ["caseId", "kind"]),
  // At most one reviewed late-report response per case; no evidence text.
  abuse_responses: defineTable(abuseResponseFields).index("by_caseId", [
    "caseId",
  ]),
  // Sanitized enums from the retired automated egress review. Read-only:
  // nothing writes or purges these rows.
  egress_review_receipts: defineTable(legacyEgressReviewReceiptFields)
    .index("by_digest", ["digest"])
    .index("by_createdAt", ["createdAt"])
    .index("by_decision_and_createdAt", ["decision", "createdAt"])
    .index("by_expiresAt", ["expiresAt"]),
  abuse_rate_limits: defineTable({
    bucket: v.string(),
    count: v.number(),
    expiresAt: v.number(),
  })
    .index("by_bucket", ["bucket"])
    .index("by_expiresAt", ["expiresAt"]),
  cloud_network_settings: defineTable({
    user_id: v.string(),
    policy: networkPolicy,
    revision: v.number(),
    status: v.union(
      v.literal("ready"),
      v.literal("applying"),
      v.literal("failed"),
    ),
    token: v.optional(v.string()),
    leaseUntil: v.optional(v.number()),
  }).index("by_user_id", ["user_id"]),
  influencer_analytics_optouts: defineTable({ visitor_id: v.string() }).index(
    "by_visitor",
    ["visitor_id"],
  ),
  influencer_analytics: defineTable(analyticsFields)
    .index("by_key", ["key"])
    .index("by_delivered", ["delivered"]),
  influencer_partners: defineTable(partnerFields).index("by_code", ["code"]),
  influencer_attributions: defineTable(attributionFields)
    .index("by_identity", ["identity"])
    .index("by_customer_id", ["customer_id"])
    .index("by_partner_id", ["partner_id"]),
  influencer_invoices: defineTable(invoiceFields)
    .index("by_invoice_id", ["invoice_id"])
    .index("by_partner_id", ["partner_id"]),
  influencer_payouts: defineTable(payoutFields)
    .index("by_key", ["key"])
    .index("by_reference", ["reference"])
    .index("by_partner_id_and_status", ["partner_id", "status"]),
  pendingFileDeletions: defineTable({
    s3_region: v.optional(v.string()),
    s3_bucket: v.optional(v.string()),
    user_id: v.string(),
    chat_id: v.optional(v.string()),
    file_id: v.id("files"),
    s3_key: v.string(),
    scheduled_function_id: v.optional(v.id("_scheduled_functions")),
    // Set while an evidence hold keeps the object, to when the hold may end.
    // Nothing is scheduled until evidenceHolds.releaseHeldFileDeletions
    // confirms the account is no longer held.
    held_until: v.optional(v.number()),
  })
    .index("by_user", ["user_id"])
    .index("by_user_chat", ["user_id", "chat_id"])
    .index("by_file", ["file_id"])
    .index("by_held_until", ["held_until"])
    .index("by_user_and_held_until", ["user_id", "held_until"]),

  projects: defineTable({
    user_id: v.string(),
    name: v.string(),
    folder_path: v.optional(v.string()),
    pinned_at: v.optional(v.number()),
    deletion_started_at: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_and_created", ["user_id", "created_at"])
    .index("by_user_and_updated", ["user_id", "updated_at"])
    .index("by_user_and_pinned", ["user_id", "pinned_at"]),

  agent_goals: defineTable(goalFields)
    .index("by_chatId", ["chatId"])
    .index("by_userId_and_state", ["userId", "state"]),

  // Deprecated scope data remains schema-compatible until all historical
  // rows have been removed through normal chat/account deletion.
  engagement_scopes: defineTable({
    chat_id: v.string(),
    user_id: v.string(),
    active: v.boolean(),
    revision: v.number(),
    rules: v.array(scopeRule),
    restrictions: v.array(v.string()),
    status: v.union(
      v.literal("ready"),
      v.literal("processing"),
      v.literal("unavailable"),
      v.literal("ambiguous"),
    ),
    clarification: v.string(),
    clarificationRequested: v.boolean(),
    source_id: v.string(),
  }).index("by_chat_id", ["chat_id"]),
  engagement_scope_events: defineTable({
    chat_id: v.string(),
    source_id: v.string(),
    source_text: v.string(),
    source_kind: v.union(v.literal("user_message"), v.literal("user_edit")),
    status: v.union(v.literal("pending"), v.literal("applied")),
    revision: v.number(),
    policy: v.optional(scopePolicy),
  }).index("by_chat_source", ["chat_id", "source_id"]),

  chat_history_access: defineTable({
    chat_id: v.string(),
    user_id: v.string(),
  }).index("by_chat_id", ["chat_id"]),

  chats: defineTable({
    next_actions: v.optional(nextActionsStateValidator),
    // Legacy field retained for existing chat documents only.
    engagement_scope_expected: v.optional(v.boolean()),
    id: v.string(),
    title: v.string(),
    // Set only by the owner's rename; generated titles must not replace it.
    title_manually_edited: v.optional(v.boolean()),
    user_id: v.string(),
    finish_reason: v.optional(v.string()),
    last_run_finished_at: v.optional(v.number()),
    active_stream_id: v.optional(v.string()),
    active_trigger_run_id: v.optional(v.string()),
    // Private. Completed top-level Agent compactions since tracking began;
    // absent means never tracked, not zero. `runId`/`runCount` hold the
    // latest run's absolute snapshot so repeated reports apply only a delta.
    agent_compaction_tally: v.optional(
      v.object({
        total: v.number(),
        runId: v.string(),
        runCount: v.number(),
      }),
    ),
    // Legacy checkpoint data remains readable until existing rows are migrated.
    objective_checkpoint: v.optional(v.string()),
    active_agent_approval_session_id: v.optional(v.string()),
    active_agent_approval_pending: v.optional(v.boolean()),
    active_agent_approval_request: v.optional(
      activeAgentApprovalRequestValidator,
    ),
    active_agent_user_wait: v.optional(
      v.object({
        questions: v.optional(userInputQuestionsValidator),
        runId: v.string(),
        toolCallId: v.string(),
        tokenId: v.string(),
        status: v.union(v.literal("waiting"), v.literal("submitting")),
        replyId: v.optional(v.string()),
        replyHash: v.optional(v.string()),
      }),
    ),
    agent_approval_grants: v.optional(
      v.array(agentApprovalTargetGrantValidator),
    ),
    // Up to 2 saved logins the worker loads for this chat's runs.
    saved_login_ids: v.optional(v.array(v.id("saved_logins"))),
    canceled_at: v.optional(v.number()),
    deletion_started_at: v.optional(v.number()),
    default_model_slug: v.optional(
      v.union(v.literal("ask"), v.literal("agent"), v.literal("agent-long")),
    ),
    todos: v.optional(
      v.array(
        v.object({
          id: v.string(),
          content: v.string(),
          status: v.union(
            v.literal("pending"),
            v.literal("in_progress"),
            v.literal("completed"),
            v.literal("cancelled"),
          ),
          sourceMessageId: v.optional(v.string()),
        }),
      ),
    ),
    branched_from_chat_id: v.optional(v.string()),
    // Snapshot the source title when another user's shared chat is forked.
    // This avoids reading later source-title changes after sharing is revoked.
    branched_from_title: v.optional(v.string()),
    latest_summary_id: v.optional(v.id("chat_summaries")),
    update_time: v.number(),
    // Sharing fields
    share_id: v.optional(v.string()),
    share_date: v.optional(v.number()),
    pinned_at: v.optional(v.number()),
    // Persisted user preference (`e2b` means managed cloud), not the runtime
    // telemetry `sandbox_type`. Cloud provider selection happens per run.
    sandbox_type: v.optional(v.string()),
    selected_model: v.optional(v.string()),
    project_id: v.optional(v.id("projects")),
    // Legacy field retained on historical rows. The local-provider feature
    // was removed and nothing reads or writes this anymore — kept in the
    // schema so old rows still pass validation.
    codex_thread_id: v.optional(v.string()),
  })
    .index("by_chat_id", ["id"])
    .index("by_user_and_updated", ["user_id", "update_time"])
    .index("by_user_project_and_updated", [
      "user_id",
      "project_id",
      "update_time",
    ])
    .index("by_user_and_active_trigger_run", [
      "user_id",
      "active_trigger_run_id",
    ])
    .index("by_user_and_pinned", ["user_id", "pinned_at"])
    .index("by_user_and_share_date", ["user_id", "share_date"])
    .index("by_share_id", ["share_id"])
    .searchIndex("search_title", {
      searchField: "title",
      filterFields: ["user_id"],
    }),

  // What each running task is doing now, for the sidebar's Active list. Kept
  // off the chat row so a new step does not re-run every query that reads it.
  // The row goes away with its run.
  active_run_steps: defineTable({
    chat_id: v.string(),
    user_id: v.string(),
    run_id: v.string(),
    started_at: v.number(),
    step: v.optional(v.string()),
  })
    .index("by_chat_id", ["chat_id"])
    .index("by_user_id", ["user_id"]),

  // One private cloud Chromium owner per Agent tool factory. Browser paths and
  // sandbox identifiers are returned only to service-authenticated functions.
  browser_handoffs: defineTable({
    session_id: v.string(),
    user_id: v.string(),
    chat_id: v.string(),
    run_id: v.string(),
    agent_id: v.string(),
    sandbox_id: v.string(),
    trigger_region: v.optional(v.string()),
    directory: v.string(),
    state: v.union(
      v.literal("agent"),
      v.literal("waiting"),
      v.literal("claiming"),
      v.literal("human"),
      v.literal("recovery"),
      v.literal("resuming"),
      v.literal("closed"),
    ),
    grant: v.optional(v.string()),
    waiting_for_handoff: v.optional(v.boolean()),
    grant_expires_at: v.optional(v.number()),
    controlled_session_name: v.optional(v.string()),
    input_id: v.optional(v.string()),
    input_expires_at: v.optional(v.number()),
    exit_note_ids: v.optional(v.array(v.string())),
    // Set when the registering worker installed a save handler at run start.
    accepts_login_saves: v.optional(v.boolean()),
    // Set only for sessions hosted in a dedicated ephemeral browser sandbox.
    isolated_browser: v.optional(v.boolean()),
    // Pending seamless transition from an ordinary session into a protected sign-in.
    protected_signin_request: v.optional(
      v.object({
        target_url: v.string(),
        origins: v.array(v.string()),
        requested_at: v.number(),
      }),
    ),
    protected_signin_claimed_at: v.optional(v.number()),
    // A "Save this login" request from the takeover exit, taken by the worker.
    login_save_request: v.optional(browserLoginSaveRequestValidator),
    login_save_claimed_at: v.optional(v.number()),
    login_save_result: v.optional(browserLoginSaveResultValidator),
    exposed_at: v.optional(v.number()),
    // Receipt that the owning parent run stopped for an abandoned handoff.
    abandoned_at: v.optional(v.number()),
    expires_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_session_id", ["session_id"])
    .index("by_chat_and_agent", ["chat_id", "agent_id"])
    .index("by_user_id", ["user_id"]),

  // Encrypted browser state for authorized test accounts. Only the Trigger
  // worker holds SAVED_LOGIN_KEYS: Convex stores and deletes the envelope but
  // never decrypts it and never returns it to a client. Metadata and envelope
  // live in separate tables so the reactive list never reads ciphertext.
  saved_logins: defineTable({
    user_id: v.string(),
    scope: v.union(v.literal("project"), v.literal("personal")),
    project_id: v.optional(v.id("projects")),
    name: v.string(),
    account_role: v.string(),
    // 1 to 5 exact origins, bound in the envelope's AAD. The first one is
    // where the check path resolves.
    origins: v.array(v.string()),
    check_path: v.optional(v.string()),
    identity_marker: v.optional(v.string()),
    status: v.union(
      v.literal("verified"),
      v.literal("logged_out"),
      v.literal("unknown"),
    ),
    // Sizes measured by the worker after filtering; domains only, no values.
    cookie_count: v.number(),
    storage_origin_count: v.number(),
    state_bytes: v.number(),
    dropped_cookie_domains: v.optional(v.array(v.string())),
    last_verified_at: v.optional(v.number()),
    last_used_at: v.optional(v.number()),
    // Durable per-save-request idempotency key so retrying an accepted save
    // after a lost finish mutation never creates a duplicate or fails.
    save_request_id: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    // project_id undefined selects the personal rows; a user_id prefix
    // selects every row of the user.
    .index("by_user_and_project", ["user_id", "project_id"])
    // updated_at is the purge fallback for rows that were never used.
    .index("by_last_used", ["last_used_at", "updated_at"]),

  saved_login_envelopes: defineTable({
    user_id: v.string(),
    saved_login_id: v.id("saved_logins"),
    envelope: v.string(),
  }).index("by_user_and_saved_login", ["user_id", "saved_login_id"]),

  // Leftover rows from the saved model history pilot, stopped October 5, 2026.
  // Nothing reads or adds them. They hold chat content, so edits and deletes
  // must keep clearing them until the rows and this table are removed.
  model_history: defineTable({
    chat_id: v.string(),
    revision: v.number(),
    started_at: v.number(),
    payload: v.optional(v.string()),
  }).index("by_chat_id", ["chat_id"]),

  chat_summaries: defineTable({
    chat_id: v.string(),
    summary_text: v.string(),
    summary_up_to_message_id: v.string(),
    summary_up_to_message_creation_time: v.optional(v.number()),
    reason: v.optional(v.string()),
    prompt_version: v.optional(v.string()),
    model: v.optional(v.string()),
    status: v.optional(v.string()),
    error: v.optional(v.string()),
    input_tokens: v.optional(v.number()),
    output_tokens: v.optional(v.number()),
    cache_read_tokens: v.optional(v.number()),
    cache_write_tokens: v.optional(v.number()),
    cost: v.optional(v.number()),
    estimated_compacted_input_tokens: v.optional(v.number()),
    transcript_path: v.optional(v.string()),
    retained_tail: v.optional(retainedTailValidator),
    previous_summaries: v.optional(
      v.array(
        v.object({
          summary_text: v.string(),
          summary_up_to_message_id: v.string(),
          summary_up_to_message_creation_time: v.optional(v.number()),
          retained_tail: v.optional(retainedTailValidator),
        }),
      ),
    ),
  }).index("by_chat_id", ["chat_id"]),

  messages: defineTable({
    id: v.string(),
    chat_id: v.string(),
    user_id: v.string(),
    role: v.union(
      v.literal("user"),
      v.literal("assistant"),
      v.literal("system"),
    ),
    parts: v.array(v.any()),
    content: v.optional(v.string()),
    file_ids: v.optional(v.array(v.id("files"))),
    feedback_id: v.optional(v.id("feedback")),
    source_message_id: v.optional(v.string()),
    // Legacy Preview data from the superseded conversation-turn rollout.
    // New writes and routing do not read or populate this field.
    conversation_turn: v.optional(v.number()),
    update_time: v.number(),
    model: v.optional(v.string()),
    mode: v.optional(v.union(v.literal("agent"), v.literal("ask"))),
    generation_started_at: v.optional(v.number()),
    goal: v.optional(
      v.object({
        sent: v.optional(v.boolean()),
        achievedElapsedMs: v.optional(v.number()),
      }),
    ),
    generation_time_ms: v.optional(v.number()),
    finish_reason: v.optional(v.string()),
    trigger_run_id: v.optional(v.string()),
    // Legacy provenance from the retired egress review; no longer written.
    terminal_evidence_state: v.optional(
      v.union(
        v.literal("complete"),
        v.literal("incomplete"),
        v.literal("unverified"),
      ),
    ),
    usage: v.optional(v.any()),
    is_hidden: v.optional(v.boolean()),
    // Private takeover context is retained in model history, never client history.
    is_browser_handoff: v.optional(v.boolean()),
    // Set only after an explicit Stop was acknowledged; anchors the transcript
    // divider to the stopped assistant turn, or its request if none was saved.
    user_stopped: v.optional(v.boolean()),
  })
    .index("by_message_id", ["id"])
    .index("by_chat_id", ["chat_id"])
    .index("by_feedback_id", ["feedback_id"])
    .index("by_user_id", ["user_id"])
    .index("by_user_source_message_id", ["user_id", "source_message_id"])
    .searchIndex("search_content", {
      searchField: "content",
      filterFields: ["user_id"],
    }),

  finding_report_schedules: defineTable({
    user_id: v.string(),
    organization_id: v.optional(v.string()),
    name: v.string(),
    timing: reportTiming,
    state: v.union(
      v.literal("active"),
      v.literal("paused"),
      v.literal("archived"),
    ),
    next_at: v.union(v.number(), v.null()),
    revision: v.number(),
    runs: v.array(reportRun),
    // The chat that receives this schedule's reports, and when it last did.
    chat_id: v.optional(v.string()),
    posted_at: v.optional(v.number()),
    // Set on a retest reminder: runs post the prepared retest request into
    // this finding's source chat instead of a Findings report.
    finding_id: v.optional(v.string()),
    // Set on an Agent task: each run sends this prompt to chat_id (created on
    // the first run when absent) and starts an Agent run there.
    prompt: v.optional(v.string()),
    agent_run: v.optional(agentRunTemplate),
  })
    .index("by_user_and_state", ["user_id", "state"])
    .index("by_state_and_next_at", ["state", "next_at"]),

  findings: defineTable({
    project_id: v.optional(v.id("projects")),
    evidence_status: v.optional(
      v.union(
        v.literal("source_review_only"),
        v.literal("runtime_reproduced"),
        v.literal("inconclusive"),
      ),
    ),
    evidence_status_reason: v.optional(v.string()),
    finding_id: v.string(),
    user_id: v.string(),
    chat_id: v.string(),
    message_id: v.string(),
    tool_call_id: v.string(),
    title: v.string(),
    description: v.string(),
    impact: v.string(),
    target: v.string(),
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
    confidence: v.optional(
      v.union(v.literal("low"), v.literal("medium"), v.literal("high")),
    ),
    counterevidence: v.optional(v.string()),
    severity_change_conditions: v.optional(v.string()),
    fix_effort: v.union(
      v.literal("trivial"),
      v.literal("low"),
      v.literal("medium"),
      v.literal("high"),
    ),
    cvss_breakdown: cvss31BreakdownValidator,
    cvss_score: v.number(),
    cvss_vector: v.string(),
    severity: findingSeverityValidator,
    // Numeric copy of severity for the Severity sort. Absent on findings saved
    // before it existed until backfillFindingSeverityRank has run; an absent
    // rank sorts after every ranked finding.
    severity_rank: v.optional(v.number()),
    // Optional only for findings created before lifecycle/category support.
    // Every new finding persists both fields, and reads derive safe defaults.
    category: v.optional(findingCategoryValidator),
    status: v.optional(findingStatusValidator),
    endpoint: v.optional(v.string()),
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
    confidence_rationale: v.optional(v.string()),
    correction_history: v.optional(v.array(findingRevisionValidator)),
    correction_count: v.optional(v.number()),
    usefulness_feedback: v.optional(findingFeedbackValidator),
    last_update: v.optional(
      v.object({
        message_id: v.string(),
        tool_call_id: v.string(),
        reason: v.string(),
      }),
    ),
    dedupe_key: v.string(),
    search_text: v.string(),
    closure_reason: v.optional(findingClosureReasonValidator),
    closure_context: v.optional(v.string()),
    closed_at: v.optional(v.number()),
    first_seen_at: v.optional(v.number()),
    last_seen_at: v.optional(v.number()),
    seen_count: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_finding_id", ["finding_id"])
    .index("by_user_and_created", ["user_id", "created_at"])
    .index("by_user_severity_created", ["user_id", "severity", "created_at"])
    .index("by_user_category_created", ["user_id", "category", "created_at"])
    .index("by_user_category_severity_created", [
      "user_id",
      "category",
      "severity",
      "created_at",
    ])
    .index("by_user_status_created", ["user_id", "status", "created_at"])
    .index("by_user_status_severity_created", [
      "user_id",
      "status",
      "severity",
      "created_at",
    ])
    .index("by_user_status_category_created", [
      "user_id",
      "status",
      "category",
      "created_at",
    ])
    .index("by_user_status_category_severity_created", [
      "user_id",
      "status",
      "category",
      "severity",
      "created_at",
    ])
    .index("by_user_severity_chat_created", [
      "user_id",
      "severity",
      "chat_id",
      "created_at",
    ])
    .index("by_user_chat_created", ["user_id", "chat_id", "created_at"])
    .index("by_user_category_chat_created", [
      "user_id",
      "category",
      "chat_id",
      "created_at",
    ])
    .index("by_user_category_severity_chat_created", [
      "user_id",
      "category",
      "severity",
      "chat_id",
      "created_at",
    ])
    .index("by_user_status_chat_created", [
      "user_id",
      "status",
      "chat_id",
      "created_at",
    ])
    .index("by_user_status_severity_chat_created", [
      "user_id",
      "status",
      "severity",
      "chat_id",
      "created_at",
    ])
    .index("by_user_status_category_chat_created", [
      "user_id",
      "status",
      "category",
      "chat_id",
      "created_at",
    ])
    .index("by_user_status_category_severity_chat_created", [
      "user_id",
      "status",
      "category",
      "severity",
      "chat_id",
      "created_at",
    ])
    .index("by_user_chat_dedupe", ["user_id", "chat_id", "dedupe_key"])
    .index("by_user_project_dedupe", ["user_id", "project_id", "dedupe_key"])
    .index("by_user_project_created", ["user_id", "project_id", "created_at"])
    .index("by_user_project_status_created", [
      "user_id",
      "project_id",
      "status",
      "created_at",
    ])
    .index("by_user_project_category_created", [
      "user_id",
      "project_id",
      "category",
      "created_at",
    ])
    .index("by_user_project_severity_created", [
      "user_id",
      "project_id",
      "severity",
      "created_at",
    ])
    .index("by_user_project_status_category_created", [
      "user_id",
      "project_id",
      "status",
      "category",
      "created_at",
    ])
    .index("by_user_project_status_severity_created", [
      "user_id",
      "project_id",
      "status",
      "severity",
      "created_at",
    ])
    .index("by_user_project_category_severity_created", [
      "user_id",
      "project_id",
      "category",
      "severity",
      "created_at",
    ])
    .index("by_user_project_status_category_severity_created", [
      "user_id",
      "project_id",
      "status",
      "category",
      "severity",
      "created_at",
    ])
    // The Severity sort reads one of these two and filters the other facets,
    // rather than adding a rank index per filter combination.
    .index("by_user_severity_rank_created", [
      "user_id",
      "severity_rank",
      "created_at",
    ])
    .index("by_user_project_severity_rank_created", [
      "user_id",
      "project_id",
      "severity_rank",
      "created_at",
    ])
    .searchIndex("search_findings", {
      searchField: "search_text",
      filterFields: [
        "user_id",
        "project_id",
        "status",
        "category",
        "severity",
        "chat_id",
      ],
    }),

  // Compact source-chat metadata keeps the Findings filter bounded without
  // reading large PoC/evidence payloads from every finding.
  finding_sources: defineTable({
    user_id: v.string(),
    chat_id: v.string(),
    chat_title: v.string(),
    finding_count: v.number(),
    latest_finding_at: v.number(),
  })
    .index("by_user_and_latest", ["user_id", "latest_finding_at"])
    .index("by_user_chat", ["user_id", "chat_id"]),

  // Lightweight scan occurrences for project-deduplicated canonical findings.
  // Keeps history unbounded by the 1 MiB document cap on `findings` without
  // duplicating full PoC/evidence payloads.
  finding_occurrences: defineTable({
    finding_id: v.string(),
    user_id: v.string(),
    project_id: v.optional(v.id("projects")),
    chat_id: v.string(),
    chat_title: v.string(),
    message_id: v.string(),
    tool_call_id: v.string(),
    seen_at: v.number(),
    severity: v.optional(findingSeverityValidator),
    evidence_status: v.optional(
      v.union(
        v.literal("source_review_only"),
        v.literal("runtime_reproduced"),
        v.literal("inconclusive"),
      ),
    ),
  })
    .index("by_finding_seen", ["finding_id", "seen_at"])
    .index("by_finding_chat", ["finding_id", "chat_id"])
    .index("by_user_chat", ["user_id", "chat_id"]),

  // Retained prior dedupe keys for edited project findings so rescans still
  // resolve the canonical finding after title/endpoint/CWE corrections.
  finding_dedupe_aliases: defineTable({
    user_id: v.string(),
    project_id: v.id("projects"),
    dedupe_key: v.string(),
    finding_id: v.string(),
    created_at: v.number(),
  })
    .index("by_user_project_dedupe", ["user_id", "project_id", "dedupe_key"])
    .index("by_finding_id", ["finding_id"]),

  // One Agent retest attempt for a finding. Provenance (message, run, stream)
  // is server-supplied; the result is the Agent's own assessment and is
  // immutable once finished. A record never changes the finding itself.
  finding_agent_retest_runs: defineTable({
    user_id: v.string(),
    chat_id: v.string(),
    // Original chat that produced assistant_message_id when finding ownership
    // later transfers to another scan's chat.
    source_chat_id: v.optional(v.string()),
    finding_id: v.string(),
    assistant_message_id: v.string(),
    // The active run that started this retest: a Trigger run, or the chat's
    // resumable stream for web Agent requests. Used to detect interruption.
    trigger_run_id: v.optional(v.string()),
    stream_id: v.optional(v.string()),
    finding_updated_at: v.number(),
    target: v.string(),
    started_at: v.number(),
    status: v.union(v.literal("running"), v.literal("finished")),
    finished_at: v.optional(v.number()),
    outcome: v.optional(agentRetestOutcomeValidator),
    interrupted: v.optional(v.boolean()),
    summary: v.optional(v.string()),
    reproduction_steps: v.optional(v.array(v.string())),
    expected_result: v.optional(v.string()),
    observed_result: v.optional(v.string()),
    evidence_refs: v.optional(v.array(v.string())),
    evidence_verification: v.optional(agentRetestEvidenceVerificationValidator),
    limitations: v.optional(v.array(v.string())),
    environment: v.optional(agentRetestEnvironmentValidator),
    result_key: v.optional(v.string()),
    // When this finding's retest reminder was last posted before the retest
    // started. Saved at start so attribution survives a deleted schedule.
    reminder_posted_at: v.optional(v.number()),
  })
    .index("by_finding_and_started", ["finding_id", "started_at"])
    .index("by_finding_and_message", ["finding_id", "assistant_message_id"])
    .index("by_user_and_started", ["user_id", "started_at"])
    .index("by_user_and_chat", ["user_id", "chat_id"]),

  // One independent check of a finding by a separate validator run. The latest
  // row by started_at is the finding's current state; no row means not checked.
  // A record never changes the finding itself.
  finding_independent_checks: defineTable({
    user_id: v.string(),
    chat_id: v.string(),
    finding_id: v.string(),
    subagent_id: v.string(),
    origin: findingCheckOriginValidator,
    // The claim and evidence as they were when the check started.
    claim_revision: v.string(),
    status: findingCheckStatusValidator,
    ...findingCheckResultFields,
    started_at: v.number(),
    finished_at: v.optional(v.number()),
  })
    .index("by_finding_and_started", ["finding_id", "started_at"])
    .index("by_subagent_id", ["subagent_id"])
    .index("by_user_and_chat", ["user_id", "chat_id"]),

  // One Agent hunt for surfaces sharing a finding's root cause. Provenance is
  // server-supplied. Candidates are saved one at a time, are immutable, and are
  // never findings; the seed finding is never changed.
  finding_variant_hunts: defineTable({
    user_id: v.string(),
    chat_id: v.string(),
    // Original chat that produced assistant_message_id when finding ownership
    // later transfers to another scan's chat.
    source_chat_id: v.optional(v.string()),
    finding_id: v.string(),
    assistant_message_id: v.string(),
    // The active run that started this hunt: a Trigger run, or the chat's
    // resumable stream for web Agent requests. Used to detect interruption.
    trigger_run_id: v.optional(v.string()),
    stream_id: v.optional(v.string()),
    finding_updated_at: v.number(),
    target: v.string(),
    started_at: v.number(),
    status: v.union(v.literal("running"), v.literal("finished")),
    finished_at: v.optional(v.number()),
    interrupted: v.optional(v.boolean()),
    candidates: v.array(huntStoredCandidateValidator),
    summary: v.optional(v.string()),
    limitations: v.optional(v.array(v.string())),
    environment: v.optional(huntEnvironmentValidator),
    result_key: v.optional(v.string()),
  })
    .index("by_finding_and_started", ["finding_id", "started_at"])
    .index("by_finding_and_message", ["finding_id", "assistant_message_id"])
    .index("by_user_and_started", ["user_id", "started_at"])
    .index("by_user_and_chat", ["user_id", "chat_id"]),

  // Versions of a finding's bug bounty report. Each compose inserts an
  // immutable version; only a secret's Redact or Keep decision changes. The
  // report and Markdown hold placeholders, never a secret value.
  finding_bounty_reports: defineTable({
    user_id: v.string(),
    chat_id: v.string(),
    finding_id: v.string(),
    assistant_message_id: v.string(),
    trigger_run_id: v.optional(v.string()),
    version: v.number(),
    kept_versions: v.optional(v.array(v.number())),
    finding_updated_at: v.number(),
    schema_version: v.literal(1),
    created_at: v.number(),
    report: v.string(),
    markdown: v.string(),
    secrets: v.array(bountyStoredSecretValidator),
  })
    .index("by_finding_and_version", ["finding_id", "version"])
    .index("by_user_and_created", ["user_id", "created_at"])
    .index("by_user_and_chat", ["user_id", "chat_id"]),

  // Legacy executable HTTP retest data from Preview. Hidden and read-only:
  // retained only so existing rows validate and are removed by deletion.
  finding_retest_recipes: defineTable({
    user_id: v.string(),
    chat_id: v.string(),
    finding_id: v.string(),
    version: v.number(),
    recipe: httpRetestRecipeValidator,
    source: v.union(v.literal("user"), v.literal("agent")),
    created_at: v.number(),
  })
    .index("by_finding_and_version", ["finding_id", "version"])
    .index("by_user_and_chat", ["user_id", "chat_id"])
    .index("by_user", ["user_id"]),

  finding_retest_runs: defineTable({
    user_id: v.string(),
    chat_id: v.string(),
    finding_id: v.string(),
    request_id: v.string(),
    recipe_version: v.number(),
    recipe: httpRetestRecipeValidator,
    status: v.union(v.literal("running"), v.literal("finished")),
    started_at: v.number(),
    lease_expires_at: v.number(),
    finished_at: v.optional(v.number()),
    outcome: v.optional(httpRetestOutcomeValidator),
    reason: v.optional(httpRetestReasonValidator),
    steps: v.optional(v.array(httpRetestStepValidator)),
    environment: v.optional(httpRetestEnvironmentValidator),
    evidence_sha256: v.optional(v.string()),
  })
    .index("by_finding_and_started", ["finding_id", "started_at"])
    .index("by_finding_and_status", ["finding_id", "status"])
    .index("by_user_and_request", ["user_id", "request_id"])
    .index("by_user_and_started", ["user_id", "started_at"])
    .index("by_user_and_chat", ["user_id", "chat_id"]),

  files: defineTable({
    s3_key: v.optional(v.string()),
    s3_region: v.optional(v.string()),
    s3_bucket: v.optional(v.string()),
    user_id: v.string(),
    name: v.string(),
    media_type: v.string(),
    size: v.number(),
    file_token_size: v.number(),
    content: v.optional(v.string()),
    auxiliary_vision_description: v.optional(v.string()),
    auxiliary_vision_model: v.optional(v.string()),
    image_validated: v.optional(v.boolean()),
    validated_media_type: v.optional(v.string()),
    is_attached: v.boolean(),
    // Set when newly attached files are tracked in `message_file_refs` from birth,
    // allowing O(1) reference-count cleanup without scanning historical messages.
    ref_tracked: v.optional(v.boolean()),
    // Set to the original root message's `id` when a legacy (untracked) file is
    // detached from or deleted with its original root message after this release
    // while branched copies survive. Distinguishes a known post-release root
    // deletion from a pre-release broken chain where an intermediate branch was
    // deleted before release.
    legacy_deleted_root_message_id: v.optional(v.string()),
    upload_reservation_id: v.optional(v.id("file_upload_reservations")),
  })
    .index("by_user_id", ["user_id"])
    .index("by_is_attached", ["is_attached"])
    .index("by_s3_key", ["s3_key"]),

  // Compact per-(file, message) reference rows (~120 bytes each) so deleting or
  // editing original or branched messages can check surviving file references in
  // O(1) without reading full message payloads.
  message_file_refs: defineTable({
    user_id: v.string(),
    file_id: v.id("files"),
    message_id: v.string(),
    chat_id: v.string(),
  })
    .index("by_file_id", ["file_id"])
    .index("by_message_id", ["message_id"])
    .index("by_user_id", ["user_id"]),

  // Count only outstanding reservations without indexing historical files
  // or loading their contents. Released on confirmation or file deletion.
  file_upload_reservations: defineTable({
    user_id: v.string(),
  }).index("by_user_id", ["user_id"]),

  task_outcome_surveys: defineTable(taskOutcomeFields)
    .index("by_survey_kind_and_selected_at", ["survey_kind", "selected_at"])
    .index("by_user_id", ["user_id"])
    .index("by_user_id_and_last_interaction_at", [
      "user_id",
      "last_interaction_at",
    ])
    .index("by_user_id_and_experiment_key_and_feedback_phase", [
      "user_id",
      "experiment_key",
      "feedback_phase",
    ])
    .index("by_user_id_and_survey_kind", ["user_id", "survey_kind"])
    .index("by_request_id", ["request_id"]),

  feedback: defineTable({
    feedback_type: v.union(v.literal("positive"), v.literal("negative")),
    feedback_details: v.optional(v.string()),
  }),

  // A writing owner has no TTL: Stripe may still apply an unknown-outcome write.
  billing_operations: defineTable({
    stripe_customer_id: v.string(),
    token: v.string(),
    operation: v.union(v.literal("cancel"), v.literal("keep")),
    writing: v.boolean(),
    created_at: v.number(),
    expires_at: v.number(),
  }).index("by_stripe_customer_id", ["stripe_customer_id"]),

  cancellation_reasons: defineTable({
    operation: v.optional(
      v.union(v.literal("cancel"), v.literal("pause"), v.literal("downgrade")),
    ),
    reversed_at: v.optional(v.number()),
    superseded_at: v.optional(v.number()),
    user_id: v.string(),
    organization_id: v.optional(v.string()),
    stripe_customer_id: v.optional(v.string()),
    stripe_subscription_id: v.optional(v.string()),
    stripe_price_id: v.optional(v.string()),
    plan: v.optional(v.string()),
    subscription_tier: v.optional(
      v.union(
        v.literal("free"),
        v.literal("pro"),
        v.literal("pro-plus"),
        v.literal("ultra"),
        v.literal("team"),
      ),
    ),
    reason_category: v.union(
      v.literal("too_expensive"),
      v.literal("not_using_enough"),
      v.literal("missing_feature"),
      v.literal("results_not_good_enough"),
      v.literal("too_slow_or_unreliable"),
      v.literal("hit_usage_limits"),
      v.literal("switched_tool"),
      v.literal("temporary_pause"),
      v.literal("other"),
    ),
    reason_subcategory: v.optional(
      v.union(
        v.literal("too_expensive_low_frequency"),
        v.literal("insufficient_included_usage"),
        v.literal("failed_or_incomplete_task"),
        v.literal("slow_or_disconnected_agent"),
        v.literal("wrong_execution_environment"),
        v.literal("model_quality"),
        v.literal("billing_or_renewal"),
        v.literal("missing_capability"),
        v.literal("other"),
      ),
    ),
    reason_details_id: v.optional(v.id("cancellation_reason_details")),
    // "retained" means the user accepted an offer that keeps them paying
    // (downgrade). A pause keeps "started" until Stripe ends the subscription.
    status: v.union(
      v.literal("started"),
      v.literal("completed"),
      v.literal("retained"),
    ),
    retention_offer_accepted: v.optional(
      v.union(v.literal("pause"), v.literal("downgrade")),
    ),
    source: v.union(v.literal("in_app"), v.literal("billing_portal")),
    started_at: v.number(),
    completed_at: v.optional(v.number()),
    account_created_at: v.optional(v.number()),
    account_age_days: v.optional(v.number()),
    recent_usage_days: v.number(),
    recent_usage_request_count: v.number(),
    recent_usage_cost_dollars: v.number(),
    recent_usage_total_tokens: v.number(),
    recent_usage_segment: v.union(
      v.literal("none"),
      v.literal("light"),
      v.literal("moderate"),
      v.literal("heavy"),
    ),
    stripe_cancellation_reason: v.optional(v.string()),
    cancel_at_period_end: v.optional(v.boolean()),
    updated_at: v.number(),
  })
    .index("by_user_started", ["user_id", "started_at"])
    .index("by_org_started", ["organization_id", "started_at"])
    .index("by_stripe_subscription_id", ["stripe_subscription_id"])
    .index("by_stripe_customer_id", ["stripe_customer_id"])
    .index("by_tier_started", ["subscription_tier", "started_at"])
    .index("by_started_at", ["started_at"])
    .index("by_status_started", ["status", "started_at"]),

  // The current actual cancellation only. The two history tables below/above
  // retain every distinct submission, including pauses and reversed decisions.
  current_cancellation_reasons: defineTable({
    stripe_subscription_id: v.string(),
    cancellation_reason_id: v.id("cancellation_reasons"),
    user_id: v.string(),
    organization_id: v.optional(v.string()),
    reason_category: v.string(),
    reason_subcategory: v.optional(v.string()),
    reason_details: v.string(),
    created_at: v.number(),
  })
    .index("by_stripe_subscription_id", ["stripe_subscription_id"])
    .index("by_user_id", ["user_id"])
    .index("by_created_at", ["created_at"]),

  cancellation_reason_details: defineTable({
    cancellation_reason_id: v.id("cancellation_reasons"),
    user_id: v.string(),
    organization_id: v.optional(v.string()),
    stripe_subscription_id: v.optional(v.string()),
    reason_details: v.string(),
    created_at: v.number(),
  })
    .index("by_cancellation_reason_id", ["cancellation_reason_id"])
    .index("by_created_at", ["created_at"])
    .index("by_user_id_and_created_at", ["user_id", "created_at"])
    .index("by_stripe_subscription_id_and_created_at", [
      "stripe_subscription_id",
      "created_at",
    ]),

  // Retention "pause" offers. A pause schedules the Stripe subscription to end
  // at its paid-through date and re-creates it automatically on resume_at with
  // the same price and the saved payment method.
  subscription_pauses: defineTable({
    user_id: v.string(),
    organization_id: v.optional(v.string()),
    stripe_customer_id: v.string(),
    stripe_subscription_id: v.string(),
    stripe_price_id: v.string(),
    stripe_price_lookup_key: v.optional(v.string()),
    subscription_tier: v.optional(
      v.union(
        v.literal("free"),
        v.literal("pro"),
        v.literal("pro-plus"),
        v.literal("ultra"),
        v.literal("team"),
      ),
    ),
    quantity: v.number(),
    stripe_payment_method_id: v.optional(v.string()),
    reason_category: v.optional(v.string()),
    pause_months: v.number(),
    requested_at: v.number(),
    pause_effective_at: v.number(),
    resume_at: v.number(),
    status: v.union(
      v.literal("scheduled"),
      v.literal("paused"),
      v.literal("resuming"),
      v.literal("resumed"),
      v.literal("resume_failed"),
      v.literal("canceled"),
      v.literal("superseded"),
    ),
    paused_at: v.optional(v.number()),
    resume_attempt_count: v.number(),
    resume_claimed_at: v.optional(v.number()),
    resume_claim_version: v.optional(v.number()),
    resume_side_effect_authorized_at: v.optional(v.number()),
    // Status the current claim started from, retained across stale reclaims.
    // Missing on claims taken before this field existed (treated as paused).
    resume_claim_origin_status: v.optional(
      v.union(
        v.literal("scheduled"),
        v.literal("paused"),
        v.literal("resume_failed"),
      ),
    ),
    // Saved-card charge attempts; claims alone no longer consume the budget.
    // Missing on older rows, whose resume_attempt_count counted charges.
    resume_charge_attempt_count: v.optional(v.number()),
    // Unresolved manual or saved-card create, persisted before contacting Stripe.
    resume_create_key: v.optional(v.string()),
    resume_create_requested_at: v.optional(v.number()),
    // A saved-card create's exact card and counted charge, so its original
    // request can be reissued under the same key without another charge.
    resume_create_payment_method_id: v.optional(v.string()),
    resume_create_charge_attempt_count: v.optional(v.number()),
    last_resume_attempt_at: v.optional(v.number()),
    last_resume_error: v.optional(v.string()),
    resumed_at: v.optional(v.number()),
    resumed_stripe_subscription_id: v.optional(v.string()),
    canceled_at: v.optional(v.number()),
    updated_at: v.number(),
  })
    .index("by_user_requested", ["user_id", "requested_at"])
    .index("by_user_status", ["user_id", "status"])
    .index("by_organization_requested", ["organization_id", "requested_at"])
    .index("by_stripe_subscription_id", ["stripe_subscription_id"])
    .index("by_stripe_customer_requested", [
      "stripe_customer_id",
      "requested_at",
    ])
    .index("by_status_resume_at", ["status", "resume_at"]),

  // Privacy-safe Stripe lifecycle facts for involuntary churn and recovery.
  // User-selected cancellation survey answers and free text intentionally stay
  // in cancellation_reasons / cancellation_reason_details.
  involuntary_churn_events: defineTable({
    idempotency_key: v.string(),
    stripe_event_id: v.string(),
    stripe_event_type: v.union(
      v.literal("invoice.payment_failed"),
      v.literal("invoice.paid"),
      v.literal("customer.subscription.deleted"),
      v.literal("payment_method.attached"),
      v.literal("customer.updated"),
      v.literal("customer.subscription.updated"),
    ),
    user_id: v.string(),
    organization_id: v.optional(v.string()),
    stripe_customer_id: v.string(),
    stripe_subscription_id: v.string(),
    stripe_invoice_id: v.optional(v.string()),
    stripe_payment_intent_id: v.optional(v.string()),
    stripe_charge_id: v.optional(v.string()),
    stripe_price_id: v.optional(v.string()),
    plan: v.optional(v.string()),
    subscription_tier: v.optional(
      v.union(
        v.literal("free"),
        v.literal("pro"),
        v.literal("pro-plus"),
        v.literal("ultra"),
        v.literal("team"),
      ),
    ),
    billing_failure_lifecycle: v.optional(
      v.union(
        v.literal("invoice_payment_failed"),
        v.literal("subscription_deleted"),
      ),
    ),
    billing_failure_stage: v.optional(v.string()),
    billing_failure_group: v.optional(v.string()),
    billing_reason: v.optional(v.string()),
    invoice_status: v.optional(v.string()),
    attempt_count: v.optional(v.number()),
    outcome_type: v.optional(v.string()),
    outcome_reason: v.optional(v.string()),
    risk_level: v.optional(v.string()),
    amount_due_dollars: v.optional(v.number()),
    amount_remaining_dollars: v.optional(v.number()),
    currency: v.optional(v.string()),
    recovery_result: v.union(
      v.literal("pending"),
      v.literal("payment_method_updated"),
      v.literal("recovered"),
      v.literal("churned"),
      v.literal("ineligible_payment"),
    ),
    occurred_at: v.number(),
    recorded_at: v.number(),
  })
    .index("by_idempotency_key", ["idempotency_key"])
    .index("by_stripe_event_id", ["stripe_event_id"])
    .index("by_invoice_and_occurred", ["stripe_invoice_id", "occurred_at"])
    .index("by_invoice_user_and_occurred", [
      "stripe_invoice_id",
      "user_id",
      "occurred_at",
    ])
    .index("by_subscription_and_occurred", [
      "stripe_subscription_id",
      "occurred_at",
    ])
    .index("by_user_and_occurred", ["user_id", "occurred_at"])
    .index("by_recovery_result_and_occurred", [
      "recovery_result",
      "occurred_at",
    ]),

  user_customization: defineTable({
    user_id: v.string(),
    nickname: v.optional(v.string()),
    occupation: v.optional(v.string()),
    // Legacy field retained so historical rows remain schema-valid. The
    // application no longer reads, returns, writes, or applies this value.
    personality: v.optional(v.string()),
    // Legacy field retained only so historical rows remain schema-valid.
    // Traits are no longer accepted, returned, or applied to prompts.
    traits: v.optional(v.string()),
    additional_info: v.optional(v.string()),
    updated_at: v.number(),
    include_notes: v.optional(v.boolean()),
    // Legacy preference retained on historical rows so old documents still
    // pass validation. New code writes include_notes and uses this only as a
    // fallback when returning older customization rows.
    include_memory_entries: v.optional(v.boolean()),
    // Legacy HTTP interception preference fields retained on historical rows
    // so old documents still pass validation.
    caido_enabled: v.optional(v.boolean()),
    caido_port: v.optional(v.number()),
    extra_usage_enabled: v.optional(v.boolean()),
    // A saved product preference, not consent or eligibility for a data export.
    predictions_enabled: v.optional(v.boolean()),
    require_manual_desktop_resume: v.optional(v.boolean()),
    // Independent checks of new High and Critical findings; missing is on.
    auto_check_high_findings: v.optional(v.boolean()),
    // Applies when a cloud workspace is created or resumes; missing is standard.
    cloud_workspace_size: v.optional(
      v.union(v.literal("standard"), v.literal("performance")),
    ),
    model_improvement_enabled: v.optional(v.boolean()),
    model_improvement_updated_at: v.optional(v.number()),
    // Legacy MAX Mode flag retained on historical rows. The feature was
    // removed and nothing reads or writes this anymore — kept in the schema
    // so old rows still pass validation.
    max_mode_enabled: v.optional(v.boolean()),
  }).index("by_user_id", ["user_id"]),

  // Extra usage (created when user enables extra usage)
  // Note: Most monetary values stored in POINTS for precision (1 point = $0.0001, matching rate limiting)
  // This avoids precision loss when deducting sub-cent amounts from balance.
  // Exception: auto_reload_amount_dollars is stored in dollars since it's used directly for Stripe charges.
  extra_usage: defineTable({
    user_id: v.string(),
    balance_points: v.number(),
    auto_reload_enabled: v.optional(v.boolean()),
    auto_reload_threshold_points: v.optional(v.number()),
    auto_reload_amount_dollars: v.optional(v.number()), // Stored in dollars for Stripe
    monthly_cap_points: v.optional(v.number()),
    monthly_spent_points: v.optional(v.number()),
    monthly_reset_date: v.optional(v.string()),
    // Legacy trust-cap fields retained so old rows still pass validation.
    // The trust-cap feature no longer reads or writes these values.
    first_successful_charge_at: v.optional(v.number()),
    cumulative_spend_dollars: v.optional(v.number()),
    override_monthly_cap_dollars: v.optional(v.number()),
    // Auto-reload health tracking — disable after consecutive failures so a
    // broken saved card does not keep retrying.
    auto_reload_consecutive_failures: v.optional(v.number()),
    auto_reload_disabled_reason: v.optional(v.string()),
    // One durable, entity-scoped auto-reload operation. Parallel billing
    // actions reuse this operation (and its Stripe idempotency keys) instead
    // of creating separate invoices from the same low-balance snapshot.
    auto_reload_operation_id: v.optional(v.string()),
    auto_reload_operation_executor_id: v.optional(v.string()),
    auto_reload_operation_started_at: v.optional(v.number()),
    auto_reload_operation_lease_expires_at: v.optional(v.number()),
    auto_reload_operation_amount_dollars: v.optional(v.number()),
    auto_reload_operation_stripe_invoice_id: v.optional(v.string()),
    // Briefly suppress duplicate card attempts after a definitive decline so
    // parallel Agent steps all observe the same failure.
    auto_reload_retry_after: v.optional(v.number()),
    auto_reload_last_failure_reason: v.optional(v.string()),
    updated_at: v.number(),
  }).index("by_user_id", ["user_id"]),

  // Durable support ledger for personal extra-usage Checkout purchases. This
  // complements processed_checkout_sessions: the processed table is only a
  // dedupe guard, while this row explains the observed purchase lifecycle.
  extra_usage_purchases: defineTable({
    paid_amount_dollars: v.optional(v.number()),
    bundle_id: v.optional(v.string()),
    user_id: v.string(),
    amount_dollars: v.number(),
    stripe_checkout_session_id: v.string(),
    stripe_payment_intent_id: v.optional(v.string()),
    stripe_invoice_id: v.optional(v.string()),
    status: v.union(
      v.literal("created"),
      v.literal("paid_seen"),
      v.literal("credited"),
      v.literal("failed"),
    ),
    last_route: v.optional(
      v.union(
        v.literal("checkout_action"),
        v.literal("confirm"),
        v.literal("webhook"),
        v.literal("repair"),
      ),
    ),
    last_result: v.optional(
      v.union(
        v.literal("created"),
        v.literal("paid_seen"),
        v.literal("credited"),
        v.literal("already_processed"),
        v.literal("failed"),
      ),
    ),
    last_error: v.optional(v.string()),
    credited_at: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_created_at", ["user_id", "created_at"])
    // Bounded per-offer reads for the monthly bundle cap; excludes top-ups.
    .index("by_user_bundle_created_at", ["user_id", "bundle_id", "created_at"])
    .index("by_stripe_checkout_session_id", ["stripe_checkout_session_id"])
    .index("by_stripe_payment_intent_id", ["stripe_payment_intent_id"])
    .index("by_stripe_invoice_id", ["stripe_invoice_id"]),

  // Monthly discounted-bundle allowance holds. A row is reserved atomically
  // before Stripe Checkout is created and keeps its UTC creation month through
  // fulfillment. Only Stripe-confirmed outcomes release it; paid sessions are
  // always consumed even if that exceeds the cap.
  extra_usage_bundle_reservations: defineTable({
    user_id: v.string(),
    period_month: v.string(),
    policy_version: v.string(),
    checkout_attempt_id: v.string(),
    bundle_id: v.string(),
    credit_dollars: v.number(),
    paid_dollars: v.number(),
    status: v.union(
      v.literal("reserved"),
      v.literal("consumed"),
      v.literal("released"),
    ),
    stripe_customer_id: v.string(),
    stripe_checkout_session_id: v.optional(v.string()),
    // Inputs replayed with the reservation's Stripe idempotency key.
    application_origin: v.string(),
    return_path: v.optional(v.string()),
    resume_after_purchase: v.optional(v.boolean()),
    enable_extra_usage_after_purchase: v.optional(v.boolean()),
    // Stripe create calls made with this reservation's key. Only a failure of
    // the first call can prove no session exists for the key.
    create_attempts: v.number(),
    release_reason: v.optional(v.string()),
    consumed_after_release: v.optional(v.boolean()),
    // Set once on a released hold when a retry of an attempt that resolved to
    // it creates or joins a replacement. Every attempt mapped to this hold
    // follows the link, so a lost response recovers the replacement.
    replacement_reservation_id: v.optional(
      v.id("extra_usage_bundle_reservations"),
    ),
    // Never updated: bounds replay of the Stripe idempotency key (~24h).
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_period_status_bundle", [
      "user_id",
      "period_month",
      "status",
      "bundle_id",
    ])
    .index("by_user_attempt", ["user_id", "checkout_attempt_id"])
    .index("by_stripe_checkout_session_id", ["stripe_checkout_session_id"]),

  // One row per client checkout attempt, pointing at the reservation that
  // attempt resolved to. A retry whose earlier response was lost recovers the
  // same (possibly paid or previous-month) checkout instead of starting another.
  extra_usage_bundle_attempts: defineTable({
    user_id: v.string(),
    checkout_attempt_id: v.string(),
    bundle_id: v.string(),
    reservation_id: v.id("extra_usage_bundle_reservations"),
    created_at: v.number(),
    updated_at: v.number(),
  }).index("by_user_attempt", ["user_id", "checkout_attempt_id"]),

  // Team-shared extra usage pool. Admin funds it; any member of the org draws
  // from it for overflow once the team subscription bucket is exhausted.
  // Same units as extra_usage (points; auto-reload amount in dollars).
  team_extra_usage: defineTable({
    organization_id: v.string(),
    enabled: v.optional(v.boolean()),
    balance_points: v.number(),
    auto_reload_enabled: v.optional(v.boolean()),
    auto_reload_threshold_points: v.optional(v.number()),
    auto_reload_amount_dollars: v.optional(v.number()),
    monthly_cap_points: v.optional(v.number()),
    monthly_spent_points: v.optional(v.number()),
    monthly_reset_date: v.optional(v.string()),
    // Legacy trust-cap fields retained so old rows still pass validation.
    // The trust-cap feature no longer reads or writes these values.
    first_successful_charge_at: v.optional(v.number()),
    cumulative_spend_dollars: v.optional(v.number()),
    override_monthly_cap_dollars: v.optional(v.number()),
    auto_reload_consecutive_failures: v.optional(v.number()),
    auto_reload_disabled_reason: v.optional(v.string()),
    auto_reload_operation_id: v.optional(v.string()),
    auto_reload_operation_executor_id: v.optional(v.string()),
    auto_reload_operation_started_at: v.optional(v.number()),
    auto_reload_operation_lease_expires_at: v.optional(v.number()),
    auto_reload_operation_amount_dollars: v.optional(v.number()),
    auto_reload_operation_stripe_invoice_id: v.optional(v.string()),
    auto_reload_retry_after: v.optional(v.number()),
    auto_reload_last_failure_reason: v.optional(v.string()),
    updated_at: v.number(),
  }).index("by_org", ["organization_id"]),

  // Per-member usage tracking and admin-set limits within the team pool.
  // monthly_limit_points = null means no per-member cap (only team cap applies).
  // disabled = true blocks the member entirely from drawing on the team pool.
  team_member_usage: defineTable({
    organization_id: v.string(),
    user_id: v.string(),
    monthly_limit_points: v.optional(v.number()),
    monthly_spent_points: v.optional(v.number()),
    monthly_reset_date: v.optional(v.string()),
    disabled: v.optional(v.boolean()),
    updated_at: v.number(),
  })
    .index("by_org", ["organization_id"])
    .index("by_org_user", ["organization_id", "user_id"])
    .index("by_user_id", ["user_id"]),

  referral_codes: defineTable({
    user_id: v.string(),
    code: v.string(),
    status: v.union(v.literal("active"), v.literal("deactivated")),
    referrer_subscription_tier: v.optional(
      v.union(
        v.literal("free"),
        v.literal("pro"),
        v.literal("pro-plus"),
        v.literal("ultra"),
        v.literal("team"),
      ),
    ),
    referrer_organization_id: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
    deactivated_at: v.optional(v.number()),
    deactivated_reason: v.optional(v.string()),
  })
    .index("by_user_id", ["user_id"])
    .index("by_code", ["code"]),

  referral_attributions: defineTable({
    referred_user_id: v.string(),
    referred_identity_hash: v.optional(v.string()),
    referrer_user_id: v.string(),
    referral_code: v.string(),
    referrer_subscription_tier: v.optional(
      v.union(
        v.literal("free"),
        v.literal("pro"),
        v.literal("pro-plus"),
        v.literal("ultra"),
        v.literal("team"),
      ),
    ),
    referrer_organization_id: v.optional(v.string()),
    status: v.union(v.literal("attributed"), v.literal("converted")),
    signup_bonus_units: v.optional(v.number()),
    sign_up_reward_status: v.union(
      v.literal("none"),
      v.literal("awarded"),
      v.literal("withheld"),
    ),
    conversion_reward_status: v.union(
      v.literal("pending"),
      v.literal("awarded"),
      v.literal("withheld"),
    ),
    source: v.optional(v.string()),
    stripe_checkout_session_id: v.optional(v.string()),
    stripe_customer_id: v.optional(v.string()),
    stripe_subscription_id: v.optional(v.string()),
    stripe_invoice_id: v.optional(v.string()),
    requested_plan: v.optional(v.string()),
    converted_tier: v.optional(
      v.union(
        v.literal("pro"),
        v.literal("pro-plus"),
        v.literal("ultra"),
        v.literal("team"),
      ),
    ),
    created_at: v.number(),
    updated_at: v.number(),
    converted_at: v.optional(v.number()),
    withheld_reason: v.optional(v.string()),
  })
    .index("by_referred_user_id", ["referred_user_id"])
    .index("by_referrer_user_id", ["referrer_user_id"])
    .index("by_referred_identity_hash", ["referred_identity_hash"])
    .index("by_referral_code", ["referral_code"])
    .index("by_stripe_checkout_session_id", ["stripe_checkout_session_id"])
    .index("by_stripe_customer_id", ["stripe_customer_id"])
    .index("by_stripe_subscription_id", ["stripe_subscription_id"]),

  referral_rewards: defineTable({
    idempotency_key: v.string(),
    reward_type: v.union(
      v.literal("referred_signup"),
      v.literal("referrer_conversion"),
    ),
    status: v.union(v.literal("awarded"), v.literal("withheld")),
    user_id: v.optional(v.string()),
    referrer_user_id: v.optional(v.string()),
    referred_user_id: v.optional(v.string()),
    referral_code: v.optional(v.string()),
    amount_dollars: v.number(),
    amount_units: v.optional(v.number()),
    reason: v.optional(v.string()),
    stripe_checkout_session_id: v.optional(v.string()),
    stripe_customer_id: v.optional(v.string()),
    stripe_subscription_id: v.optional(v.string()),
    stripe_invoice_id: v.optional(v.string()),
    created_at: v.number(),
    notification_seen_at: v.optional(v.number()),
  })
    .index("by_idempotency_key", ["idempotency_key"])
    .index("by_user_id", ["user_id"])
    .index("by_referrer_user_id", ["referrer_user_id"])
    .index("by_referrer_notification", [
      "referrer_user_id",
      "reward_type",
      "status",
      "notification_seen_at",
      "created_at",
    ])
    .index("by_referred_user_id", ["referred_user_id"]),

  account_identities: defineTable({
    identity_hash: v.string(),
    first_seen_at: v.number(),
    last_seen_at: v.number(),
    latest_user_id: v.string(),
    deleted_at: v.optional(v.number()),
  })
    .index("by_identity_hash", ["identity_hash"])
    .index("by_latest_user_id", ["latest_user_id"]),

  // Durable tombstone created before account deletion starts. It prevents
  // concurrent requests from provisioning new execution resources after the
  // deletion route has enumerated the user's existing resources.
  user_deletion_fences: defineTable({
    user_id: v.string(),
    started_at: v.number(),
  }).index("by_user_id", ["user_id"]),

  // Evidence holds placed by an operator, for example on a preservation
  // request. Bans and flagged reviews hold accounts without a row here; see
  // convex/lib/evidenceHolds.ts.
  data_holds: defineTable({
    user_id: v.string(),
    reference: v.string(),
    reason: v.string(),
    actor: v.string(),
    started_at: v.number(),
    expires_at: v.number(),
  })
    .index("by_user_id", ["user_id"])
    .index("by_reference", ["reference"]),

  // Short leases taken by account and Cloud workspace deletion in the same
  // transaction as a final hold check, just before they destroy data outside
  // Convex. An operator hold cannot be placed while a lease is live, so a hold
  // either refuses the deletion or is placed after that step has finished.
  evidence_deletion_claims: defineTable({
    user_id: v.string(),
    expires_at: v.number(),
  }).index("by_user_and_expires_at", ["user_id", "expires_at"]),

  // An operator decision that holds starting before released_at no longer
  // apply, for example a ban issued by mistake. An active suspension still
  // holds until it is resolved.
  data_hold_releases: defineTable({
    user_id: v.string(),
    released_at: v.number(),
    actor: v.string(),
    reason: v.string(),
  }).index("by_user_and_released_at", ["user_id", "released_at"]),

  // Copies of a held account's rows taken just before they were deleted or
  // overwritten, purged once no hold covers the account. A large copy is
  // split into parts.
  data_hold_archive: defineTable({
    user_id: v.string(),
    table: v.string(),
    document_id: v.string(),
    change: v.union(v.literal("deleted"), v.literal("overwritten")),
    archived_at: v.number(),
    archived_by: v.string(),
    temporary: v.optional(v.literal(true)),
    preserve_until: v.number(),
    part: v.number(),
    parts: v.number(),
    // Set on every part after the first, which identifies the copy.
    first_part: v.optional(v.id("data_hold_archive")),
    // UTF-8 JSON of convexToJson(document), so every value type round-trips.
    data: v.bytes(),
  })
    .index("by_user_and_archived_at", ["user_id", "archived_at"])
    .index("by_user_table_change_archived_at", [
      "user_id",
      "table",
      "change",
      "archived_at",
    ])
    .index("by_first_part", ["first_part", "part"])
    .index("by_preserve_until", ["preserve_until"]),

  // Proof that an account agreed to a Terms version in the app. Kept after
  // account deletion as a dispute record; holds no user content.
  terms_acceptances: defineTable({
    user_id: v.string(),
    terms_version: v.string(),
    kind: v.union(v.literal("new_account"), v.literal("updated_terms")),
    authorized_testing_confirmed: v.boolean(),
    surface: v.union(v.literal("web"), v.literal("desktop")),
    accepted_at: v.number(),
  }).index("by_user_id_and_accepted_at", ["user_id", "accepted_at"]),

  user_suspensions: defineTable({
    user_id: v.string(),
    status: v.union(v.literal("active"), v.literal("resolved")),
    category: v.union(
      v.literal("early_fraud_warning"),
      v.literal("dispute_fraudulent"),
      v.literal("dispute_billing_hold"),
      v.literal("support_confirmed_fraud"),
      v.literal("security_abuse"),
    ),
    source: v.union(v.literal("stripe"), v.literal("support")),
    source_id: v.string(),
    source_reason: v.optional(v.string()),
    stripe_customer_id: v.optional(v.string()),
    stripe_charge_id: v.optional(v.string()),
    workos_organization_id: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
    source_created_at: v.optional(v.number()),
    resolved_at: v.optional(v.number()),
    resolved_reason: v.optional(v.string()),
    // Resolution and the release in force at that point determine retention.
    hold_release_at: v.optional(v.number()),
    hold_until: v.optional(v.number()),
    // Ban notice email, at most one per suspension row. See suspensionNotices.ts.
    notice_status: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("sending"),
        v.literal("sent"),
        v.literal("failed"),
        v.literal("uncertain"),
        v.literal("canceled"),
      ),
    ),
    notice_attempts: v.optional(v.number()),
    notice_error: v.optional(v.string()),
    notice_updated_at: v.optional(v.number()),
    // "Account restored" email, queued when lifting this ban leaves the account
    // with no chat-blocking ban. Same states as the ban notice.
    restore_notice_status: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("sending"),
        v.literal("sent"),
        v.literal("failed"),
        v.literal("uncertain"),
        v.literal("canceled"),
      ),
    ),
    restore_notice_attempts: v.optional(v.number()),
    restore_notice_error: v.optional(v.string()),
    restore_notice_updated_at: v.optional(v.number()),
  })
    .index("by_user_id", ["user_id"])
    .index("by_user_and_status", ["user_id", "status"])
    .index("by_user_status_source_created", [
      "user_id",
      "status",
      "source_created_at",
    ])
    .index("by_user_status_category_source_created", [
      "user_id",
      "status",
      "category",
      "source_created_at",
    ])
    .index("by_status_release_user_deadline", [
      "status",
      "hold_release_at",
      "user_id",
      "hold_until",
      "category",
      "source_created_at",
      "created_at",
    ])
    .index("by_user_and_source", ["user_id", "source_id"])
    .index("by_customer_and_status", ["stripe_customer_id", "status"]),

  // Verification reminders, promotions declines and historical expiry mail.
  // Keep previous deliveries for cooldown and unsubscribe lookups.
  checkout_recovery_emails: defineTable({
    user_id: v.string(),
    stripe_checkout_session_id: v.string(),
    stripe_customer_id: v.string(),
    requested_plan: v.string(),
    // Origin of the session's success_url, so the email links back to the
    // deployment that created it.
    app_url: v.string(),
    unsubscribe_token: v.string(),
    promotions_consent: v.optional(
      v.union(v.literal("opt_in"), v.literal("opt_out")),
    ),
    // Historical expiry reminder assignment.
    variant: v.optional(v.union(v.literal("control"), v.literal("test"))),
    // Set only on a reminder queued while the session was still open, after
    // a bank verification failure: when it failed and a SHA-256 digest of
    // that payment attempt. Absent on reminders for expired sessions.
    early_auth: v.optional(
      v.object({ failed_at: v.number(), payment_attempt_sha256: v.string() }),
    ),
    status: v.union(
      v.literal("pending"),
      v.literal("sending"),
      v.literal("sent"),
      v.literal("failed"),
      v.literal("uncertain"),
      v.literal("canceled"),
    ),
    attempts: v.number(),
    error: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
    sent_at: v.optional(v.number()),
  })
    .index("by_session", ["stripe_checkout_session_id"])
    .index("by_user_and_created", ["user_id", "created_at"])
    .index("by_unsubscribe_token", ["unsubscribe_token"])
    .index("by_user_and_promotions_consent", ["user_id", "promotions_consent"]),

  // One email per failed monthly Ultra renewal, offering Pro+ instead.
  renewal_switch_emails: defineTable({
    user_id: v.string(),
    stripe_customer_id: v.string(),
    stripe_subscription_id: v.string(),
    stripe_invoice_id: v.string(),
    app_url: v.string(),
    unsubscribe_token: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("sending"),
      v.literal("sent"),
      v.literal("failed"),
      v.literal("uncertain"),
      v.literal("canceled"),
    ),
    attempts: v.number(),
    error: v.optional(v.string()),
    // Planned delivery. The email is stale a day later.
    send_at: v.number(),
    created_at: v.number(),
    updated_at: v.number(),
    sent_at: v.optional(v.number()),
  })
    .index("by_invoice", ["stripe_invoice_id"])
    .index("by_user_and_created", ["user_id", "created_at"])
    .index("by_unsubscribe_token", ["unsubscribe_token"]),

  // Personal emails to top customers whose renewal failed or who canceled.
  top_customer_emails: defineTable({
    user_id: v.string(),
    kind: v.union(v.literal("payment_failed"), v.literal("canceled")),
    // The unpaid invoice, or the cancellation reason row: one email for each.
    source_id: v.string(),
    tier: v.union(v.literal("pro"), v.literal("pro-plus"), v.literal("ultra")),
    stripe_customer_id: v.string(),
    stripe_subscription_id: v.string(),
    app_url: v.string(),
    unsubscribe_token: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("sending"),
      v.literal("sent"),
      v.literal("failed"),
      v.literal("uncertain"),
      v.literal("canceled"),
    ),
    attempts: v.number(),
    error: v.optional(v.string()),
    // Planned delivery. The email is stale a day later.
    send_at: v.number(),
    created_at: v.number(),
    updated_at: v.number(),
    sent_at: v.optional(v.number()),
    // When the Extra Usage promised for a reply was added.
    reply_credited_at: v.optional(v.number()),
  })
    .index("by_source", ["source_id"])
    .index("by_user_and_created", ["user_id", "created_at"])
    .index("by_unsubscribe_token", ["unsubscribe_token"]),

  // Users who unsubscribed from lifecycle email such as checkout reminders.
  email_opt_outs: defineTable({
    user_id: v.string(),
    kind: v.literal("lifecycle"),
    created_at: v.number(),
  }).index("by_user_and_kind", ["user_id", "kind"]),

  // One row per verified first paid start registered by the Stripe webhook
  // while automatic new-payer enforcement is configured; also its receipt.
  // Closed values and identifiers only. See convex/newPayerEnforcement.ts.
  new_payer_enforcements: defineTable({
    user_id: v.string(),
    stripe_invoice_id: v.string(),
    stripe_customer_id: v.string(),
    paid_at: v.number(),
    target: newPayerEnforcementTargetValidator,
    state: v.union(
      v.literal("not_admitted"),
      v.literal("enrolled"),
      v.literal("qualified"),
      v.literal("held"),
      v.literal("applied"),
    ),
    enrolled_at: v.number(),
    // Short-lived scoring inputs, never a suspension or a general hold.
    evidence_window: v.optional(
      v.object({
        run_id: v.string(),
        started_at: v.number(),
        amount_cents: v.number(),
        payment_points: v.number(),
        used_before: v.boolean(),
      }),
    ),
    trigger_run_id: v.optional(v.string()),
    nominated_categories: v.optional(
      v.array(newPayerEnforcementCategoryValidator),
    ),
    qualified_at: v.optional(v.number()),
    decided_at: v.optional(v.number()),
    held_reason: v.optional(newPayerEnforcementHoldValidator),
    category: v.optional(newPayerEnforcementCategoryValidator),
    request_label: v.optional(newPayerEnforcementRequestLabelValidator),
    request_details: v.optional(v.array(newPayerRequestDetailValidator)),
    model_cost_status: v.optional(newPayerModelCostStatusValidator),
    model_cost_usd: v.optional(v.number()),
    suspension_id: v.optional(v.id("user_suspensions")),
  })
    .index("by_invoice", ["stripe_invoice_id"])
    .index("by_user", ["user_id"])
    .index("by_decided_at", ["decided_at"])
    .index("by_state_qualified_at", ["state", "qualified_at"]),

  // Evidence-window lifecycle counts per UTC day and target, written in the
  // same transaction as each expiry or settlement page so they outlive
  // scheduled-function history. Counts only; never an account, payment or
  // content reference. A day with no attempts has no row.
  new_payer_evidence_health: defineTable({
    // YYYY-MM-DD in UTC.
    utc_day: v.string(),
    target: newPayerEnforcementTargetValidator,
    windows_expired: v.number(),
    expiry_noops: v.number(),
    settlement_pages: v.number(),
    settlement_noop_pages: v.number(),
    copies_deleted: v.number(),
    copies_promoted: v.number(),
  }).index("by_day_and_target", ["utc_day", "target"]),

  // One private receipt per scheduled new-payer review, for the daily
  // report. Closed labels, grounded closed facts and counts only; never
  // message text, citations or model prose. Expired by `crons.ts`.
  new_payer_reviews: defineTable({
    user_id: v.string(),
    stripe_invoice_id: v.string(),
    paid_at: v.number(),
    reviewed_at: v.number(),
    trigger_run_id: v.string(),
    version: v.string(),
    status: newPayerReviewStatusValidator,
    verdict: newPayerReviewVerdictValidator,
    categories: v.array(newPayerAbuseCategoryValidator),
    coverage: newPayerReviewCoverageValidator,
    // Absent when nothing was labeled.
    requests: v.optional(v.array(newPayerReviewRequestValidator)),
    authorization: v.optional(v.array(newPayerStatedAuthorizationValidator)),
    // Absent when the usage read predates these counts.
    observed_usage: v.optional(
      v.object({
        ask_records: v.number(),
        agent_records: v.number(),
        unknown_records: v.number(),
        distinct_chats: v.number(),
        truncated: v.boolean(),
      }),
    ),
    // Paired shadow comparison, written at most once by the same run.
    shadow_comparison: v.optional(newPayerShadowComparisonValidator),
    // Automatic explanation of a flagged or unanswered review, sealed to the
    // operator key and written at most once.
    explanation: v.optional(newPayerReviewExplanationValidator),
  })
    .index("by_invoice", ["stripe_invoice_id"])
    .index("by_user", ["user_id"])
    .index("by_reviewed_at", ["reviewed_at"]),

  // Shadow payment-risk rule (convex/paymentRiskShadow.ts): one row per
  // distinct qualifying personal auto-reload invoice, verified against
  // Stripe. Identifiers, amount and paid time only. Expired by `crons.ts`.
  payment_risk_shadow_payments: defineTable({
    stripe_invoice_id: v.string(),
    stripe_customer_id: v.string(),
    user_id: v.string(),
    paid_at: v.number(),
    // America/Chicago calendar day of paid_at, YYYY-MM-DD.
    chicago_day: v.string(),
    amount_cents: v.number(),
    source: paymentRiskShadowSourceValidator,
    recorded_at: v.number(),
  })
    .index("by_invoice", ["stripe_invoice_id"])
    .index("by_customer_day", ["stripe_customer_id", "chicago_day", "paid_at"])
    .index("by_user", ["user_id"])
    .index("by_recorded_at", ["recorded_at"]),

  // At most one row per Stripe customer and Chicago day that reached the
  // shadow rule's threshold: the review's state, and its closed labels,
  // grounded closed request facts, coverage counts and reported model cost.
  // Never message text, citations or model prose. Expired by `crons.ts`.
  payment_risk_shadow_reviews: defineTable({
    stripe_customer_id: v.string(),
    chicago_day: v.string(),
    user_id: v.string(),
    rule_version: v.string(),
    source: paymentRiskShadowSourceValidator,
    // Reads stop at the paid time of the day's fifth invoice.
    trigger_at: v.number(),
    created_at: v.number(),
    state: v.union(
      v.literal("pending"),
      v.literal("running"),
      v.literal("recorded"),
      // An adjacent day already has a paid review; no model was called.
      v.literal("suppressed_adjacent"),
    ),
    trigger_run_id: v.optional(v.string()),
    claimed_at: v.optional(v.number()),
    model_reserved_at: v.optional(v.number()),
    outcome: v.optional(paymentRiskShadowOutcomeValidator),
  })
    .index("by_customer_day", ["stripe_customer_id", "chicago_day"])
    .index("by_user", ["user_id"])
    .index("by_created_at", ["created_at"]),

  notes: defineTable({
    user_id: v.string(),
    note_id: v.string(),
    title: v.string(),
    content: v.string(),
    category: v.union(
      v.literal("general"),
      v.literal("findings"),
      v.literal("methodology"),
      v.literal("questions"),
      v.literal("plan"),
    ),
    tags: v.array(v.string()),
    tokens: v.number(),
    updated_at: v.number(),
    // Relevant recall metadata. Legacy rows omit all four and stay unscoped.
    // Normalized exact host, origin or `label:` engagement label.
    target: v.optional(v.string()),
    // Derived from the authenticated source chat, never from model input.
    project_id: v.optional(v.id("projects")),
    // When the noted behavior was actually observed; distinct from edits.
    observed_at: v.optional(v.number()),
    recheck_after: v.optional(v.number()),
    // Bounded title, tags and label words for recall keyword matching.
    // Written by every note write; legacy rows are filled by noteMigrations.
    search_metadata: v.optional(v.string()),
  })
    .index("by_note_id", ["note_id"])
    .index("by_user_and_target_and_updated", [
      "user_id",
      "target",
      "updated_at",
    ])
    // Recall reads each scope (unprojected, current project) separately so
    // newer notes from other projects cannot crowd out eligible ones.
    .index("by_user_and_project_and_target_and_updated", [
      "user_id",
      "project_id",
      "target",
      "updated_at",
    ])
    .index("by_user_and_project_and_target_and_category_and_updated", [
      "user_id",
      "project_id",
      "target",
      "category",
      "updated_at",
    ])
    .index("by_user_and_category", ["user_id", "category"])
    .index("by_user_and_category_and_updated", [
      "user_id",
      "category",
      "updated_at",
    ])
    .index("by_user_and_updated", ["user_id", "updated_at"])
    .searchIndex("search_notes", {
      searchField: "content",
      filterFields: ["user_id", "category", "project_id"],
    })
    .searchIndex("search_note_metadata", {
      searchField: "search_metadata",
      filterFields: ["user_id", "project_id"],
    }),

  // Local Sandbox Tables
  local_sandbox_tokens: defineTable({
    user_id: v.string(),
    token: v.string(),
    token_created_at: v.number(),
    updated_at: v.number(),
    // A reviewed abuse restriction replaces the token with an unreturned value
    // and blocks reissue/Desktop connection until its case is resolved.
    revoked_at: v.optional(v.number()),
    revoked_source_id: v.optional(v.string()),
  })
    .index("by_user_id", ["user_id"])
    .index("by_token", ["token"]),

  local_sandbox_heartbeats: defineTable({
    connection_id: v.string(),
    user_id: v.string(),
    last_heartbeat: v.number(),
  })
    .index("by_connection_id", ["connection_id"])
    .index("by_user_id", ["user_id"]),

  local_sandbox_connections: defineTable({
    user_id: v.string(),
    connection_id: v.string(),
    environment_id: v.optional(v.string()),
    // New clients publish readiness after subscribing to the command relay.
    ready: v.optional(v.boolean()),
    connection_name: v.string(),
    container_id: v.optional(v.string()),
    client_version: v.string(),
    // Set by the authenticated registration entry point, never by the client.
    registration_origin: v.optional(
      v.union(v.literal("runner"), v.literal("desktop")),
    ),
    // Keep accepting legacy cloud rows until production data has been purged.
    // No current writer creates them, and connection queries exclude them.
    mode: v.union(
      v.literal("docker"),
      v.literal("dangerous"),
      v.literal("cloud"),
    ),
    os_info: v.optional(
      v.object({
        platform: v.string(),
        arch: v.string(),
        release: v.string(),
        hostname: v.string(),
      }),
    ),
    capabilities: v.optional(
      v.object({
        commands: v.boolean(),
        pty: v.boolean(),
        files: v.optional(v.boolean()),
        commandStdin: v.optional(v.boolean()),
        privateArtifactNamespace: v.optional(v.string()),
        operationChannels: v.optional(v.boolean()),
        // A CLI host that answers session challenges and retains command output.
        sessionRecovery: v.optional(v.boolean()),
      }),
    ),
    // Initial timestamp and fallback for sessions created before heartbeat separation.
    last_heartbeat: v.number(),
    status: v.union(v.literal("connected"), v.literal("disconnected")),
    created_at: v.number(),
    // Set whenever status flips to "disconnected" so refresh-time errors can
    // report the cause (presence sweep, token regen, desktop kick, etc.) and
    // the lag between disconnect and the failed refresh attempt.
    disconnected_at: v.optional(v.number()),
    disconnect_reason: v.optional(
      v.union(
        v.literal("client_disconnect"),
        v.literal("desktop_disconnect"),
        v.literal("desktop_kicked_by_new_session"),
        v.literal("token_regenerated"),
        v.literal("presence_sweep"),
        v.literal("command_unresponsive"),
      ),
    ),
    // Desktop only: the registering bridge's native launch and page document.
    // A reconnect with both unchanged is the same Desktop session.
    native_launch_id: v.optional(v.string()),
    native_page_generation: v.optional(v.number()),
    // Desktop only, set by `connectDesktop` from the verified token's WorkOS
    // session (see lib/auth/session-binding.ts). Never the raw session ID and
    // never returned to clients. Absent on older rows: such a connection can
    // never continue a stopped run automatically.
    auth_session_binding: v.optional(v.string()),
  })
    .index("by_user_id", ["user_id"])
    .index("by_connection_id", ["connection_id"])
    .index("by_user_and_status", ["user_id", "status"])
    .index("by_user_and_status_and_mode", ["user_id", "status", "mode"])
    .index("by_status_and_created_at", ["status", "created_at"]),

  // Immutable financial operation identities; pending actions have no automatic takeover.
  usage_settlement_operations: defineTable({
    ...settlementIdentityFields,
    status: v.union(v.literal("pending"), v.literal("completed")),
    created_at: v.number(),
    completed_at: v.optional(v.number()),
    result: v.optional(walletActionResult),
    auto_reload_operation_ids: v.optional(v.array(v.string())),
  })
    .index("by_operation_id", ["operation_id"])
    .index("by_user_id", ["user_id"])
    .index("by_usage_settlement_id", ["usage_settlement_id"]),
  usage_settlement_debits: defineTable({
    ...settlementIdentityFields,
    sequence: v.number(),
    outcome: v.union(v.literal("applied"), v.literal("not_applied")),
    previous_balance_points: v.union(v.number(), v.null()),
    new_balance_points: v.union(v.number(), v.null()),
    created_at: v.number(),
    debit_month: v.optional(v.string()),
    refunded_points: v.optional(v.number()),
    result: walletDebitResult,
  })
    .index("by_operation_id_and_sequence", ["operation_id", "sequence"])
    .index("by_user_id", ["user_id"]),

  // Per-request usage logs for the usage dashboard
  usage_logs: defineTable({
    admission_operation_id: v.optional(v.string()),
    usage_settlement_id: v.optional(v.string()),
    user_id: v.string(),
    organization_id: v.optional(v.string()),
    chat_id: v.optional(v.string()),
    assistant_message_id: v.optional(v.string()),
    endpoint: v.optional(
      v.union(
        v.literal("/api/chat"),
        v.literal("/api/agent"),
        v.literal("/api/agent-long"),
      ),
    ),
    mode: v.optional(v.union(v.literal("ask"), v.literal("agent"))),
    subscription: v.optional(v.string()),
    model: v.string(),
    type: v.union(
      v.literal("included"),
      v.literal("extra"),
      v.literal("mixed"),
    ),
    input_tokens: v.number(),
    output_tokens: v.number(),
    // Long-lived development deployments can still contain rows written
    // before the redundant usage fields were removed. Keep read
    // compatibility so current functions can deploy; new writes omit them.
    total_tokens: v.optional(v.number()),
    cache_read_tokens: v.optional(v.number()),
    cache_write_tokens: v.optional(v.number()),
    cost_dollars: v.number(),
    included_cost_dollars: v.optional(v.number()),
    extra_usage_cost_dollars: v.optional(v.number()),
    uncovered_cost_dollars: v.optional(v.number()),
    included_points_deducted: v.optional(v.number()),
    extra_usage_points_deducted: v.optional(v.number()),
    uncovered_points: v.optional(v.number()),
    usage_deduction_outcome_unknown: v.optional(v.boolean()),
    usage_deduction_failed: v.optional(v.boolean()),
    usage_deduction_failure_reason: v.optional(
      usageDeductionFailureReasonValidator,
    ),
    model_cost_dollars: v.optional(v.number()),
    non_model_cost_dollars: v.optional(v.number()),
    cost_source: v.optional(
      v.union(
        v.literal("provider"),
        v.literal("hybrid"),
        v.literal("token_estimate"),
        v.literal("raw_token_estimate"),
      ),
    ),
    max_mode: v.optional(v.boolean()),
    byok: v.optional(v.boolean()),
    // Absent on historical rows and older writers; never backfilled.
    model_selection: v.optional(usageModelSelectionValidator),
  })
    .index("by_usage_settlement_id", ["usage_settlement_id"])
    .index("by_user", ["user_id"])
    .index("by_user_and_model", ["user_id", "model"])
    .index("by_org", ["organization_id"]),

  // Durable revenue ledger for unit economics reporting. Revenue is stored as
  // gross/net dollars because usage costs are sub-cent dollar values already.
  revenue_events: defineTable({
    entity_type: v.union(v.literal("user"), v.literal("organization")),
    entity_id: v.string(),
    user_id: v.optional(v.string()),
    organization_id: v.optional(v.string()),
    source: v.union(
      v.literal("subscription"),
      v.literal("extra_usage"),
      v.literal("team_extra_usage"),
      v.literal("manual_adjustment"),
    ),
    source_event_id: v.string(),
    idempotency_key: v.string(),
    gross_revenue_dollars: v.number(),
    net_revenue_dollars: v.number(),
    // Normalized monthly recurring revenue for subscription invoices. Raw
    // cash collected remains in gross/net revenue.
    mrr_dollars: v.optional(v.number()),
    currency: v.string(),
    occurred_at: v.number(),
    attribution_strategy: v.union(
      v.literal("direct"),
      v.literal("split_evenly"),
      v.literal("organization_pool"),
    ),
    stripe_customer_id: v.optional(v.string()),
    stripe_subscription_id: v.optional(v.string()),
    stripe_invoice_id: v.optional(v.string()),
    stripe_checkout_session_id: v.optional(v.string()),
    stripe_payment_intent_id: v.optional(v.string()),
    stripe_price_id: v.optional(v.string()),
    plan: v.optional(v.string()),
    quantity: v.optional(v.number()),
    user_count: v.optional(v.number()),
    description: v.optional(v.string()),
    created_at: v.number(),
  })
    .index("by_idempotency_key", ["idempotency_key"])
    .index("by_entity_occurred", ["entity_type", "entity_id", "occurred_at"])
    .index("by_user_occurred", ["user_id", "occurred_at"])
    .index("by_org_occurred", ["organization_id", "occurred_at"])
    .index("by_source_event", ["source", "source_event_id"])
    .index("by_source_and_occurred_at", ["source", "occurred_at"]),

  // Append-only paid-start ledger for funnel health. One row is recorded per
  // new paid account/subscription; user and seat counts are separate fields so
  // team starts do not silently inflate account conversion volume.
  paid_start_events: defineTable({
    entity_type: v.union(v.literal("user"), v.literal("organization")),
    entity_id: v.string(),
    user_id: v.optional(v.string()),
    organization_id: v.optional(v.string()),
    source_event_id: v.string(),
    idempotency_key: v.string(),
    occurred_at: v.number(),
    day: v.string(),
    conversion_type: v.union(
      v.literal("free_to_paid"),
      v.literal("paid_subscription_start"),
    ),
    tier: v.union(
      v.literal("pro"),
      v.literal("pro-plus"),
      v.literal("ultra"),
      v.literal("team"),
    ),
    plan: v.optional(v.string()),
    paid_account_start_count: v.number(),
    paid_user_start_count: v.number(),
    paid_seat_count: v.number(),
    billing_interval: v.optional(
      v.union(
        v.literal("day"),
        v.literal("week"),
        v.literal("month"),
        v.literal("year"),
      ),
    ),
    billing_interval_count: v.optional(v.number()),
    quantity: v.optional(v.number()),
    user_count: v.optional(v.number()),
    stripe_customer_id: v.optional(v.string()),
    stripe_subscription_id: v.optional(v.string()),
    stripe_invoice_id: v.optional(v.string()),
    stripe_price_id: v.optional(v.string()),
    billing_period_end: v.optional(v.number()),
    created_at: v.number(),
  })
    .index("by_idempotency_key", ["idempotency_key"])
    .index("by_entity_type_and_entity_id_and_occurred_at", [
      "entity_type",
      "entity_id",
      "occurred_at",
    ])
    .index("by_entity_day", ["entity_type", "entity_id", "day"])
    .index("by_day", ["day"])
    .index("by_user_day", ["user_id", "day"])
    .index("by_org_day", ["organization_id", "day"])
    .index("by_tier_day", ["tier", "day"])
    .index("by_source_event", ["source_event_id"]),

  // Compact daily paid-start mix for dashboarding/PostHog warehouse sync.
  // Counts only; join to revenue_events only when explicitly analyzing money.
  paid_start_mix_daily: defineTable({
    day: v.string(),
    tier: v.union(
      v.literal("pro"),
      v.literal("pro-plus"),
      v.literal("ultra"),
      v.literal("team"),
    ),
    plan: v.string(),
    billing_interval: v.union(
      v.literal("day"),
      v.literal("week"),
      v.literal("month"),
      v.literal("year"),
      v.literal("unknown"),
    ),
    paid_account_start_count: v.number(),
    paid_user_start_count: v.number(),
    paid_seat_count: v.number(),
    updated_at: v.number(),
  })
    .index("by_segment", ["day", "tier", "billing_interval", "plan"])
    .index("by_day", ["day"])
    .index("by_tier_day", ["tier", "day"])
    .index("by_interval_day", ["billing_interval", "day"])
    .index("by_tier_interval_day", ["tier", "billing_interval", "day"]),

  // Compact daily rows intended for dashboarding and PostHog warehouse sync.
  // Query either entity_type=user for per-user profitability or
  // entity_type=organization for team pool/subscription reporting.
  unit_economics_daily: defineTable({
    entity_type: v.union(v.literal("user"), v.literal("organization")),
    entity_id: v.string(),
    user_id: v.optional(v.string()),
    organization_id: v.optional(v.string()),
    day: v.string(),
    gross_revenue_dollars: v.number(),
    net_revenue_dollars: v.number(),
    mrr_dollars: v.optional(v.number()),
    model_cost_dollars: v.number(),
    non_model_cost_dollars: v.number(),
    total_cost_dollars: v.number(),
    gross_profit_dollars: v.number(),
    included_usage_cost_dollars: v.number(),
    included_usage_value_dollars: v.optional(v.number()),
    extra_usage_cost_dollars: v.number(),
    usage_request_count: v.number(),
    revenue_event_count: v.number(),
    input_tokens: v.number(),
    output_tokens: v.number(),
    cache_read_tokens: v.number(),
    cache_write_tokens: v.number(),
    total_tokens: v.number(),
    updated_at: v.number(),
  })
    .index("by_entity_day", ["entity_type", "entity_id", "day"])
    .index("by_day", ["day"])
    .index("by_type_day", ["entity_type", "day"])
    .index("by_user_day", ["user_id", "day"])
    .index("by_org_day", ["organization_id", "day"]),

  // Day-grain Team Extra Usage revenue for PostHog warehouse sync. Team
  // top-ups are recorded only at organization grain, so user-grain
  // unit_economics_daily excludes them. Each row is recomputed from every
  // canonical revenue_events receipt for its UTC day; a missing day is unknown,
  // not zero. No account or payment identifiers are stored here.
  team_extra_usage_revenue_daily: defineTable({
    day: v.string(),
    net_revenue_dollars: v.number(),
    revenue_event_count: v.number(),
    updated_at: v.number(),
  }).index("by_day", ["day"]),

  // Shared infrastructure charges and provider usage. This remains separate
  // from user economics so platform overhead is never allocated or counted
  // more than once by accident.
  platform_costs_daily: defineTable({
    vendor: v.union(
      v.literal("aws"),
      v.literal("vercel"),
      v.literal("convex"),
      v.literal("posthog"),
      v.literal("workos"),
      v.literal("upstash"),
    ),
    entity_id: v.string(),
    day: v.string(),
    service_name: v.string(),
    service_category: v.string(),
    charge_category: v.optional(v.string()),
    billing_currency: v.optional(v.string()),
    cost_status: v.union(
      v.literal("billed"),
      v.literal("estimated"),
      v.literal("metered"),
    ),
    billed_cost_dollars: v.optional(v.number()),
    effective_cost_dollars: v.optional(v.number()),
    recognized_cost_dollars: v.number(),
    gross_profit_impact_dollars: v.number(),
    usage_quantity: v.optional(v.number()),
    usage_unit: v.optional(v.string()),
    source_period_start: v.string(),
    source_period_end: v.string(),
    source_observed_at: v.number(),
    source_charge_count: v.optional(v.number()),
    cost_basis: v.optional(
      v.union(
        v.literal("provider_daily_spend"),
        v.literal("billing_period_allocation"),
      ),
    ),
    billing_reference: v.optional(v.string()),
    updated_at: v.number(),
  })
    .index("by_day", ["day"])
    .index("by_vendor_day", ["vendor", "day"]),

  // Restricted, privacy-safe product research. Raw messages are read only by
  // the service-keyed analysis task and are never stored in these tables.
  research_runs: defineTable({
    analysis_id: v.string(),
    linear_issue_id: v.optional(v.string()),
    question: v.string(),
    cohort_label: v.string(),
    requested_by: v.string(),
    // Optional for compatibility with v1 audit rows. New runs always write
    // bounded provenance without storing the source query or request payload.
    cohort_source: v.optional(v.literal("posthog")),
    posthog_project_id: v.optional(v.number()),
    cohort_selected_at: v.optional(v.number()),
    selection_query_fingerprint: v.optional(v.string()),
    selection_limitations: v.optional(v.array(v.string())),
    sampling_mode: v.optional(
      v.union(v.literal("representative"), v.literal("pre_event")),
    ),
    evidence_window_days: v.optional(v.number()),
    cohort_size: v.number(),
    max_chats_per_user: v.number(),
    model: v.string(),
    reasoning_enabled: v.boolean(),
    reasoning_effort: v.optional(v.literal("low")),
    status: researchRunStatusValidator,
    profiles_completed: v.number(),
    profiles_failed: v.number(),
    input_tokens: v.optional(v.number()),
    output_tokens: v.optional(v.number()),
    cost_dollars: v.optional(v.number()),
    error: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
    completed_at: v.optional(v.number()),
  })
    .index("by_analysis_id", ["analysis_id"])
    .index("by_created_at", ["created_at"]),

  research_run_members: defineTable({
    analysis_id: v.string(),
    user_id: v.string(),
    pseudonym: v.string(),
    evidence_anchor_at: v.optional(v.number()),
    comparison_group_label: v.optional(v.string()),
    created_at: v.number(),
  })
    .index("by_analysis_and_user", ["analysis_id", "user_id"])
    .index("by_user_id", ["user_id"]),

  research_user_profiles: defineTable({
    analysis_id: v.string(),
    user_id: v.string(),
    pseudonym: v.string(),
    profile: researchUserProfileValidator,
    coverage: researchCoverageValidator,
    model: v.string(),
    prompt_version: v.string(),
    input_tokens: v.optional(v.number()),
    output_tokens: v.optional(v.number()),
    cost_dollars: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_analysis_and_user", ["analysis_id", "user_id"])
    .index("by_user_id", ["user_id"]),

  research_reports: defineTable({
    analysis_id: v.string(),
    report: researchCohortReportValidator,
    model: v.string(),
    prompt_version: v.string(),
    input_tokens: v.optional(v.number()),
    output_tokens: v.optional(v.number()),
    cost_dollars: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  }).index("by_analysis_id", ["analysis_id"]),

  // Durable child-agent state. Sensitive objectives and validation artifacts
  // stay here instead of Trigger metadata or analytics properties.
  subagent_runs: defineTable({
    subagent_id: v.string(),
    user_id: v.string(),
    organization_id: v.optional(v.string()),
    chat_id: v.string(),
    parent_message_id: v.string(),
    parent_tool_call_id: v.string(),
    parent_trigger_run_id: v.string(),
    trigger_run_id: v.optional(v.string()),
    profile: v.union(
      v.literal("general"),
      v.literal("security_task"),
      v.literal("security_validation"),
    ),
    depth: v.number(),
    status: subagentStatusValidator,
    name: v.optional(v.string()),
    objective: v.string(),
    success_criteria: v.optional(v.array(v.string())),
    inherit_context: v.optional(v.boolean()),
    skills: v.optional(v.array(v.string())),
    capability_bundles: v.optional(v.array(v.string())),
    task_complexity: v.optional(v.string()),
    expected_duration_minutes: v.optional(v.number()),
    output_kind: v.optional(v.string()),
    continuation_count: v.optional(v.number()),
    continuation_prompt: v.optional(v.string()),
    candidate: v.optional(
      v.object({
        title: v.string(),
        affected_asset: v.string(),
        weakness_class: v.string(),
        claimed_impact: v.string(),
        reproduction_hint: v.optional(v.string()),
      }),
    ),
    candidate_fingerprint: v.string(),
    // Set when this run is an independent check of a saved finding. Only an
    // automatic check has a key; the keys count toward this run's limit.
    finding_check: v.optional(
      v.object({ finding_id: v.string(), key: v.optional(v.string()) }),
    ),
    context_refs: v.array(v.any()),
    sandbox_preference: v.optional(v.string()),
    sandbox_identity: v.optional(v.string()),
    permission_mode: v.optional(v.string()),
    approval_session_id: v.optional(v.string()),
    auto_review_rollout_phase: v.optional(
      v.union(v.literal("shadow"), v.literal("enforce")),
    ),
    auto_review_authorization_context: v.optional(
      agentAutoReviewAuthorizationContextValidator,
    ),
    auto_review_conversation_context: v.optional(
      agentAutoReviewConversationContextValidator,
    ),
    // Length of the part of the text above that was written before this run.
    // The rest is also in `agent_steers`, where a review reads it live. Absent
    // when an older backend created the row and may have missed some of it.
    auto_review_history_chars: v.optional(v.number()),
    selected_model: v.optional(v.string()),
    selected_model_override: v.optional(v.string()),
    // Optional only for rows queued before billing classification was stored.
    // The worker fails those legacy rows closed before any provider request.
    billing_policy: v.optional(
      v.union(v.literal("included_or_extra"), v.literal("extra_only")),
    ),
    subscription: v.union(
      v.literal("free"),
      v.literal("pro"),
      v.literal("pro-plus"),
      v.literal("ultra"),
      v.literal("team"),
    ),
    free_quota_subject: v.optional(v.string()),
    user_location: v.optional(v.any()),
    summary: v.optional(v.string()),
    verdict: v.optional(subagentVerdictValidator),
    confidence: v.optional(validationConfidenceValidator),
    structured_result: v.optional(v.any()),
    failure_code: v.optional(v.string()),
    failure_reason: v.optional(v.string()),
    cancel_reason: v.optional(v.string()),
    cost_limit_dollars: v.number(),
    budget_cost_dollars: v.optional(v.number()),
    cost_dollars: v.optional(v.number()),
    step_count: v.optional(v.number()),
    provider_retry_count: v.optional(v.number()),
    result_recovery_count: v.optional(v.number()),
    parent_delivery_claim_id: v.optional(v.string()),
    parent_delivery_claimed_at: v.optional(v.number()),
    parent_delivery_claim_expires_at: v.optional(v.number()),
    parent_result_injected_at: v.optional(v.number()),
    parent_result_consumed_at: v.optional(v.number()),
    // Compatibility field for existing dashboards. New code writes it only
    // after a parent model step has consumed the result.
    parent_notified_at: v.optional(v.number()),
    created_at: v.number(),
    started_at: v.optional(v.number()),
    completed_at: v.optional(v.number()),
    updated_at: v.number(),
  })
    .index("by_subagent_id", ["subagent_id"])
    .index("by_chat_id", ["chat_id"])
    .index("by_user_id", ["user_id"])
    .index("by_chat_and_status", ["chat_id", "status"])
    .index("by_user_and_status", ["user_id", "status"])
    .index("by_chat_status_and_cancel_reason", [
      "chat_id",
      "status",
      "cancel_reason",
    ])
    .index("by_user_status_and_cancel_reason", [
      "user_id",
      "status",
      "cancel_reason",
    ])
    .index("by_parent_run_and_tool_call", [
      "parent_trigger_run_id",
      "parent_tool_call_id",
    ])
    .index("by_user_chat_and_parent_run", [
      "user_id",
      "chat_id",
      "parent_trigger_run_id",
    ])
    .index("by_user_and_chat", ["user_id", "chat_id"])
    .index("by_parent_run", ["parent_trigger_run_id"])
    .index("by_user_and_parent_message", ["user_id", "parent_message_id"])
    .index("by_user_chat_and_candidate", [
      "user_id",
      "chat_id",
      "candidate_fingerprint",
    ]),

  subagent_messages: defineTable({
    subagent_id: v.string(),
    user_id: v.string(),
    sequence: v.number(),
    role: v.union(
      v.literal("user"),
      v.literal("assistant"),
      v.literal("system"),
    ),
    parts: v.array(v.any()),
    feedback_type: v.optional(
      v.union(v.literal("positive"), v.literal("negative")),
    ),
    feedback_details: v.optional(v.string()),
    message_source: v.optional(v.literal("parent_update")),
    external_message_id: v.optional(v.string()),
    parent_tool_call_id: v.optional(v.string()),
    message_type: v.optional(
      v.union(
        v.literal("query"),
        v.literal("instruction"),
        v.literal("information"),
      ),
    ),
    priority: v.optional(
      v.union(
        v.literal("low"),
        v.literal("normal"),
        v.literal("high"),
        v.literal("urgent"),
      ),
    ),
    delivery_status: v.optional(
      v.union(v.literal("pending"), v.literal("consumed")),
    ),
    consumed_at: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_subagent_and_sequence", ["subagent_id", "sequence"])
    .index("by_subagent_and_created_at", ["subagent_id", "created_at"])
    .index("by_subagent_and_delivery_status", [
      "subagent_id",
      "delivery_status",
    ])
    .index("by_subagent_and_external_message_id", [
      "subagent_id",
      "external_message_id",
    ])
    .index("by_user_id", ["user_id"]),

  subagent_events: defineTable({
    subagent_id: v.string(),
    user_id: v.string(),
    parent_trigger_run_id: v.string(),
    event_type: v.union(
      v.literal("progress"),
      v.literal("question"),
      v.literal("blocker"),
      v.literal("artifact"),
      v.literal("result"),
    ),
    message: v.string(),
    refs: v.array(v.string()),
    consumed_at: v.optional(v.number()),
    created_at: v.number(),
  })
    .index("by_subagent", ["subagent_id"])
    .index("by_user_id", ["user_id"])
    .index("by_parent_run", ["parent_trigger_run_id"])
    .index("by_parent_run_and_consumed_at", [
      "parent_trigger_run_id",
      "consumed_at",
    ]),

  subagent_work_items: defineTable({
    // Legacy checkpoint data remains readable until existing rows are migrated.
    objective_checkpoint: v.optional(v.string()),
    subagent_id: v.string(),
    user_id: v.string(),
    parent_trigger_run_id: v.string(),
    owner: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("in_progress"),
      v.literal("blocked"),
      v.literal("completed"),
    ),
    // Free-form dependency notes reported by the child.
    dependencies: v.array(v.string()),
    // Sibling subagent IDs declared by the parent at delegation. Absent on
    // legacy rows; unresolved references are kept so they surface as missing.
    dependency_ids: v.optional(v.array(v.string())),
    refs: v.array(v.string()),
    claims: v.array(v.object({ claim: v.string(), provenance: v.string() })),
    assessed_scope: v.array(v.string()),
    unassessed_scope: v.array(v.string()),
    artifacts: v.array(
      v.object({
        path: v.string(),
        description: v.optional(v.string()),
      }),
    ),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_subagent", ["subagent_id"])
    .index("by_user_id", ["user_id"])
    .index("by_parent_run", ["parent_trigger_run_id"]),

  // Webhook idempotency (prevents double-crediting on Stripe retries)
  // Follow-ups sent while an Agent run is working, waiting for that run's next
  // model step. Saving a response that shows a steer settles it as saved;
  // after the run, the client withdraws any open row back to its queue.
  // Settled rows are short-lived tombstones, removed with the chat too.
  agent_steers: defineTable({
    id: v.string(),
    chat_id: v.string(),
    user_id: v.string(),
    run_id: v.string(),
    text: v.string(),
    created_at: v.number(),
    /** Browser send time; orders a restored steer among queued messages. */
    sent_at: v.optional(v.number()),
    /** Set when the run reads it. */
    claimed_at: v.optional(v.number()),
    /** Settled: a saved response shows it, or it was not sent as a steer
     * (`recordRunUserWords`). Kept briefly as a tombstone. */
    saved_at: v.optional(v.number()),
    /** Settled: returned to the client's queue; later saves drop it. */
    withdrawn_at: v.optional(v.number()),
    /** Set with either settlement; open steers have none, so indexes find
     * them directly instead of filtering past tombstones. */
    settled_at: v.optional(v.number()),
    /** Held by a user edit (`changePending`): no run reads it and nothing
     * moves it until that edit saves, cancels or removes it. */
    edit_id: v.optional(v.string()),
    /** Set when a user edit last changed the text. */
    edited_at: v.optional(v.number()),
  })
    .index("by_steer_id", ["id"])
    .index("by_chat_id", ["chat_id"])
    .index("by_chat_and_settled", ["chat_id", "settled_at"])
    .index("by_run_and_settled", ["run_id", "settled_at"]),

  /**
   * One row per Desktop Agent run that stopped because its computer left
   * (HAC-275). It records whether that stop may continue automatically once,
   * when the same Desktop session comes back, and what happened. The stopped
   * run's ID is the idempotency key: only one caller can move a row out of
   * `awaiting_return`, so a stop starts at most one continuation.
   */
  agent_local_auto_continues: defineTable({
    stopped_run_id: v.string(),
    chat_id: v.string(),
    user_id: v.string(),
    state: localAutoContinueStateValidator,
    reason: v.optional(localAutoContinueReasonValidator),
    stop_reason: v.optional(v.string()),
    stopped_at: v.number(),
    /** The chat's last_run_finished_at for the stopped run; a later one means a newer run. */
    chat_finished_at: v.optional(v.number()),
    connection_id: v.optional(v.string()),
    environment_id: v.optional(v.string()),
    native_launch_id: v.optional(v.string()),
    native_page_generation: v.optional(v.number()),
    /**
     * The stopped run's own connection's sign-in session binding, copied
     * from that connection only. Server-only. Without it, the stop can only
     * be resumed manually.
     */
    auth_session_binding: v.optional(v.string()),
    /** The exact ready connection, of that same session, that claimed it. */
    claimed_connection_id: v.optional(v.string()),
    /** The stopped run's settings, reused by the continuation. */
    sandbox_preference: v.optional(v.string()),
    agent_permission_mode: v.optional(v.string()),
    selected_model: v.optional(v.string()),
    /** Legacy: set only on rows from the HAC-275 experiment. */
    variant: v.optional(v.union(v.literal("control"), v.literal("test"))),
    returned_at: v.optional(v.number()),
    claimed_at: v.optional(v.number()),
    continued_run_id: v.optional(v.string()),
    settled_at: v.optional(v.number()),
  })
    .index("by_stopped_run_id", ["stopped_run_id"])
    .index("by_chat_and_stopped_at", ["chat_id", "stopped_at"])
    // The continuation behind a chat's active run, however old its stop.
    .index("by_continued_run_id", ["continued_run_id"])
    // A returning computer reads only its own recent waiting stops.
    .index("by_user_environment_state_stopped_at", [
      "user_id",
      "environment_id",
      "state",
      "stopped_at",
    ])
    .index("by_user_environment_session_state_stopped_at", [
      "user_id",
      "environment_id",
      "auth_session_binding",
      "state",
      "stopped_at",
    ]),

  /**
   * The latest Stop or environment switch in a chat that may hold a stopped
   * Desktop run (HAC-275). Both live only on the client, so this row is their
   * durable record: no run created before `blocked_at` continues
   * automatically, whether its stop was recorded before or after the action.
   */
  agent_local_auto_continue_blocks: defineTable({
    chat_id: v.string(),
    user_id: v.string(),
    reason: v.union(v.literal("user_stop"), v.literal("environment_switched")),
    blocked_at: v.number(),
    /** The client's ID for that action; its retries keep `blocked_at`. */
    action_id: v.optional(v.string()),
  })
    .index("by_chat_id", ["chat_id"])
    // Account deletion removes a user's rows.
    .index("by_user_id", ["user_id"]),

  /**
   * Follow-ups waiting for an Agent run to finish, for accounts with mid-run
   * steering. Kept on the server so a reload or another device still shows
   * them. The browser that queued a message sends it; saving the user message
   * with the same ID deletes the row in that transaction.
   */
  queued_messages: defineTable({
    /** Client-generated; becomes the user message ID when sent. */
    id: v.string(),
    chat_id: v.string(),
    user_id: v.string(),
    text: v.string(),
    /** File parts without URLs or local paths. */
    files: v.optional(v.array(v.any())),
    /** Browser time it was first sent or queued; orders the queue. */
    sent_at: v.number(),
    /** A steer the Agent never read, returned here after its run ended. */
    from_steer: v.optional(v.boolean()),
    created_at: v.number(),
    /** Set while the server sends it after the run that claimed it. */
    dispatch_claimed_at: v.optional(v.number()),
    dispatch_run_id: v.optional(v.string()),
    /** Held by a user edit (`agentSteers.changePending`): never sent while set. */
    edit_id: v.optional(v.string()),
  })
    .index("by_queued_id", ["id"])
    .index("by_chat_and_sent", ["chat_id", "sent_at"]),

  /**
   * The Agent settings a user last chose while queuing, steering or changing
   * them. A server send of a queued message runs with these, never with the
   * finished run's, and only when they allow unattended work.
   */
  agent_queue_settings: defineTable({
    user_id: v.string(),
    settings: queuedMessageSettingsValidator,
    updated_at: v.number(),
  }).index("by_user_id", ["user_id"]),

  processed_webhooks: defineTable({
    event_id: v.string(),
    // Fraud source IDs let support resolution fence an in-flight delivery.
    source_id: v.optional(v.string()),
    processed_at: v.number(),
    // State-machine fields for atomic claim/handled/finalize. Optional for
    // backwards compatibility — legacy rows (no status) are treated as
    // completed since they were inserted under the old "mark on entry"
    // semantics for events whose lifecycle has already concluded.
    status: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("cleanup_started"),
        v.literal("review_required"),
        v.literal("handled"),
        v.literal("completed"),
      ),
    ),
    claimed_at: v.optional(v.number()),
    claim_token: v.optional(v.string()),
    review_reason: v.optional(v.string()),
    review_customer_id: v.optional(v.string()),
    review_resolution: v.optional(v.string()),
    reviewed_by: v.optional(v.string()),
    reviewed_at: v.optional(v.number()),
  })
    .index("by_event_id", ["event_id"])
    .index("by_status", ["status"])
    .index("by_status_and_processed_at", ["status", "processed_at"])
    .index("by_review_customer_id_and_status", ["review_customer_id", "status"])
    .index("by_source_id_and_status", ["source_id", "status"])
    .index("by_source_status_event_id", ["source_id", "status", "event_id"]),

  // Durable idempotency records for user-visible checkout session confirms.
  // Unlike webhook retry deduplication, these keys must not be time-purged
  // because a paid Checkout Session ID can be replayed by the purchaser.
  processed_checkout_sessions: defineTable({
    session_key: v.string(),
    processed_at: v.number(),
  }).index("by_session_key", ["session_key"]),
});

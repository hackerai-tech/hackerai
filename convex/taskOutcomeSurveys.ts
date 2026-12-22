import { v, ConvexError } from "convex/values";
import { MAX_GROK_46_KEY } from "../lib/experiments/max-grok-46";
import {
  MAX_ERGO_KEY,
  MAX_ERGO_MODEL_KEY,
} from "../lib/experiments/max-ergo-keys";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "../lib/ai/grok-bedrock";
import { DEEPSEEK_FLASH_LATEST_MODEL_KEY } from "../lib/experiments/paid-deepseek-1017";
import { paginationOptsValidator } from "convex/server";
import { type MutationCtx, mutation, query } from "./lib/serviceFunctions";
import type { QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { validateServiceKey } from "./lib/utils";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import {
  experimentTaskOutcomeContext,
  contextTaskOutcomeContext,
  taskOutcomeAnswer,
  taskOutcomeContext,
  taskOutcomeDocument,
  taskOutcomeReason,
} from "./taskOutcomeValidators";
import {
  NEW_PAID_SURVEY_WINDOW_MS,
  PAID_TASK_OUTCOME_ANSWERS,
  TASK_OUTCOME_COOLDOWN_MS,
  TASK_OUTCOME_EXPIRY_MS,
  reasonsForAnswer,
  experimentTaskOutcomePhase,
  PRO_THREE_STEPS_TASK_OUTCOME_PHASE,
} from "../lib/feedback/task-outcome";
import {
  ABLITERATED_MAX_EXPERIMENT_KEY,
  ABLITERATED_PAID_MODERATED_DEFAULT_KEY,
} from "../lib/experiments/abliteration-keys";
import {
  AGENT_CONTEXT_FEEDBACK_HISTORY_LIMIT,
  AGENT_CONTEXT_FEEDBACK_MIN_CHARS,
  AGENT_CONTEXT_FEEDBACK_CLIENT_VERSION,
  contextFeedbackSourceChars,
} from "../lib/feedback/agent-context";

// One transaction owns request deduplication and the cooldown across cohorts.
async function canReserve(
  ctx: MutationCtx,
  args: { user_id: string; chat_id: string; request_id: string },
  now: number,
) {
  if (await isUserDeletionFenced(ctx.db, args.user_id)) return false;
  const chat = await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q) => q.eq("id", args.chat_id))
    .unique();
  if (!chat || chat.user_id !== args.user_id) return false;
  const existing = await ctx.db
    .query("task_outcome_surveys")
    .withIndex("by_request_id", (q) => q.eq("request_id", args.request_id))
    .unique();
  if (existing) return false;
  const previous = await ctx.db
    .query("task_outcome_surveys")
    .withIndex("by_user_id_and_last_interaction_at", (q) =>
      q.eq("user_id", args.user_id),
    )
    .order("desc")
    .first();
  if (previous && now - previous.last_interaction_at < TASK_OUTCOME_COOLDOWN_MS)
    return false;
  return true;
}

export const reserveContext = mutation({
  args: {
    serviceKey: v.string(),
    user_id: v.string(),
    ...contextTaskOutcomeContext,
  },
  returns: v.union(taskOutcomeDocument, v.null()),
  handler: async (ctx, { serviceKey, ...args }) => {
    validateServiceKey(serviceKey);
    if (
      !["pro", "pro-plus", "ultra", "team"].includes(args.subscription_tier) ||
      args.message_id !== args.request_id ||
      !args.trigger_run_id ||
      (args.selected_model_override === "hackerai-max"
        ? args.experiment_key !== "agent_model_context_v1"
        : args.experiment_key !== "agent_pro_context_v1")
    )
      return null;
    const now = Date.now();
    if (!(await canReserve(ctx, args, now))) return null;
    const enrolled = await ctx.db
      .query("task_outcome_surveys")
      .withIndex("by_user_id_and_experiment_key_and_feedback_phase", (q) =>
        q
          .eq("user_id", args.user_id)
          .eq("experiment_key", args.experiment_key)
          .eq("feedback_phase", args.feedback_phase),
      )
      .first();
    if (enrolled) return null;
    // Read the same bounded original rows for both variants, before history
    // loading/compaction and generation. No success or compaction requirement.
    const history = await ctx.db
      .query("messages")
      .withIndex("by_chat_id", (q) => q.eq("chat_id", args.chat_id))
      .order("desc")
      .take(AGENT_CONTEXT_FEEDBACK_HISTORY_LIMIT);
    const chars = contextFeedbackSourceChars(
      history,
      args.user_id,
      args.message_id,
    );
    if (chars < AGENT_CONTEXT_FEEDBACK_MIN_CHARS) return null;
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chat_id))
      .unique();
    const id = await ctx.db.insert("task_outcome_surveys", {
      ...args,
      experiment_request_id: args.trigger_run_id,
      source_history_chars: chars,
      source_has_prior_summary: Boolean(chat?.latest_summary_id),
      selected_at: now,
      last_interaction_at: now,
      expires_at: now + TASK_OUTCOME_EXPIRY_MS,
    });
    return await ctx.db.get(id);
  },
});

async function hasContextResult(
  ctx: QueryCtx | MutationCtx,
  row: Doc<"task_outcome_surveys">,
) {
  if (row.survey_kind !== "agent_context") return true;
  const message = await ctx.db
    .query("messages")
    .withIndex("by_message_id", (q) => q.eq("id", row.message_id))
    .unique();
  return Boolean(
    message &&
    message.user_id === row.user_id &&
    message.chat_id === row.chat_id &&
    message.role === "assistant" &&
    !message.is_hidden &&
    message.trigger_run_id === row.trigger_run_id &&
    message.finish_reason &&
    message.parts.some(
      (part) =>
        part?.type === "text" &&
        typeof part.text === "string" &&
        part.text.trim(),
    ),
  );
}

// Durable denominator for internal readouts, including missing capture/view/
// answer events. This endpoint never reads message contents or billing tables.
export const listContextForReadout = query({
  args: {
    serviceKey: v.string(),
    from_at: v.number(),
    to_at: v.number(),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(taskOutcomeDocument),
    isDone: v.boolean(),
    continueCursor: v.string(),
    splitCursor: v.optional(v.union(v.string(), v.null())),
    pageStatus: v.optional(
      v.union(
        v.literal("SplitRecommended"),
        v.literal("SplitRequired"),
        v.null(),
      ),
    ),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (
      !Number.isFinite(args.from_at) ||
      !Number.isFinite(args.to_at) ||
      args.to_at <= args.from_at ||
      args.paginationOpts.numItems < 1 ||
      args.paginationOpts.numItems > 100
    )
      throw new ConvexError("Invalid readout window or page size");
    return await ctx.db
      .query("task_outcome_surveys")
      .withIndex("by_survey_kind_and_selected_at", (q) =>
        q
          .eq("survey_kind", "agent_context")
          .gte("selected_at", args.from_at)
          .lt("selected_at", args.to_at),
      )
      .order("asc")
      .paginate(args.paginationOpts);
  },
});

export const reserveExperiment = mutation({
  args: {
    serviceKey: v.string(),
    user_id: v.string(),
    ...experimentTaskOutcomeContext,
  },
  returns: v.union(taskOutcomeDocument, v.null()),
  handler: async (ctx, { serviceKey, ...args }) => {
    validateServiceKey(serviceKey);
    // Trusted callers already enforce model entitlement, moderation, and input
    // gates. Team participation is per authenticated member, never per payer.
    if (
      !["pro", "pro-plus", "ultra", "team"].includes(args.subscription_tier) ||
      experimentTaskOutcomePhase(args.experiment_key) !== args.feedback_phase ||
      (args.experiment_key === MAX_GROK_46_KEY &&
        (args.mode !== "agent" ||
          args.selected_model_override !== "hackerai-max" ||
          !["model-glm-5.3", DEEPSEEK_FLASH_LATEST_MODEL_KEY].includes(
            args.baseline_model,
          ) ||
          args.assigned_model !==
            (args.experiment_variant === "test"
              ? "model-grok-4.6"
              : args.baseline_model))) ||
      (args.experiment_key === MAX_ERGO_KEY &&
        (args.mode !== "agent" ||
          args.selected_model_override !== "hackerai-max" ||
          args.baseline_model !== GROK_4_6_BEDROCK_MODEL_KEY ||
          ![MAX_ERGO_MODEL_KEY, GROK_4_6_BEDROCK_MODEL_KEY].includes(
            args.assigned_model,
          ) ||
          (args.experiment_variant === "control" &&
            args.assigned_model !== GROK_4_6_BEDROCK_MODEL_KEY))) ||
      (args.experiment_key === ABLITERATED_MAX_EXPERIMENT_KEY &&
        !["hackerai-pro", "hackerai-max"].includes(
          args.selected_model_override,
        )) ||
      (args.experiment_key === ABLITERATED_PAID_MODERATED_DEFAULT_KEY &&
        args.experiment_variant !== "test") ||
      args.experiment_request_id !== args.request_id ||
      args.message_id !== args.request_id
    )
      return null;
    const now = Date.now();
    if (!(await canReserve(ctx, args, now))) return null;
    const enrolled = await ctx.db
      .query("task_outcome_surveys")
      .withIndex("by_user_id_and_experiment_key_and_feedback_phase", (q) =>
        q
          .eq("user_id", args.user_id)
          .eq("experiment_key", args.experiment_key)
          .eq("feedback_phase", args.feedback_phase),
      )
      .first();
    if (enrolled) return null;
    const id = await ctx.db.insert("task_outcome_surveys", {
      ...args,
      selected_at: now,
      last_interaction_at: now,
      expires_at: now + TASK_OUTCOME_EXPIRY_MS,
    });
    return await ctx.db.get(id);
  },
});

// Service-only reservation occurs before model-priced checks or generation. The
// indexed read + insert is atomic, including simultaneous runs on other devices.
export const reserve = mutation({
  args: { serviceKey: v.string(), user_id: v.string(), ...taskOutcomeContext },
  returns: v.union(taskOutcomeDocument, v.null()),
  handler: async (ctx, { serviceKey, ...args }) => {
    validateServiceKey(serviceKey);
    const now = Date.now();
    if (!(await canReserve(ctx, args, now))) return null;
    // Paid cohort enrollment is derived from durable billing evidence inside
    // this transaction, not from browser properties or model assignment.
    if (!["pro", "pro-plus", "ultra"].includes(args.subscription_tier))
      return null;
    const paidStarts = () =>
      ctx.db
        .query("paid_start_events")
        .withIndex("by_entity_type_and_entity_id_and_occurred_at", (q) =>
          q.eq("entity_type", "user").eq("entity_id", args.user_id),
        );
    const first = await paidStarts().order("asc").first();
    if (
      !first ||
      first.organization_id ||
      !["pro", "pro-plus", "ultra"].includes(first.tier) ||
      !first.stripe_subscription_id ||
      !first.stripe_invoice_id ||
      first.occurred_at > now ||
      now - first.occurred_at >= NEW_PAID_SURVEY_WINDOW_MS
    )
      return null;
    const latest = await paidStarts().order("desc").first();
    if (latest?._id !== first._id) return null;
    const payment = await ctx.db
      .query("revenue_events")
      .withIndex("by_idempotency_key", (q) =>
        q.eq(
          "idempotency_key",
          `subscription:${first.stripe_invoice_id}:user:${args.user_id}`,
        ),
      )
      .unique();
    if (
      !payment ||
      payment.source !== "subscription" ||
      payment.gross_revenue_dollars <= 0 ||
      payment.stripe_subscription_id !== first.stripe_subscription_id ||
      payment.entity_type !== "user" ||
      payment.entity_id !== args.user_id ||
      payment.stripe_invoice_id !== first.stripe_invoice_id
    )
      return null;
    const enrolled = await ctx.db
      .query("task_outcome_surveys")
      .withIndex("by_user_id_and_survey_kind", (q) =>
        q.eq("user_id", args.user_id).eq("survey_kind", "new_paid"),
      )
      .first();
    if (enrolled) return null;
    const paidContext = {
      paid_start_event_id: first._id,
      paid_started_at: first.occurred_at,
      stripe_subscription_id: first.stripe_subscription_id,
      paid_start_invoice_id: first.stripe_invoice_id,
      ...(first.billing_period_end !== undefined && {
        baseline_renewal_at: first.billing_period_end,
      }),
      ...(first.billing_interval && {
        billing_interval: first.billing_interval,
      }),
    };
    const id = await ctx.db.insert("task_outcome_surveys", {
      ...args,
      ...paidContext,
      selected_at: now,
      last_interaction_at: now,
      expires_at: now + TASK_OUTCOME_EXPIRY_MS,
    });
    return await ctx.db.get(id);
  },
});

export const linkMessage = mutation({
  args: {
    serviceKey: v.string(),
    user_id: v.string(),
    request_id: v.string(),
    message_id: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await ctx.db
      .query("task_outcome_surveys")
      .withIndex("by_request_id", (q) => q.eq("request_id", args.request_id))
      .unique();
    if (
      row &&
      row.user_id === args.user_id &&
      !row.answered_at &&
      !row.dismissed_at
    )
      await ctx.db.patch(row._id, { message_id: args.message_id });
    return null;
  },
});

export const getForMessage = query({
  args: {
    chat_id: v.string(),
    message_id: v.string(),
    context_feedback_version: v.optional(
      v.literal(AGENT_CONTEXT_FEEDBACK_CLIENT_VERSION),
    ),
  },
  returns: v.union(taskOutcomeDocument, v.null()),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) return null;
    const row = await ctx.db
      .query("task_outcome_surveys")
      .withIndex("by_user_id", (q) => q.eq("user_id", user.subject))
      .order("desc")
      .first();
    if (
      !row ||
      row.chat_id !== args.chat_id ||
      row.expires_at <= Date.now() ||
      row.dismissed_at ||
      row.answered_at
    )
      return null;
    if (
      row.message_id !== args.message_id &&
      !(
        row.shown_at &&
        row.survey_kind === "current_experiment" &&
        row.feedback_phase === PRO_THREE_STEPS_TASK_OUTCOME_PHASE
      )
    )
      return null;
    if (
      row.survey_kind === "agent_context" &&
      args.context_feedback_version !== AGENT_CONTEXT_FEEDBACK_CLIENT_VERSION
    )
      return null;
    if (!(await hasContextResult(ctx, row))) return null;
    return row;
  },
});

export const record = mutation({
  args: {
    id: v.id("task_outcome_surveys"),
    context_feedback_version: v.optional(
      v.literal(AGENT_CONTEXT_FEEDBACK_CLIENT_VERSION),
    ),
    action: v.union(
      v.literal("shown"),
      v.literal("viewed"),
      v.literal("dismissed"),
      v.literal("answered"),
      v.literal("reason"),
    ),
    answer: v.optional(taskOutcomeAnswer),
    reason: v.optional(taskOutcomeReason),
  },
  returns: v.union(taskOutcomeDocument, v.null()),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    const row = await ctx.db.get(args.id);
    if (!user || !row || row.user_id !== user.subject)
      throw new ConvexError("Not authorized");
    if (
      row.survey_kind === "agent_context" &&
      args.context_feedback_version !== AGENT_CONTEXT_FEEDBACK_CLIENT_VERSION
    )
      return null;
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", row.chat_id))
      .unique();
    if (
      !chat ||
      chat.user_id !== user.subject ||
      (await isUserDeletionFenced(ctx.db, user.subject))
    )
      return null;
    if (row.expires_at <= Date.now() || row.dismissed_at) return null;
    const now = Date.now();
    if (args.action === "shown") {
      // Return null on another tab/device's claim, so only one surface asks.
      if (row.shown_at || row.answered_at) return null;
      if (!(await hasContextResult(ctx, row))) return null;
      await ctx.db.patch(row._id, { shown_at: now, last_interaction_at: now });
    } else if (args.action === "viewed") {
      if (!row.shown_at) return null;
      if (row.viewed_at) return row;
      await ctx.db.patch(row._id, { viewed_at: now });
    } else if (args.action === "dismissed") {
      if (!row.shown_at || row.answered_at) return null;
      await ctx.db.patch(row._id, {
        dismissed_at: now,
        last_interaction_at: now,
      });
    } else if (args.action === "answered") {
      if (!row.shown_at || !args.answer) return null;
      if (!(args.answer in PAID_TASK_OUTCOME_ANSWERS)) return null;
      if (row.answer) return row.answer === args.answer ? row : null;
      await ctx.db.patch(row._id, {
        answer: args.answer,
        answered_at: now,
        last_interaction_at: now,
      });
    } else {
      if (
        !row.answer ||
        !args.reason ||
        !reasonsForAnswer(row.answer).includes(args.reason)
      )
        return null;
      if (row.reason) return row.reason === args.reason ? row : null;
      await ctx.db.patch(row._id, { reason: args.reason, reason_at: now });
    }
    return await ctx.db.get(row._id);
  },
});

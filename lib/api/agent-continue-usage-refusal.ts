import "server-only";

// Answers a paid Continue on an empty plan from the start route. The worker
// gives the same refusal, but only after it has booted and loaded the chat.
import { after } from "next/server";
import type { AgentApiEndpoint } from "@/lib/api/agent-endpoints";
import { createChatLogger } from "@/lib/api/chat-logger";
import { capturePaidDailyFreeAllowanceServerEvent } from "@/lib/api/paid-daily-free-allowance-rescue";
import { PAID_FUNNEL_EVENTS } from "@/lib/analytics/paid-funnel";
import { readUserCustomization } from "@/lib/db/actions";
import type { ChatSDKError } from "@/lib/errors";
import { phLogger } from "@/lib/posthog/server";
import {
  findExhaustedPlanError,
  getPaidDailyFreeAllowanceStatus,
  hasPaidDailyFreeAllowanceConsent,
  paidDailyFreeAllowanceStatusToMetadata,
  type PaidDailyFreeAllowanceStatus,
} from "@/lib/rate-limit";
import type {
  ExtraUsageConfig,
  SelectedModel,
  SubscriptionTier,
} from "@/types";

const LOOKUP_TIMEOUT_MS = 1_000;

type ContinueUsageContext = {
  userId: string;
  chatId: string;
  endpoint: AgentApiEndpoint;
  subscription: SubscriptionTier;
  organizationId: string | undefined;
  selectedModel: SelectedModel | undefined;
  extraUsageConfig: ExtraUsageConfig | undefined;
};

type UsageRefusal = {
  error: ChatSDKError;
  allowance: PaidDailyFreeAllowanceStatus;
  /** The user opted in to the daily allowance today and has used it up. */
  allowanceSpent: boolean;
};

async function lookUpRefusal({
  userId,
  subscription,
  organizationId,
  selectedModel,
  extraUsageConfig,
}: ContinueUsageContext): Promise<UsageRefusal | undefined> {
  const error = await findExhaustedPlanError(
    userId,
    subscription,
    extraUsageConfig,
    organizationId,
  );
  if (!error) return undefined;
  // The route's settings read reports a failure as Extra Usage being off.
  // Confirm it is off before refusing someone who may have credits.
  if (
    !extraUsageConfig &&
    subscription !== "team" &&
    (await readUserCustomization({ userId }))?.extra_usage_enabled
  )
    return undefined;

  const allowance = await getPaidDailyFreeAllowanceStatus({
    userId,
    subscription,
    mode: "agent",
    capReason: "monthly_exhausted",
    selectedModel: selectedModel ?? null,
  });
  // An unreadable allowance might still admit the run.
  if (allowance.unavailableReason === "redis_unavailable") return undefined;
  const allowanceSpent = hasPaidDailyFreeAllowanceConsent(allowance);
  // After an opt-in the worker continues on the allowance. Only a spent one is
  // final; a lease held by another run may be free by the time this one starts.
  if (allowanceSpent && allowance.unavailableReason !== "cost_limit_reached")
    return undefined;

  error.metadata = {
    ...error.metadata,
    paidDailyFreeAllowance: paidDailyFreeAllowanceStatusToMetadata(allowance),
  };
  return { error, allowance, allowanceSpent };
}

/** The usage events the worker records for the same refusal. */
function recordRefusal(
  { userId, chatId, endpoint, subscription }: ContinueUsageContext,
  { error, allowance, allowanceSpent }: UsageRefusal,
) {
  try {
    if (allowanceSpent)
      capturePaidDailyFreeAllowanceServerEvent({
        event: PAID_FUNNEL_EVENTS.paidDailyFreeAllowanceBlocked,
        userId,
        subscription,
        mode: "agent",
        chatId,
        endpoint,
        reservation: { allowed: false, status: allowance },
        extra: {
          blocked_reason: allowance.unavailableReason,
          cap_reason: "monthly_exhausted",
        },
      });
    const chatLogger = createChatLogger({ chatId, endpoint });
    chatLogger.setRequestDetails({ mode: "agent", isRegenerate: false });
    chatLogger.setUser({ id: userId, subscription });
    chatLogger.emitChatError(error);
    // Deliver after the response; serverless instances may freeze otherwise.
    after(() => phLogger.flush().catch(() => undefined));
  } catch {
    // Telemetry must never change the refusal.
  }
}

/**
 * The refusal for a Continue the worker is certain to reject for usage, or
 * undefined to start the run. Reads current usage on every request, so added
 * credits or a reset admit the next Continue. A slow or failed lookup starts
 * the run and leaves the decision to the worker.
 */
export async function findContinueUsageRefusal(
  context: ContinueUsageContext,
): Promise<ChatSDKError | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refusal: UsageRefusal | undefined;
  try {
    refusal = await Promise.race([
      lookUpRefusal(context),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), LOOKUP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
  if (!refusal) return undefined;
  recordRefusal(context, refusal);
  return refusal.error;
}

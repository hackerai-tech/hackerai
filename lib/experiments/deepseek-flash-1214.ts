import { AsyncLocalStorage } from "node:async_hooks";
import {
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} from "@/lib/posthog/server";
import {
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1017_CANONICAL_SLUG,
  DEEPSEEK_1214_SLUG,
} from "./paid-deepseek-1017";

export const FLASH_SNAPSHOT_FLAG = "deepseek_flash_1214";

// Utility calls that don't already send a user to OpenRouter must keep that
// identity local. In particular, sealed review jobs must not emit analytics.
const privateUser = new AsyncLocalStorage<string>();
export function withFlashRoutingUser<T>(userId: string, run: () => T): T {
  return privateUser.run(userId, run);
}

export type FlashExposure = {
  variant: "control" | "test";
  startedAt: number;
  firstChunkMs?: number;
};

// Bind a provider dispatch to its own Ask or Agent request. The same request
// may stream many steps, retry, or run alongside another chat for this user.
export const flashChatDispatch = new AsyncLocalStorage<
  (variant: FlashExposure["variant"]) => void
>();

export function recordFlashExposure(
  state: { flashExposure?: FlashExposure },
  userId: string,
  variant: FlashExposure["variant"],
) {
  if (state.flashExposure) return;
  state.flashExposure = { variant, startedAt: Date.now() };
  phLogger.event("$experiment_exposure", {
    userId,
    $feature_flag: FLASH_SNAPSHOT_FLAG,
    $feature_flag_response: variant,
    [`$feature/${FLASH_SNAPSHOT_FLAG}`]: variant,
    $process_person_profile: false,
  });
}

const isBaseline = (slug: unknown) =>
  slug === DEEPSEEK_1017_SLUG || slug === DEEPSEEK_1017_CANONICAL_SLUG;

// Coalesce simultaneous substeps and avoid a flag round trip per tool call.
// Bound both retained IDs and the delay when disabling the experiment.
const decisions = new Map<
  string,
  { expires: number; result: Promise<string | undefined> }
>();
function assignment(userId: string) {
  const cached = decisions.get(userId);
  if (cached && cached.expires > Date.now()) return cached.result;
  if (decisions.size >= 1024) decisions.delete(decisions.keys().next().value!);
  const result = getPostHogFeatureFlagVariantForUser(
    FLASH_SNAPSHOT_FLAG,
    userId,
    {
      sendFeatureFlagEvents: false,
    },
  );
  decisions.set(userId, { expires: Date.now() + 60_000, result });
  return result;
}

/**
 * Expand the logical Flash route after plan, media and recovery filtering.
 * A fallback listing alone is not exposure. Leave provider restrictions,
 * reasoning and the logical registry key intact for either snapshot.
 */
export async function routeFlashSnapshot(body: Record<string, unknown>) {
  const primary = isBaseline(body.model);
  const models = Array.isArray(body.models) ? body.models : [];
  if (!primary && !models.some(isBaseline)) return;
  const localUser = privateUser.getStore();
  const userId = localUser ?? body.user;
  if (typeof userId !== "string" || !userId) return;
  const variant = await assignment(userId);
  if (variant !== "test" && variant !== "control") return;
  let routed = body;
  if (variant === "test") {
    // OpenRouter accepts at most three fallbacks. Reserve adjacent slots
    // for both snapshots, even when Flash was last in a full list.
    const others = models.filter(
      (slug) => !isBaseline(slug) && slug !== DEEPSEEK_1214_SLUG,
    );
    if (primary) {
      routed = {
        ...body,
        model: DEEPSEEK_1214_SLUG,
        models: [DEEPSEEK_1017_SLUG, ...others.slice(0, 2)],
      };
    } else {
      const chain = others.slice(0, 1);
      chain.splice(
        models.findIndex(isBaseline),
        0,
        DEEPSEEK_1214_SLUG,
        DEEPSEEK_1017_SLUG,
      );
      routed = { ...body, models: chain };
    }
  }
  const observe =
    primary && !localUser ? flashChatDispatch.getStore() : undefined;
  return {
    body: routed,
    recordDispatch: observe ? () => observe(variant) : undefined,
  };
}

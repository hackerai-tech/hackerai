import { createHash } from "node:crypto";

const CACHE_SESSION_VERSION = "v1";

/**
 * Builds an opaque, stable provider cache-affinity key for one model route.
 *
 * Keeping the route in the hash lets a chat return to a previously warmed
 * model without pinning unrelated model selections to the same provider.
 * The session prefix lets OpenRouter filter privacy-mode receipts by runtime
 * even when a provider key is shared. The per-call trace ID must stay out of
 * this key or every step would start with cold provider affinity.
 *
 * OpenRouter keeps a session on the provider that served it. `recoveryKey`
 * starts a separate session so a retry can leave an unidentified failing
 * provider; without it the key is unchanged.
 */
export function createOpenRouterCacheSessionId({
  chatId,
  mode,
  requestedModelSlug,
  recoveryKey,
  receiptEnvironment,
}: {
  chatId: string;
  mode: string;
  requestedModelSlug: string;
  recoveryKey?: string;
  receiptEnvironment?: "production" | "preview";
}): string {
  const digest = createHash("sha256")
    .update(
      [
        CACHE_SESSION_VERSION,
        chatId,
        mode,
        requestedModelSlug,
        ...(recoveryKey ? [recoveryKey] : []),
      ].join("\u0000"),
    )
    .digest("base64url");

  const scope =
    mode === "agent" && receiptEnvironment
      ? `${receiptEnvironment}-agent`
      : "cache";
  return `hackerai-${scope}-${CACHE_SESSION_VERSION}-${digest}`;
}

import { createHash } from "node:crypto";
import { createRedisClient } from "../rate-limit/redis";

export const IMMEDIATE_FLAG = "checkout-auth-immediate";
const WINDOW_MS = 60 * 60_000;
export type ImmediateMarker = {
  validUntil: number;
  attempt: string;
  variant: "control" | "test";
};
function key(userId: string) {
  return (
    "checkout-auth-return:v1:" +
    createHash("sha256").update(userId).digest("hex")
  );
}

// The marker is a cheap hint for app returns. It never authorizes a retry.
// Expire relative to the failure, even if Stripe redelivers the webhook.
export async function markImmediateFailure(
  userId: string,
  failedAt: number,
  marker: Omit<ImmediateMarker, "validUntil">,
) {
  const remaining = failedAt + WINDOW_MS - Date.now();
  if (remaining <= 0 || remaining > WINDOW_MS) return false;
  return (
    (await createRedisClient()?.set(
      key(userId),
      { ...marker, validUntil: failedAt + WINDOW_MS },
      { px: remaining },
    )) === "OK"
  );
}

export async function readImmediateMarker(userId: string) {
  const marker = await createRedisClient()?.get<ImmediateMarker>(key(userId));
  if (
    !marker ||
    !Number.isFinite(marker.validUntil) ||
    Date.now() >= marker.validUntil ||
    (marker.variant !== "control" && marker.variant !== "test") ||
    typeof marker.attempt !== "string"
  )
    return null;
  return marker;
}

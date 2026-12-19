import { z } from "zod";
import { createRedisClient } from "@/lib/rate-limit/redis";

// Keep the receipt free of user content, even for callers with extra fields.
// Only the latest totals are retained. Never replay billing from this key.
const id = z.string().min(1).max(256);
const amount = z.number().nonnegative();
const count = z.int().nonnegative();
const checkpoint = z.object({
  settlementId: id,
  sequence: count,
  phase: z.enum(["step", "settled", "canceled"]),
  costDollars: amount,
  modelCostDollars: amount,
  nonModelCostDollars: amount,
  /** The Trigger compute share of nonModelCostDollars, when recorded. */
  triggerRunCostDollars: amount.optional(),
  inputTokens: count,
  outputTokens: count,
  includedPoints: amount,
  extraPoints: amount,
  midRunCount: count,
  admissionOperationId: id.optional(),
});
export type AgentUsageCheckpoint = z.infer<typeof checkpoint>;

const checkpointKey = (runId: string) => `agent_usage_checkpoint:v1:${runId}`;

const CHECKPOINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// A late write must not replace a newer snapshot or a terminal receipt.
// A provider correction may legitimately reduce the total.
const SAVE_CHECKPOINT_SCRIPT = `
local key = KEYS[1]
local sequence = tonumber(ARGV[2])
local current = redis.call("HMGET", key, "settlementId", "sequence", "phase")
if current[1] then
  if current[1] ~= ARGV[1] then return 0 end
  if sequence <= tonumber(current[2]) then return 0 end
  if current[3] ~= "step" then return 0 end
end
redis.call("HSET", key, "settlementId", ARGV[1], "sequence", ARGV[2],
  "phase", ARGV[3], "payload", ARGV[4])
redis.call("PEXPIRE", key, tonumber(ARGV[5]))
return 1
`;

export async function saveAgentUsageCheckpoint(
  runId: string,
  snapshot: AgentUsageCheckpoint,
): Promise<void> {
  const parsed = checkpoint.safeParse(snapshot);
  if (!id.safeParse(runId).success || !parsed.success)
    throw new Error("Invalid Agent usage checkpoint");
  const data = parsed.data;
  const redis = createRedisClient();
  if (!redis) return;
  await redis.eval(
    SAVE_CHECKPOINT_SCRIPT,
    [checkpointKey(runId)],
    [
      data.settlementId,
      String(data.sequence),
      data.phase,
      JSON.stringify(data),
      String(CHECKPOINT_TTL_MS),
    ],
  );
}

/**
 * The latest receipt, or null when none was saved. Undefined when Redis is not
 * configured. A malformed receipt is reported as absent evidence, never as zero.
 */
export async function readAgentUsageCheckpoint(
  runId: string,
): Promise<AgentUsageCheckpoint | null | undefined> {
  if (!id.safeParse(runId).success) throw new Error("Invalid Agent run ID");
  const redis = createRedisClient();
  if (!redis) return undefined;
  const payload = await redis.hget<unknown>(checkpointKey(runId), "payload");
  if (payload == null) return null;
  let value = payload;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const parsed = checkpoint.safeParse(value);
  return parsed.success ? parsed.data : null;
}

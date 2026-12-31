import { z } from "zod";
import { createRedisClient } from "@/lib/rate-limit/redis";
import type { E2BCluster } from "@/lib/ai/tools/utils/e2b-cluster";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import { networkPolicySchema, type NetworkPolicy } from "./policy";
import {
  CLOUD_TASK_NETWORK_MODES,
  MAX_TASK_NETWORK_DESTINATION_LENGTH,
  MAX_TASK_NETWORK_DESTINATIONS,
  taskNetworkPolicyInputSchema,
  type CloudTaskNetworkMode,
  type TaskDestinationKind,
  type TaskNetworkPolicy,
} from "./task-policy";
import type { CloudTaskNetworkExperimentArm } from "./task-flag";

/**
 * Redis-backed state for per-task network permissions (HAC-361).
 *
 * Scoped strictly per chat/task (never modifies workspace settings or carries
 * grants across tasks). Fails closed on unreadable/unavailable Redis state.
 */

export const cloudTaskNetworkChatKey = (chatId: string) =>
  `cloud_task_network:v1:chat:${chatId}`;

export const cloudTaskNetworkPendingKey = (chatId: string) =>
  `cloud_task_network:v1:pending:${chatId}`;

export const cloudTaskNetworkUserChatsKey = (userId: string) =>
  `cloud_task_network:v1:user_chats:${userId}`;

export const cloudTaskNetworkRunSandboxKey = (runId: string) =>
  `cloud_task_network:v1:run:${runId}`;

export const cloudTaskNetworkAssignedKey = (userId: string) =>
  `cloud_task_network:v1:assigned:${userId}`;

export const cloudTaskNetworkDedupeKey = (kind: string, key: string) =>
  `cloud_task_network:v1:dedupe:${kind}:${key}`;

// Chat task policy keys intentionally have NO TTL so an isolated chat's
// selected policy never silently expires and falls back to the shared workspace.
const PENDING_APPROVAL_TTL_SECONDS = 15 * 60;
const RUN_SANDBOX_TTL_SECONDS = 24 * 60 * 60;
const ASSIGNED_TTL_SECONDS = 90 * 24 * 60 * 60;
const DEDUPE_TTL_SECONDS = 24 * 60 * 60;

export type StoredChatTaskNetworkState = {
  userId: string;
  chatId: string;
  taskKey: string;
  policy: TaskNetworkPolicy;
  workspacePolicySnapshot: NetworkPolicy;
  approvedDestinations: string[];
  deniedDestinations: string[];
  explicitSelection: boolean;
  locked: boolean;
  verified: boolean;
  activeSandboxId?: string;
  activeSandboxCluster?: E2BCluster;
  activeSandboxRegion?: TriggerRunRegion;
  updatedAtMs: number;
};

const storedChatStateSchema = z
  .object({
    userId: z.string().min(1),
    chatId: z.string().min(1),
    taskKey: z.string().min(1),
    policy: taskNetworkPolicyInputSchema,
    workspacePolicySnapshot: networkPolicySchema,
    approvedDestinations: z
      .array(z.string().max(MAX_TASK_NETWORK_DESTINATION_LENGTH))
      .max(MAX_TASK_NETWORK_DESTINATIONS),
    deniedDestinations: z
      .array(z.string().max(MAX_TASK_NETWORK_DESTINATION_LENGTH))
      .max(MAX_TASK_NETWORK_DESTINATIONS),
    explicitSelection: z.boolean(),
    locked: z.boolean(),
    verified: z.boolean(),
    activeSandboxId: z.string().min(1).optional(),
    activeSandboxCluster: z.enum(["us", "eu"]).optional(),
    activeSandboxRegion: z
      .enum(["us-east-1", "us-west-2", "eu-central-1"])
      .optional(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();

export type PendingTaskNetworkApproval = {
  requestId: string;
  tokenId: string;
  chatId: string;
  userId: string;
  runId: string;
  taskKey: string;
  destination: string;
  destinationKind: TaskDestinationKind;
  reason: string;
  status: "pending" | "approved" | "denied" | "timed_out" | "canceled";
  createdAtMs: number;
  expiresAtMs: number;
  decidedAtMs?: number;
};

const pendingApprovalSchema = z
  .object({
    requestId: z.string().min(1),
    tokenId: z.string().min(1),
    chatId: z.string().min(1),
    userId: z.string().min(1),
    runId: z.string().min(1),
    taskKey: z.string().min(1),
    destination: z.string().min(1).max(MAX_TASK_NETWORK_DESTINATION_LENGTH),
    destinationKind: z.enum(["hostname", "wildcard", "ipv4", "cidr"]),
    reason: z.string().min(1).max(500),
    status: z.enum(["pending", "approved", "denied", "timed_out", "canceled"]),
    createdAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
    decidedAtMs: z.number().int().nonnegative().optional(),
  })
  .strict();

export type StoredIsolatedTaskRunSandbox = {
  sandboxId: string;
  userId: string;
  chatId: string;
  runId: string;
  taskKey: string;
  cluster: E2BCluster;
  region?: TriggerRunRegion;
  mode: Exclude<CloudTaskNetworkMode, "workspace_default">;
  createdAtMs: number;
};

const storedRunSandboxSchema = z
  .object({
    sandboxId: z.string().min(1),
    userId: z.string().min(1),
    chatId: z.string().min(1),
    runId: z.string().min(1),
    taskKey: z.string().min(1),
    cluster: z.enum(["us", "eu"]),
    region: z.enum(["us-east-1", "us-west-2", "eu-central-1"]).optional(),
    mode: z.enum(
      CLOUD_TASK_NETWORK_MODES.filter(
        (m): m is Exclude<CloudTaskNetworkMode, "workspace_default"> =>
          m !== "workspace_default",
      ) as [
        Exclude<CloudTaskNetworkMode, "workspace_default">,
        ...Exclude<CloudTaskNetworkMode, "workspace_default">[],
      ],
    ),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();

function parseJson(raw: unknown): unknown {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

/** Returns true when a Redis store is configured in this environment. */
export function isTaskNetworkStoreConfigured(): boolean {
  return createRedisClient() !== null;
}

/** Strict reader: throws when Redis is unavailable or stored state is corrupt. */
export async function readChatTaskNetworkStateStrict(
  chatId: string,
): Promise<StoredChatTaskNetworkState | null> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Task network store unavailable");
  const raw = await redis.get<unknown>(cloudTaskNetworkChatKey(chatId));
  if (raw === null) return null;
  const parsed = storedChatStateSchema.safeParse(parseJson(raw));
  if (!parsed.success) {
    throw new Error("Task network state corrupt");
  }
  return parsed.data;
}

export async function saveChatTaskNetworkState(
  state: StoredChatTaskNetworkState,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Task network store unavailable");
  const validated = storedChatStateSchema.parse(state);
  await redis.set(
    cloudTaskNetworkChatKey(validated.chatId),
    JSON.stringify(validated),
  );
  if (typeof redis.sadd === "function") {
    await redis
      .sadd(cloudTaskNetworkUserChatsKey(validated.userId), validated.chatId)
      .catch(() => {});
  }
}

/**
 * Persist initial chat task-network state only if no record exists yet, so
 * concurrent inheritance reads cannot overwrite live sandbox bindings or
 * approval decisions.
 */
export async function saveChatTaskNetworkStateIfAbsent(
  state: StoredChatTaskNetworkState,
): Promise<boolean> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Task network store unavailable");
  const validated = storedChatStateSchema.parse(state);
  const res = await redis.set(
    cloudTaskNetworkChatKey(validated.chatId),
    JSON.stringify(validated),
    { nx: true },
  );
  if (res === "OK" && typeof redis.sadd === "function") {
    await redis
      .sadd(cloudTaskNetworkUserChatsKey(validated.userId), validated.chatId)
      .catch(() => {});
  }
  return res === "OK";
}

/**
 * Atomically add an approved or denied destination to this chat's isolated
 * task state (never leaks to other tasks or workspace settings).
 * Ensures every empty list encodes as a JSON array (`[]`) under Redis Lua cjson.
 */
export async function recordTaskNetworkDecisionInChatState(args: {
  chatId: string;
  userId: string;
  destination: string;
  outcome: "approved" | "denied";
  nowMs?: number;
}): Promise<StoredChatTaskNetworkState | null> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Task network store unavailable");
  const nowMs = args.nowMs ?? Date.now();
  const raw = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then return nil end
     local ok, state = pcall(cjson.decode, raw)
     if not ok or type(state) ~= 'table' or state.userId ~= ARGV[1] then
       return nil
     end
     local function ensure_list(v)
       if type(v) ~= 'table' then return {} end
       return v
     end
     local function encode_array(v)
       if type(v) ~= 'table' or #v == 0 then return '[]' end
       return cjson.encode(v)
     end
     local field = ARGV[3] == 'approved' and 'approvedDestinations' or 'deniedDestinations'
     local list = ensure_list(state[field])
     local exists = false
     for _, item in ipairs(list) do
       if item == ARGV[2] then exists = true break end
     end
     if not exists then
       table.insert(list, ARGV[2])
       table.sort(list)
     end
     state[field] = list
     local updatedAtMs = tonumber(ARGV[4])
     if not updatedAtMs or type(state.policy) ~= 'table' or type(state.workspacePolicySnapshot) ~= 'table' then
       return nil
     end
     local activeField = ''
     if type(state.activeSandboxId) == 'string' and #state.activeSandboxId > 0 then
       activeField = activeField .. ',"activeSandboxId":' .. cjson.encode(state.activeSandboxId)
     end
     if type(state.activeSandboxCluster) == 'string' and #state.activeSandboxCluster > 0 then
       activeField = activeField .. ',"activeSandboxCluster":' .. cjson.encode(state.activeSandboxCluster)
     end
     if type(state.activeSandboxRegion) == 'string' and #state.activeSandboxRegion > 0 then
       activeField = activeField .. ',"activeSandboxRegion":' .. cjson.encode(state.activeSandboxRegion)
     end
     local encoded = '{'
       .. '"userId":' .. cjson.encode(state.userId)
       .. ',"chatId":' .. cjson.encode(state.chatId)
       .. ',"taskKey":' .. cjson.encode(state.taskKey)
       .. ',"policy":{"mode":' .. cjson.encode(state.policy.mode) .. ',"allow":' .. encode_array(state.policy.allow) .. '}'
       .. ',"workspacePolicySnapshot":{"mode":' .. cjson.encode(state.workspacePolicySnapshot.mode) .. ',"allow":' .. encode_array(state.workspacePolicySnapshot.allow) .. '}'
       .. ',"approvedDestinations":' .. encode_array(state.approvedDestinations)
       .. ',"deniedDestinations":' .. encode_array(state.deniedDestinations)
       .. ',"explicitSelection":' .. (state.explicitSelection and 'true' or 'false')
       .. ',"locked":' .. (state.locked and 'true' or 'false')
       .. ',"verified":' .. (state.verified and 'true' or 'false')
       .. activeField
       .. ',"updatedAtMs":' .. string.format('%.0f', updatedAtMs)
       .. '}'
     redis.call('SET', KEYS[1], encoded)
     return encoded`,
    [cloudTaskNetworkChatKey(args.chatId)],
    [args.userId, args.destination, args.outcome, String(nowMs)],
  );
  if (!raw) return null;
  const parsed = storedChatStateSchema.safeParse(parseJson(raw));
  return parsed.success ? parsed.data : null;
}

/**
 * Atomically bind or clear the persisted isolated task sandbox ID (plus its
 * cluster and region) on this chat's task-network record so subsequent turns
 * and post-pause reconnects resume the same chat sandbox without overwriting
 * concurrent approval decisions.
 */
export async function updateChatTaskNetworkActiveSandbox(args: {
  chatId: string;
  userId: string;
  sandboxId: string | null;
  cluster?: E2BCluster;
  region?: TriggerRunRegion;
  verified?: boolean;
  /** When clearing a stale ID, only clear if Redis still holds this exact ID. */
  expectedCurrentSandboxId?: string;
  nowMs?: number;
}): Promise<StoredChatTaskNetworkState | null> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Task network store unavailable");
  const nowMs = args.nowMs ?? Date.now();
  const raw = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then return nil end
     local ok, state = pcall(cjson.decode, raw)
     if not ok or type(state) ~= 'table' or state.userId ~= ARGV[1] then
       return nil
     end
     if ARGV[7] ~= '' and state.activeSandboxId ~= ARGV[7] then
       return nil
     end
     local function encode_array(v)
       if type(v) ~= 'table' or #v == 0 then return '[]' end
       return cjson.encode(v)
     end
     local updatedAtMs = tonumber(ARGV[6])
     if not updatedAtMs or type(state.policy) ~= 'table' or type(state.workspacePolicySnapshot) ~= 'table' then
       return nil
     end
     local verified = state.verified and true or false
     if ARGV[5] == 'true' then verified = true
     elseif ARGV[5] == 'false' then verified = false end
     local activeField = ''
     if ARGV[2] ~= '' then
       activeField = activeField .. ',"activeSandboxId":' .. cjson.encode(ARGV[2])
       if ARGV[3] ~= '' then
         activeField = activeField .. ',"activeSandboxCluster":' .. cjson.encode(ARGV[3])
       end
       if ARGV[4] ~= '' then
         activeField = activeField .. ',"activeSandboxRegion":' .. cjson.encode(ARGV[4])
       end
     end
     local encoded = '{'
       .. '"userId":' .. cjson.encode(state.userId)
       .. ',"chatId":' .. cjson.encode(state.chatId)
       .. ',"taskKey":' .. cjson.encode(state.taskKey)
       .. ',"policy":{"mode":' .. cjson.encode(state.policy.mode) .. ',"allow":' .. encode_array(state.policy.allow) .. '}'
       .. ',"workspacePolicySnapshot":{"mode":' .. cjson.encode(state.workspacePolicySnapshot.mode) .. ',"allow":' .. encode_array(state.workspacePolicySnapshot.allow) .. '}'
       .. ',"approvedDestinations":' .. encode_array(state.approvedDestinations)
       .. ',"deniedDestinations":' .. encode_array(state.deniedDestinations)
       .. ',"explicitSelection":' .. (state.explicitSelection and 'true' or 'false')
       .. ',"locked":' .. (state.locked and 'true' or 'false')
       .. ',"verified":' .. (verified and 'true' or 'false')
       .. activeField
       .. ',"updatedAtMs":' .. string.format('%.0f', updatedAtMs)
       .. '}'
     redis.call('SET', KEYS[1], encoded)
     return encoded`,
    [cloudTaskNetworkChatKey(args.chatId)],
    [
      args.userId,
      args.sandboxId ?? "",
      args.sandboxId ? (args.cluster ?? "") : "",
      args.sandboxId ? (args.region ?? "") : "",
      args.verified === undefined ? "" : String(args.verified),
      String(nowMs),
      args.expectedCurrentSandboxId ?? "",
    ],
  );
  if (!raw) return null;
  const parsed = storedChatStateSchema.safeParse(parseJson(raw));
  return parsed.success ? parsed.data : null;
}

/**
 * Atomically cancel any still-pending Ask approval for this chat (optionally
 * scoped to one runId) when a run stops or a chat is deleted so a late Allow
 * click cannot succeed afterward.
 */
export async function cancelPendingTaskNetworkApprovalForRun(args: {
  chatId: string;
  userId: string;
  runId?: string;
  nowMs?: number;
}): Promise<PendingTaskNetworkApproval | null> {
  const redis = createRedisClient();
  if (!redis) return null;
  const nowMs = args.nowMs ?? Date.now();
  const raw = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then return nil end
     local ok, cur = pcall(cjson.decode, raw)
     if not ok or type(cur) ~= 'table' or cur.userId ~= ARGV[1] or cur.status ~= 'pending' then
       return nil
     end
     if ARGV[2] ~= '' and cur.runId ~= ARGV[2] then
       return nil
     end
     cur.status = 'canceled'
     cur.decidedAtMs = tonumber(ARGV[3])
     local encoded = cjson.encode(cur)
     redis.call('SET', KEYS[1], encoded, 'EX', tonumber(ARGV[4]))
     return encoded`,
    [cloudTaskNetworkPendingKey(args.chatId)],
    [
      args.userId,
      args.runId ?? "",
      String(nowMs),
      String(PENDING_APPROVAL_TTL_SECONDS),
    ],
  );
  if (!raw) return null;
  const parsed = pendingApprovalSchema.safeParse(parseJson(raw));
  return parsed.success ? parsed.data : null;
}

export async function deleteChatTaskNetworkState(
  chatId: string,
  userId?: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  await redis
    .del(cloudTaskNetworkChatKey(chatId), cloudTaskNetworkPendingKey(chatId))
    .catch(() => {});
  if (userId && typeof redis.srem === "function") {
    await redis
      .srem(cloudTaskNetworkUserChatsKey(userId), chatId)
      .catch(() => {});
  }
}

export async function listUserTaskNetworkChatIds(
  userId: string,
): Promise<string[]> {
  const redis = createRedisClient();
  if (!redis || typeof redis.smembers !== "function") return [];
  try {
    const members = await redis.smembers(cloudTaskNetworkUserChatsKey(userId));
    return Array.isArray(members)
      ? members.filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        )
      : [];
  } catch {
    return [];
  }
}

export async function deleteUserTaskNetworkChatsIndex(
  userId: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  await redis.del(cloudTaskNetworkUserChatsKey(userId)).catch(() => {});
}

export async function readPendingTaskNetworkApproval(
  chatId: string,
): Promise<PendingTaskNetworkApproval | null> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Task network store unavailable");
  const raw = await redis.get<unknown>(cloudTaskNetworkPendingKey(chatId));
  if (raw === null) return null;
  const parsed = pendingApprovalSchema.safeParse(parseJson(raw));
  if (!parsed.success) return null;
  return parsed.data;
}

/**
 * Atomically claim the single pending approval slot for a chat so concurrent
 * tool calls cannot overwrite each other's pending network prompt.
 */
export async function acquirePendingTaskNetworkApproval(
  approval: PendingTaskNetworkApproval,
): Promise<"acquired" | "busy"> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Task network store unavailable");
  const validated = pendingApprovalSchema.parse(approval);
  const res = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if raw then
       local ok, cur = pcall(cjson.decode, raw)
       if ok and type(cur) == 'table' and cur.status == 'pending' and (tonumber(cur.expiresAtMs) or 0) > tonumber(ARGV[2]) then
         return 0
       end
     end
     redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3]))
     return 1`,
    [cloudTaskNetworkPendingKey(validated.chatId)],
    [
      JSON.stringify(validated),
      String(validated.createdAtMs),
      String(PENDING_APPROVAL_TTL_SECONDS),
    ],
  );
  return Number(res) === 1 ? "acquired" : "busy";
}

/**
 * Atomically transition a pending approval to `approved`, `denied`,
 * `timed_out`, or `canceled` ONLY while status is still `pending` and
 * `userId` + `requestId` match. Prevents duplicate decisions on retries.
 */
export async function decidePendingTaskNetworkApproval(args: {
  chatId: string;
  userId: string;
  requestId: string;
  decision: "approved" | "denied" | "timed_out" | "canceled";
  nowMs?: number;
}): Promise<
  | { kind: "decided"; approval: PendingTaskNetworkApproval }
  | { kind: "not_found" }
  | { kind: "already_decided"; approval: PendingTaskNetworkApproval }
  | { kind: "expired"; approval: PendingTaskNetworkApproval }
> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Task network store unavailable");
  const nowMs = args.nowMs ?? Date.now();
  const raw = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then return cjson.encode({ kind = 'not_found' }) end
     local ok, cur = pcall(cjson.decode, raw)
     if not ok or type(cur) ~= 'table' or cur.userId ~= ARGV[1] or cur.requestId ~= ARGV[2] then
       return cjson.encode({ kind = 'not_found' })
     end
     if cur.status ~= 'pending' then
       return cjson.encode({ kind = 'already_decided', approval = cur })
     end
     if (tonumber(cur.expiresAtMs) or 0) <= tonumber(ARGV[4]) and (ARGV[3] == 'approved' or ARGV[3] == 'denied') then
       cur.status = 'timed_out'
       cur.decidedAtMs = tonumber(ARGV[4])
       redis.call('SET', KEYS[1], cjson.encode(cur), 'EX', tonumber(ARGV[5]))
       return cjson.encode({ kind = 'expired', approval = cur })
     end
     cur.status = ARGV[3]
     cur.decidedAtMs = tonumber(ARGV[4])
     redis.call('SET', KEYS[1], cjson.encode(cur), 'EX', tonumber(ARGV[5]))
     return cjson.encode({ kind = 'decided', approval = cur })`,
    [cloudTaskNetworkPendingKey(args.chatId)],
    [
      args.userId,
      args.requestId,
      args.decision,
      String(nowMs),
      String(PENDING_APPROVAL_TTL_SECONDS),
    ],
  );
  const decoded = parseJson(raw) as {
    kind?: string;
    approval?: unknown;
  } | null;
  if (!decoded || decoded.kind === "not_found") {
    return { kind: "not_found" };
  }
  const parsed = pendingApprovalSchema.safeParse(decoded.approval);
  if (!parsed.success) return { kind: "not_found" };
  if (decoded.kind === "already_decided") {
    return { kind: "already_decided", approval: parsed.data };
  }
  if (decoded.kind === "expired") {
    return { kind: "expired", approval: parsed.data };
  }
  return { kind: "decided", approval: parsed.data };
}

export async function clearPendingTaskNetworkApprovalIfMatches(
  chatId: string,
  requestId: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  await redis
    .eval(
      `local raw = redis.call('GET', KEYS[1])
       if not raw then return 0 end
       local ok, cur = pcall(cjson.decode, raw)
       if ok and type(cur) == 'table' and cur.requestId == ARGV[1] then
         return redis.call('DEL', KEYS[1])
       end
       return 0`,
      [cloudTaskNetworkPendingKey(chatId)],
      [requestId],
    )
    .catch(() => {});
}

export async function saveIsolatedTaskRunSandbox(
  record: StoredIsolatedTaskRunSandbox,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Task network store unavailable");
  const validated = storedRunSandboxSchema.parse(record);
  await redis.set(
    cloudTaskNetworkRunSandboxKey(validated.runId),
    JSON.stringify(validated),
    { ex: RUN_SANDBOX_TTL_SECONDS },
  );
}

export async function readIsolatedTaskRunSandbox(
  runId: string,
): Promise<StoredIsolatedTaskRunSandbox | null> {
  const redis = createRedisClient();
  if (!redis) return null;
  try {
    const raw = await redis.get<unknown>(cloudTaskNetworkRunSandboxKey(runId));
    if (raw === null) return null;
    const parsed = storedRunSandboxSchema.safeParse(parseJson(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function clearIsolatedTaskRunSandbox(
  runId: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  await redis.del(cloudTaskNetworkRunSandboxKey(runId)).catch(() => {});
}

export async function claimTaskNetworkAssignmentOnce(
  userId: string,
  arm: CloudTaskNetworkExperimentArm,
): Promise<boolean> {
  const redis = createRedisClient();
  if (!redis) return false;
  try {
    const claimed = await redis.set(cloudTaskNetworkAssignedKey(userId), arm, {
      nx: true,
      ex: ASSIGNED_TTL_SECONDS,
    });
    return claimed === "OK";
  } catch {
    return false;
  }
}

export async function claimTaskNetworkAnalyticsDedupe(
  kind: string,
  key: string,
): Promise<boolean> {
  const redis = createRedisClient();
  if (!redis) return true;
  try {
    const claimed = await redis.set(cloudTaskNetworkDedupeKey(kind, key), "1", {
      nx: true,
      ex: DEDUPE_TTL_SECONDS,
    });
    return claimed === "OK";
  } catch {
    return true;
  }
}

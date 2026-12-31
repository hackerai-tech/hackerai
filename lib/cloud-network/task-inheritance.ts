import "server-only";

import type { E2BCluster } from "@/lib/ai/tools/utils/e2b-cluster";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import { getChatById } from "@/lib/db/actions";
import { DEFAULT_NETWORK_POLICY, type NetworkPolicy } from "./policy";
import { readNetworkSettings } from "./service";
import {
  managedEgressForCluster,
  resolveManagedEgress,
} from "./managed-egress";
import {
  assertDestinationWithinLimits,
  computeOpaqueTaskKey,
  isIsolatedTaskNetworkMode,
  normalizeTaskNetworkPolicy,
  type TaskNetworkPolicy,
} from "./task-policy";
import {
  isTaskNetworkStoreConfigured,
  readChatTaskNetworkStateStrict,
  saveChatTaskNetworkState,
  saveChatTaskNetworkStateIfAbsent,
  type StoredChatTaskNetworkState,
} from "./task-store";

const MAX_BRANCH_INHERITANCE_DEPTH = 50;

export type ResolvedServerTaskNetworkPayload = {
  taskKey: string;
  policy: TaskNetworkPolicy;
  workspacePolicySnapshot: NetworkPolicy;
  approvedDestinations: string[];
  deniedDestinations: string[];
  explicitSelection: boolean;
  activeSandboxId?: string;
  activeSandboxCluster?: E2BCluster;
  activeSandboxRegion?: TriggerRunRegion;
};

type MinimalChatAncestry = {
  user_id: string;
  branched_from_chat_id?: string;
} | null;

/**
 * Read this chat's per-task network state, inheriting and materializing an
 * independent locked copy from any owned branched-from ancestor when the child
 * chat does not yet have its own persisted state.
 *
 * Fails closed on unreadable Redis state so isolated chats never silently fall
 * back to the shared Cloud workspace.
 */
export async function resolveOrInheritChatTaskNetworkState(args: {
  chatId: string;
  userId: string;
  maxDepth?: number;
  /** Test hook for chat ancestry lookup. */
  loadChat?: (chatId: string) => Promise<MinimalChatAncestry>;
}): Promise<StoredChatTaskNetworkState | null> {
  const direct = await readChatTaskNetworkStateStrict(args.chatId);
  if (direct) {
    return direct.userId === args.userId ? direct : null;
  }

  const maxDepth = args.maxDepth ?? MAX_BRANCH_INHERITANCE_DEPTH;
  const loadChat =
    args.loadChat ??
    ((id: string) =>
      typeof getChatById === "function"
        ? getChatById({ id })
        : Promise.resolve(null));

  const visited = new Set<string>([args.chatId]);
  let currentId = args.chatId;

  for (let depth = 0; depth < maxDepth; depth += 1) {
    const chat = await loadChat(currentId);
    if (!chat || chat.user_id !== args.userId) {
      return null;
    }
    const parentId = chat.branched_from_chat_id;
    if (!parentId || visited.has(parentId)) {
      return null;
    }
    visited.add(parentId);

    const parentState = await readChatTaskNetworkStateStrict(parentId);
    if (
      parentState &&
      parentState.userId === args.userId &&
      isIsolatedTaskNetworkMode(parentState.policy.mode)
    ) {
      const inherited: StoredChatTaskNetworkState = {
        userId: args.userId,
        chatId: args.chatId,
        taskKey: computeOpaqueTaskKey(args.chatId),
        policy: {
          mode: parentState.policy.mode,
          allow: [...parentState.policy.allow],
        },
        workspacePolicySnapshot: {
          mode: parentState.workspacePolicySnapshot.mode,
          allow: [...parentState.workspacePolicySnapshot.allow],
        },
        // Never carry over per-task runtime approvals or denials from a parent
        // chat: a branched chat starts as its own task with only the parent's
        // base mode and static allowlist.
        approvedDestinations: [...parentState.policy.allow],
        deniedDestinations: [],
        explicitSelection: true,
        locked: true,
        verified: false,
        // Never copy activeSandboxId from the parent chat so the branched chat
        // runs in its own separate isolated sandbox with the same network mode.
        updatedAtMs: Date.now(),
      };
      const created = await saveChatTaskNetworkStateIfAbsent(inherited);
      if (!created) {
        const raced = await readChatTaskNetworkStateStrict(args.chatId);
        if (raced && raced.userId === args.userId) {
          return raced;
        }
        return null;
      }
      return inherited;
    }

    currentId = parentId;
  }

  // Reached maxDepth without finding an isolated ancestor policy. Return null
  // rather than throwing so deeply-branched non-isolated paid Cloud chats keep
  // working (including for accounts without per-task network controls).
  return null;
}

/**
 * Resolve and revalidate the isolated per-task network payload for server-side
 * Agent starts (scheduled runs, queued follow-ups, and worker-level fallback).
 *
 * Returns `null` when the chat uses the workspace default policy or when the
 * task-network store is unconfigured. Throws fail-closed when an isolated
 * policy exists but cannot be validated or applied.
 */
export async function resolveServerRunTaskNetworkPayload(args: {
  chatId: string;
  userId: string;
  loadChat?: (chatId: string) => Promise<MinimalChatAncestry>;
}): Promise<ResolvedServerTaskNetworkPayload | null> {
  if (!isTaskNetworkStoreConfigured()) {
    return null;
  }

  const stored = await resolveOrInheritChatTaskNetworkState({
    chatId: args.chatId,
    userId: args.userId,
    loadChat: args.loadChat,
  });
  if (!stored || !isIsolatedTaskNetworkMode(stored.policy.mode)) {
    return null;
  }

  if (process.env.CLOUD_TASK_NETWORK_DISABLED === "true") {
    throw new Error(
      "Per-task network isolation is temporarily disabled; refusing to run in the shared workspace.",
    );
  }

  const wsSettings = await readNetworkSettings(args.userId);
  const workspacePolicySnapshot = wsSettings?.policy ?? DEFAULT_NETWORK_POLICY;

  const cfg = resolveManagedEgress(args.userId);
  const managedEgress =
    managedEgressForCluster(cfg, "us") ?? managedEgressForCluster(cfg, "eu");

  const normalizedPolicy = normalizeTaskNetworkPolicy(stored.policy, {
    workspacePolicy: workspacePolicySnapshot,
    managedEgress,
  });
  if (!isIsolatedTaskNetworkMode(normalizedPolicy.mode)) {
    return null;
  }

  const revalidatedPriorApprovals = stored.approvedDestinations.flatMap(
    (dest) => {
      try {
        return [
          assertDestinationWithinLimits(
            dest,
            workspacePolicySnapshot,
            managedEgress,
          ),
        ];
      } catch {
        return [];
      }
    },
  );
  const approvedDestinations = [
    ...new Set([...normalizedPolicy.allow, ...revalidatedPriorApprovals]),
  ].sort();
  const deniedDestinations = [...stored.deniedDestinations];

  await saveChatTaskNetworkState({
    userId: args.userId,
    chatId: args.chatId,
    taskKey: stored.taskKey,
    policy: normalizedPolicy,
    workspacePolicySnapshot,
    approvedDestinations,
    deniedDestinations,
    explicitSelection: stored.explicitSelection,
    locked: true,
    verified: stored.verified,
    ...(stored.activeSandboxId
      ? {
          activeSandboxId: stored.activeSandboxId,
          ...(stored.activeSandboxCluster
            ? { activeSandboxCluster: stored.activeSandboxCluster }
            : {}),
          ...(stored.activeSandboxRegion
            ? { activeSandboxRegion: stored.activeSandboxRegion }
            : {}),
        }
      : {}),
    updatedAtMs: Date.now(),
  });

  return {
    taskKey: stored.taskKey,
    policy: normalizedPolicy,
    workspacePolicySnapshot,
    approvedDestinations,
    deniedDestinations,
    explicitSelection: stored.explicitSelection,
    ...(stored.activeSandboxId
      ? {
          activeSandboxId: stored.activeSandboxId,
          ...(stored.activeSandboxCluster
            ? { activeSandboxCluster: stored.activeSandboxCluster }
            : {}),
          ...(stored.activeSandboxRegion
            ? { activeSandboxRegion: stored.activeSandboxRegion }
            : {}),
        }
      : {}),
  };
}

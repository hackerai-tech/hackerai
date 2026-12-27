import type { ToolSet } from "ai";

import { SUBAGENT_TERMINAL_STATUSES, type SubagentStatus } from "./contracts";

const ACTIVE_PARENT_RUN_STATUSES = new Set([
  "DELAYED",
  "DEQUEUED",
  "EXECUTING",
  "PENDING_VERSION",
  "QUEUED",
  "WAITING",
]);

type ChildRunAuthorizationSnapshot = {
  status: SubagentStatus;
  parent_trigger_run_id: string;
  trigger_run_id?: string;
};

type ParentRunAuthorizationSnapshot = {
  status?: string;
};

export class SubagentRuntimeAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubagentRuntimeAuthorizationError";
  }
}

export async function assertSubagentRuntimeAuthorized(args: {
  subagentId: string;
  childTriggerRunId: string;
  parentTriggerRunId: string;
  loadChild: (
    subagentId: string,
  ) => Promise<ChildRunAuthorizationSnapshot | null>;
  retrieveParent: (
    parentTriggerRunId: string,
  ) => Promise<ParentRunAuthorizationSnapshot>;
}): Promise<void> {
  const [childResult, parentResult] = await Promise.allSettled([
    Promise.resolve().then(() => args.loadChild(args.subagentId)),
    Promise.resolve().then(() => args.retrieveParent(args.parentTriggerRunId)),
  ]);

  if (childResult.status === "rejected") {
    throw childResult.reason;
  }
  const child = childResult.value;
  if (
    !child ||
    child.trigger_run_id !== args.childTriggerRunId ||
    child.parent_trigger_run_id !== args.parentTriggerRunId ||
    SUBAGENT_TERMINAL_STATUSES.has(child.status)
  ) {
    throw new SubagentRuntimeAuthorizationError(
      "Subagent execution authorization was revoked",
    );
  }

  if (parentResult.status === "rejected") {
    throw parentResult.reason;
  }
  const parent = parentResult.value;
  if (
    typeof parent.status !== "string" ||
    !ACTIVE_PARENT_RUN_STATUSES.has(parent.status)
  ) {
    throw new SubagentRuntimeAuthorizationError(
      "Parent Agent run is no longer active",
    );
  }
}

export function guardSubagentToolExecutions(
  tools: ToolSet,
  authorize: () => Promise<void>,
): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      const execute = definition.execute;
      if (!execute) return [name, definition];

      return [
        name,
        {
          ...definition,
          execute: async (...args: Parameters<typeof execute>) => {
            await authorize();
            return await execute(...args);
          },
        },
      ];
    }),
  ) as ToolSet;
}

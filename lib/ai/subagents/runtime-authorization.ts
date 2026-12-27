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
  const childPromise = Promise.resolve().then(() =>
    args.loadChild(args.subagentId),
  );
  // Start parent lookup concurrently and capture its settlement so a pending
  // or rejected parent lookup neither delays a child denial nor triggers an
  // unhandled rejection if child validation rejects first.
  const parentOutcomePromise: Promise<
    | { status: "fulfilled"; value: ParentRunAuthorizationSnapshot }
    | { status: "rejected"; reason: unknown }
  > = Promise.resolve()
    .then(() => args.retrieveParent(args.parentTriggerRunId))
    .then(
      (value) => ({ status: "fulfilled" as const, value }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    );

  const child = await childPromise;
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

  const parentResult = await parentOutcomePromise;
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

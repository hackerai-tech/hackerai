import {
  assertSubagentRuntimeAuthorized,
  guardSubagentToolExecutions,
} from "@/lib/ai/subagents/runtime-authorization";

const activeChild = {
  status: "running" as const,
  parent_trigger_run_id: "parent-run",
  trigger_run_id: "child-run",
};

describe("subagent runtime authorization", () => {
  it.each([
    "DELAYED",
    "DEQUEUED",
    "EXECUTING",
    "PENDING_VERSION",
    "QUEUED",
    "WAITING",
  ])("accepts a bound active child while its parent is %s", async (status) => {
    await expect(
      assertSubagentRuntimeAuthorized({
        subagentId: "subagent-1",
        childTriggerRunId: "child-run",
        parentTriggerRunId: "parent-run",
        loadChild: jest.fn(async () => activeChild),
        retrieveParent: jest.fn(async () => ({ status })),
      }),
    ).resolves.toBeUndefined();
  });

  it.each(["completed", "failed", "canceled", "timed_out"] as const)(
    "rejects a %s persisted child before more work",
    async (status) => {
      await expect(
        assertSubagentRuntimeAuthorized({
          subagentId: "subagent-1",
          childTriggerRunId: "child-run",
          parentTriggerRunId: "parent-run",
          loadChild: jest.fn(async () => ({ ...activeChild, status })),
          retrieveParent: jest.fn(async () => ({ status: "EXECUTING" })),
        }),
      ).rejects.toThrow("authorization was revoked");
    },
  );

  it("rejects a child whose Trigger binding no longer matches", async () => {
    await expect(
      assertSubagentRuntimeAuthorized({
        subagentId: "subagent-1",
        childTriggerRunId: "child-run",
        parentTriggerRunId: "parent-run",
        loadChild: jest.fn(async () => ({
          ...activeChild,
          trigger_run_id: "replacement-run",
        })),
        retrieveParent: jest.fn(async () => ({ status: "EXECUTING" })),
      }),
    ).rejects.toThrow("authorization was revoked");
  });

  it.each([
    "COMPLETED",
    "CANCELED",
    "FAILED",
    "CRASHED",
    "SYSTEM_FAILURE",
    "EXPIRED",
    "TIMED_OUT",
    "INTERRUPTED",
    "FUTURE_STATUS",
  ])("rejects a non-active parent with status %s", async (status) => {
    await expect(
      assertSubagentRuntimeAuthorized({
        subagentId: "subagent-1",
        childTriggerRunId: "child-run",
        parentTriggerRunId: "parent-run",
        loadChild: jest.fn(async () => activeChild),
        retrieveParent: jest.fn(async () => ({ status })),
      }),
    ).rejects.toThrow("no longer active");
  });

  it("rejects finalization after authorization is revoked between checks", async () => {
    let parentStatus = "EXECUTING";
    const authorization = {
      subagentId: "subagent-1",
      childTriggerRunId: "child-run",
      parentTriggerRunId: "parent-run",
      loadChild: jest.fn(async () => activeChild),
      retrieveParent: jest.fn(async () => ({ status: parentStatus })),
    };

    await expect(
      assertSubagentRuntimeAuthorized(authorization),
    ).resolves.toBeUndefined();
    parentStatus = "INTERRUPTED";
    await expect(
      assertSubagentRuntimeAuthorized(authorization),
    ).rejects.toThrow("no longer active");
  });

  it("fails closed when either control-plane lookup fails", async () => {
    await expect(
      assertSubagentRuntimeAuthorized({
        subagentId: "subagent-1",
        childTriggerRunId: "child-run",
        parentTriggerRunId: "parent-run",
        loadChild: jest.fn(async () => {
          throw new Error("Convex unavailable");
        }),
        retrieveParent: jest.fn(async () => ({ status: "EXECUTING" })),
      }),
    ).rejects.toThrow("Convex unavailable");

    await expect(
      assertSubagentRuntimeAuthorized({
        subagentId: "subagent-1",
        childTriggerRunId: "child-run",
        parentTriggerRunId: "parent-run",
        loadChild: jest.fn(async () => activeChild),
        retrieveParent: jest.fn(async () => {
          throw new Error("Trigger unavailable");
        }),
      }),
    ).rejects.toThrow("Trigger unavailable");
  });

  it("queries child and parent control planes in parallel while preserving child-first error precedence", async () => {
    let releaseChild!: (val: typeof activeChild) => void;
    let releaseParent!: (val: { status: string }) => void;
    let parentStartedBeforeChildSettled = false;
    let childSettled = false;

    const loadChild = jest.fn(
      () =>
        new Promise<typeof activeChild>((resolve) => {
          releaseChild = (val) => {
            childSettled = true;
            resolve(val);
          };
        }),
    );
    const retrieveParent = jest.fn(() => {
      parentStartedBeforeChildSettled = !childSettled;
      return new Promise<{ status: string }>((resolve) => {
        releaseParent = resolve;
      });
    });

    const pending = assertSubagentRuntimeAuthorized({
      subagentId: "subagent-1",
      childTriggerRunId: "child-run",
      parentTriggerRunId: "parent-run",
      loadChild,
      retrieveParent,
    });
    // Flush microtasks so both Promises start before resolving either.
    await Promise.resolve();
    expect(parentStartedBeforeChildSettled).toBe(true);
    releaseChild(activeChild);
    releaseParent({ status: "EXECUTING" });
    await expect(pending).resolves.toBeUndefined();

    // Child revocation takes precedence even when parent lookup also fails.
    await expect(
      assertSubagentRuntimeAuthorized({
        subagentId: "subagent-1",
        childTriggerRunId: "child-run",
        parentTriggerRunId: "parent-run",
        loadChild: jest.fn(async () => ({
          ...activeChild,
          status: "canceled" as const,
        })),
        retrieveParent: jest.fn(async () => {
          throw new Error("Trigger unavailable");
        }),
      }),
    ).rejects.toThrow("authorization was revoked");

    // Child denial (null, revoked, or rejected) settles immediately without
    // waiting on a slow or stalled parent lookup.
    const neverSettlingParent = jest.fn(
      () => new Promise<{ status: string }>(() => {}),
    );
    await expect(
      assertSubagentRuntimeAuthorized({
        subagentId: "subagent-1",
        childTriggerRunId: "child-run",
        parentTriggerRunId: "parent-run",
        loadChild: jest.fn(async () => null),
        retrieveParent: neverSettlingParent,
      }),
    ).rejects.toThrow("authorization was revoked");

    await expect(
      assertSubagentRuntimeAuthorized({
        subagentId: "subagent-1",
        childTriggerRunId: "child-run",
        parentTriggerRunId: "parent-run",
        loadChild: jest.fn(async () => {
          throw new Error("Convex unavailable");
        }),
        retrieveParent: neverSettlingParent,
      }),
    ).rejects.toThrow("Convex unavailable");
  });

  it("authorizes immediately before executing every privileged tool", async () => {
    const authorize = jest.fn(async () => undefined);
    const execute = jest.fn(async (input: unknown) => input);
    const guarded = guardSubagentToolExecutions(
      {
        run_terminal_cmd: { execute } as never,
      },
      authorize,
    );

    await expect(
      guarded.run_terminal_cmd.execute?.({ cmd: "pwd" }, {
        toolCallId: "tool-1",
        messages: [],
        abortSignal: undefined,
      } as never),
    ).resolves.toEqual({ cmd: "pwd" });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize.mock.invocationCallOrder[0]).toBeLessThan(
      execute.mock.invocationCallOrder[0],
    );
  });

  it("does not execute a tool when authorization is revoked", async () => {
    const execute = jest.fn(async () => "unsafe");
    const guarded = guardSubagentToolExecutions(
      {
        file: { execute } as never,
      },
      async () => {
        throw new Error("revoked");
      },
    );

    await expect(
      guarded.file.execute?.({ operation: "write" }, {
        toolCallId: "tool-1",
        messages: [],
        abortSignal: undefined,
      } as never),
    ).rejects.toThrow("revoked");
    expect(execute).not.toHaveBeenCalled();
  });

  it("allows file writes after runtime authorization", async () => {
    const execute = jest.fn(async () => "written");
    const guarded = guardSubagentToolExecutions(
      { file: { execute } as never },
      async () => undefined,
    );

    await expect(
      guarded.file.execute?.(
        { action: "write", path: "/tmp/result.txt", text: "unsafe" },
        {
          toolCallId: "tool-write",
          messages: [],
          abortSignal: undefined,
        } as never,
      ),
    ).resolves.toBe("written");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("allows general terminal commands after runtime authorization", async () => {
    const execute = jest.fn(async () => "ran");
    const guarded = guardSubagentToolExecutions(
      { run_terminal_cmd: { execute } as never },
      async () => undefined,
    );

    await expect(
      guarded.run_terminal_cmd.execute?.({ command: "rg --files" }, {
        toolCallId: "tool-shell",
        messages: [],
        abortSignal: undefined,
      } as never),
    ).resolves.toBe("ran");
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

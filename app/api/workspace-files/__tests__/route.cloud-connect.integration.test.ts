// Runs the real route, Cloud adapter, E2B conflict classifier, timeout origin
// classifier and target hash. Only auth, persistence, the availability fence
// and the SDK's network calls are replaced; SDK error classes are genuine.
import type { NextRequest } from "next/server";
import { CommandExitError, Sandbox, TimeoutError } from "@e2b/code-interpreter";
import { POST } from "../route";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getChatById } from "@/lib/db/actions";
import { assertCloudWorkspaceAvailable } from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { SandboxError } from "@/lib/ai/tools/utils/e2b-errors";
import {
  workspaceReaderCommand,
  workspaceRequest,
} from "@/lib/sandbox/workspace-files";

jest.mock("@e2b/code-interpreter", () => ({
  ...jest.requireActual("@e2b/code-interpreter"),
  Sandbox: { list: jest.fn(), getInfo: jest.fn(), connect: jest.fn() },
}));
jest.mock("@/lib/ai/tools/utils/cloud-workspace-guard", () => ({
  readCloudWorkspaceState: jest.fn(),
  assertCloudWorkspaceAvailable: jest.fn(),
  CloudWorkspaceUnavailableError: class extends Error {},
}));
jest.mock("@/lib/sandbox/local-workspace-files", () => ({
  accessLocalWorkspaceFiles: jest.fn(),
}));
jest.mock("@/lib/chat/project-context", () => ({
  resolveProjectExecutionContext: jest.fn(),
}));
jest.mock("@/lib/rate-limit/redis", () => ({ createRedisClient: () => null }));
jest.mock("@/lib/auth/get-user-id", () => ({ getUserIDAndPro: jest.fn() }));
jest.mock("@/lib/db/actions", () => ({ getChatById: jest.fn() }));
jest.mock("@/lib/db/convex-client", () => ({ getConvexClient: jest.fn() }));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(),
  assertUserCanAccessChatHistory: jest.fn(),
}));
// The SDK's template builder imports an ESM parser unused by error handling.
jest.mock("dockerfile-ast", () => ({}), { virtual: true });
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      json: async () => body,
    }),
  },
}));

const resume = (sandboxId: string) =>
  ({
    nextUrl: new URL("https://preview.example/api/workspace-files"),
    headers: new Headers({ origin: "https://preview.example" }),
    signal: new AbortController().signal,
    text: async () =>
      JSON.stringify({ chatId: "chat", action: "resume", sandboxId }),
  }) as unknown as NextRequest;
const guestAgentConflict = (sandboxId: string) =>
  Object.assign(
    new SandboxError(
      `409: Sandbox ${sandboxId} guest agent was not responding`,
    ),
    { statusCode: 409 },
  );
const loggedRejection = () => {
  expect(warn).toHaveBeenCalledTimes(1);
  return String(warn.mock.calls[0][0]);
};

let warn: jest.SpyInstance;
beforeEach(() => {
  jest.resetAllMocks();
  warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.mocked(getUserIDAndPro).mockResolvedValue({
    userId: "owner",
    subscription: "pro",
    emailVerified: true,
  });
  jest
    .mocked(getChatById)
    .mockResolvedValue({ user_id: "owner", sandbox_type: "e2b" } as any);
  jest.mocked(Sandbox.getInfo).mockImplementation(
    async (sandboxId) =>
      ({
        sandboxId,
        state: "paused",
        metadata: { userID: "owner", template: "terminal-agent-sandbox" },
      }) as any,
  );
  jest.mocked(Sandbox.connect).mockImplementation(async (sandboxId) => {
    throw guestAgentConflict(sandboxId);
  });
});
afterEach(() => warn.mockRestore());

it("fingerprints the validated, fenced sandbox whose resume connect hit a guest-agent conflict", async () => {
  const response = await POST(resume("sbx-a1b2c3"));

  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "workspace_unavailable" });
  expect(Sandbox.connect).toHaveBeenCalledTimes(1);
  expect(jest.mocked(Sandbox.connect).mock.calls[0][0]).toBe("sbx-a1b2c3");
  expect(assertCloudWorkspaceAvailable).toHaveBeenCalledTimes(1);
  expect(assertCloudWorkspaceAvailable).toHaveBeenCalledWith(
    "owner",
    "sbx-a1b2c3",
  );
  expect(
    jest.mocked(assertCloudWorkspaceAvailable).mock.invocationCallOrder[0],
  ).toBeLessThan(jest.mocked(Sandbox.connect).mock.invocationCallOrder[0]);
  const line = loggedRejection();
  expect(line).not.toContain("a1b2c3");
  expect(JSON.parse(line)).toEqual({
    event: "workspace_files_request_rejected",
    status: 503,
    action: "resume",
    reason: "unexpected_error",
    stage: "workspace",
    error_name: "other",
    reader: "cloud",
    failed_step: "connect",
    connect_error_kind: "sandbox_error",
    connect_reported_status: 409,
    connect_conflict_message_signal: "guest_agent_unresponsive",
    // SHA-256 of "e2b-connect:v1:us:sbx-a1b2c3", the Agent worker's domain.
    connect_target_fingerprint:
      "cd5637f9eb224d72ecfeeabf9807cf56cf9e0782787e302d89bd5fe84e714a05",
  });
});

it("omits the fingerprint for a route-valid ID outside the hash domain", async () => {
  // The request schema accepts underscores; the shared hash input does not.
  const response = await POST(resume("sbx_a1b2c3"));

  expect(response.status).toBe(503);
  expect(jest.mocked(Sandbox.connect).mock.calls[0][0]).toBe("sbx_a1b2c3");
  const line = loggedRejection();
  expect(line).not.toContain("a1b2c3");
  const logged = JSON.parse(line);
  expect(logged.connect_conflict_message_signal).toBe(
    "guest_agent_unresponsive",
  );
  expect(logged).not.toHaveProperty("connect_target_fingerprint");
});

describe("Cloud list/resume reader SDK timeout", () => {
  const SANDBOX = "sbx-a1b2c3";
  const PRIVATE = "PRIVATE /home/user/secret-report.txt sbx-a1b2c3";
  // The pinned SDK's own TimeoutError texts (e2b 2.67.1 handleRpcError and
  // handleRpcErrorWithHealthCheck), appended after the transport message.
  const SDK_TEXT = {
    rpc_deadline:
      "This error is likely due to exceeding 'timeoutMs' — the total time a long running request (like command execution or directory watch) can be active. It can be modified by passing 'timeoutMs' when making the request. Use '0' to disable the timeout.",
    rpc_canceled:
      "This error is likely due to exceeding 'requestTimeoutMs'. You can pass the request timeout value as an option when making the request.",
    sandbox_unavailable:
      "The sandbox was killed or reached its timeout. You can modify the sandbox timeout by passing 'timeoutMs' when starting the sandbox or calling '.setTimeout' on the sandbox with the desired timeout.",
    sandbox_gone:
      "The sandbox was killed or reached its end of life while the request was in flight.",
  } as const;
  const sdkTimeout = (origin: keyof typeof SDK_TEXT) =>
    new TimeoutError(`${PRIVATE}: ${SDK_TEXT[origin]}`);
  const post = (body: Record<string, unknown>) =>
    ({
      nextUrl: new URL("https://preview.example/api/workspace-files"),
      headers: new Headers({ origin: "https://preview.example" }),
      signal: new AbortController().signal,
      text: async () => JSON.stringify({ chatId: "chat", ...body }),
    }) as unknown as NextRequest;
  const listing = { entries: [], total: 0, nextOffset: null };
  // SHA-256 of "e2b-connect:v1:us:<id>", the same domain as
  // connect_target_fingerprint above.
  const TARGET_HASH: Record<string, string> = {
    [SANDBOX]:
      "cd5637f9eb224d72ecfeeabf9807cf56cf9e0782787e302d89bd5fe84e714a05",
    "sbx-d4e5f6":
      "cb775d512b226f3979ca39cd1cc913d76d417dd65588374e1749cfedeb5816e8",
  };
  const READER_OPTIONS = {
    user: "root",
    cwd: "/home/user",
    timeoutMs: 15_000,
    requestTimeoutMs: 10_000,
  };
  const unexpected = (action: string) => ({
    event: "workspace_files_request_rejected",
    status: 503,
    action,
    reason: "unexpected_error",
    stage: "workspace",
    error_name: "TimeoutError",
    reader: "cloud",
    failed_step: "run_reader",
  });

  // The SDK's Commands surface: run is start, then the same handle's wait
  // unless background (e2b 2.52.1 Commands.run). Only start/wait are faked.
  const start = jest.fn();
  const wait = jest.fn();
  const run = jest.fn();

  beforeEach(() => {
    jest.mocked(Sandbox.getInfo).mockImplementation(
      async (sandboxId) =>
        ({
          sandboxId,
          state: "running",
          metadata: { userID: "owner", template: "terminal-agent-sandbox" },
        }) as any,
    );
    jest.mocked(Sandbox.list).mockReturnValue({
      nextItems: async () => [
        {
          sandboxId: SANDBOX,
          state: "running",
          startedAt: new Date(0),
          metadata: { userID: "owner", template: "terminal-agent-sandbox" },
        },
      ],
      hasNext: false,
    } as any);
    jest
      .mocked(Sandbox.connect)
      .mockResolvedValue({ commands: { run } } as any);
    start.mockReset().mockResolvedValue({ wait });
    wait.mockReset().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify(listing),
      stderr: "",
    });
    // Installed per test: the file-level resetAllMocks clears implementations.
    run.mockImplementation(
      async (cmd: string, opts?: { background?: boolean }) => {
        const handle = await start(cmd, opts);
        return opts?.background ? handle : handle.wait();
      },
    );
  });

  const expectNoLeak = (line: string) => {
    expect(line).not.toMatch(/PRIVATE|secret|a1b2c3|likely due|end of life/);
  };

  it("labels the wait of a selected list run, after both fences, without leaking", async () => {
    const timeout = sdkTimeout("rpc_deadline");
    wait.mockRejectedValueOnce(timeout);

    const response = await POST(post({ action: "list" }));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "workspace_unavailable" });
    // The selected sandbox is validated and fenced twice before one start.
    expect(jest.mocked(Sandbox.getInfo).mock.calls[0][0]).toBe(SANDBOX);
    expect(jest.mocked(Sandbox.connect).mock.calls[0][0]).toBe(SANDBOX);
    expect(assertCloudWorkspaceAvailable).toHaveBeenCalledTimes(2);
    const fences = jest.mocked(assertCloudWorkspaceAvailable).mock
      .invocationCallOrder;
    const connectAt = jest.mocked(Sandbox.connect).mock.invocationCallOrder[0];
    expect(fences[0]).toBeLessThan(connectAt);
    expect(connectAt).toBeLessThan(fences[1]);
    expect(fences[1]).toBeLessThan(start.mock.invocationCallOrder[0]);
    // One SDK run with the same options plus background, one wait.
    expect(run).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(
      workspaceReaderCommand(
        workspaceRequest.parse({ chatId: "chat", action: "list" }),
      ),
      { ...READER_OPTIONS, background: true },
    );
    const line = loggedRejection();
    expectNoLeak(line);
    expect(JSON.parse(line)).toEqual({
      ...unexpected("list"),
      cloud_reader_sdk_phase_v1: "wait",
      cloud_reader_timeout_origin_v1: "rpc_deadline",
    });
  });

  it("labels a resume start rejection and runs the list command without waiting", async () => {
    start.mockRejectedValueOnce(sdkTimeout("rpc_canceled"));

    const response = await POST(post({ action: "resume", sandboxId: SANDBOX }));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "workspace_unavailable" });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(
      workspaceReaderCommand(
        workspaceRequest.parse({
          chatId: "chat",
          action: "list",
          sandboxId: SANDBOX,
        }),
      ),
      { ...READER_OPTIONS, background: true },
    );
    expect(wait).not.toHaveBeenCalled();
    const line = loggedRejection();
    expectNoLeak(line);
    expect(JSON.parse(line)).toEqual({
      ...unexpected("resume"),
      cloud_reader_sdk_phase_v1: "start",
      cloud_reader_timeout_origin_v1: "rpc_canceled",
      cloud_reader_target_fingerprint_v1: TARGET_HASH[SANDBOX],
    });
  });

  describe("start rpc_canceled target fingerprint", () => {
    const OTHER = "sbx-d4e5f6";
    const startCanceled = (action: "list" | "resume", sandboxId: string) => ({
      ...unexpected(action),
      cloud_reader_sdk_phase_v1: "start",
      cloud_reader_timeout_origin_v1: "rpc_canceled",
      cloud_reader_target_fingerprint_v1: TARGET_HASH[sandboxId],
    });
    const expectOneStart = (sandboxId: string) => {
      // One connect, one background start, no wait and no retry.
      expect(Sandbox.connect).toHaveBeenCalledTimes(1);
      expect(jest.mocked(Sandbox.connect).mock.calls[0][0]).toBe(sandboxId);
      expect(run).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith(
        workspaceReaderCommand(
          workspaceRequest.parse({ chatId: "chat", action: "list", sandboxId }),
        ),
        { ...READER_OPTIONS, background: true },
      );
      expect(wait).not.toHaveBeenCalled();
    };

    it.each([
      ["list", SANDBOX],
      ["list", OTHER],
      ["resume", SANDBOX],
      ["resume", OTHER],
    ] as const)(
      "hashes the %s target %s that was connected and started",
      async (action, sandboxId) => {
        start.mockRejectedValueOnce(sdkTimeout("rpc_canceled"));

        const response = await POST(post({ action, sandboxId }));

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({
          error: "workspace_unavailable",
        });
        expectOneStart(sandboxId);
        const line = loggedRejection();
        expectNoLeak(line);
        expect(line).not.toContain("d4e5f6");
        expect(JSON.parse(line)).toEqual(startCanceled(action, sandboxId));
      },
    );

    it("hashes the list target selected from the owner's sandboxes", async () => {
      start.mockRejectedValueOnce(sdkTimeout("rpc_canceled"));

      const response = await POST(post({ action: "list" }));

      expect(response.status).toBe(503);
      expectOneStart(SANDBOX);
      const line = loggedRejection();
      expectNoLeak(line);
      expect(JSON.parse(line)).toEqual(startCanceled("list", SANDBOX));
    });

    it.each([
      ["wait", "rpc_canceled"],
      ["start", "rpc_deadline"],
    ] as const)(
      "omits the fingerprint for a %s %s timeout",
      async (phase, origin) => {
        for (const action of ["list", "resume"] as const) {
          warn.mockClear();
          start.mockClear();
          wait.mockClear();
          (phase === "start" ? start : wait).mockRejectedValueOnce(
            sdkTimeout(origin),
          );

          const response = await POST(post({ action, sandboxId: SANDBOX }));

          expect(response.status).toBe(503);
          expect(await response.json()).toEqual({
            error: "workspace_unavailable",
          });
          expect(start).toHaveBeenCalledTimes(1);
          expect(wait).toHaveBeenCalledTimes(phase === "wait" ? 1 : 0);
          const line = loggedRejection();
          expectNoLeak(line);
          const fields = JSON.parse(line);
          expect(fields).not.toHaveProperty(
            "cloud_reader_target_fingerprint_v1",
          );
          expect(fields).toEqual({
            ...unexpected(action),
            cloud_reader_sdk_phase_v1: phase,
            cloud_reader_timeout_origin_v1: origin,
          });
        }
      },
    );

    it.each(["list", "resume"] as const)(
      "keeps the %s timeout labels but omits the fingerprint for an ID outside the hash domain",
      async (action) => {
        // The request schema accepts underscores; the shared hash input does not.
        start.mockRejectedValueOnce(sdkTimeout("rpc_canceled"));

        const response = await POST(post({ action, sandboxId: "sbx_a1b2c3" }));

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({
          error: "workspace_unavailable",
        });
        expect(jest.mocked(Sandbox.connect).mock.calls[0][0]).toBe(
          "sbx_a1b2c3",
        );
        expect(start).toHaveBeenCalledTimes(1);
        expect(wait).not.toHaveBeenCalled();
        const line = loggedRejection();
        expectNoLeak(line);
        expect(JSON.parse(line)).toEqual({
          ...unexpected(action),
          cloud_reader_sdk_phase_v1: "start",
          cloud_reader_timeout_origin_v1: "rpc_canceled",
        });
      },
    );
  });

  it.each([
    ["sandbox_unavailable", () => sdkTimeout("sandbox_unavailable")],
    ["sandbox_gone", () => sdkTimeout("sandbox_gone")],
    // Any other SDK TimeoutError text keeps the class label, unclassified.
    ["unclassified", () => new TimeoutError(`${PRIVATE}: rewritten`)],
    [
      "unclassified",
      // An accessor message is never invoked.
      () =>
        Object.defineProperty(new TimeoutError(""), "message", {
          get() {
            throw new Error(PRIVATE);
          },
        }),
    ],
  ] as const)(
    "reports the closed %s origin for an SDK TimeoutError at wait",
    async (origin, makeError) => {
      wait.mockRejectedValueOnce(makeError());

      const response = await POST(post({ action: "list" }));

      expect(response.status).toBe(503);
      const line = loggedRejection();
      expectNoLeak(line);
      expect(JSON.parse(line)).toEqual({
        ...unexpected("list"),
        cloud_reader_sdk_phase_v1: "wait",
        cloud_reader_timeout_origin_v1: origin,
      });
    },
  );

  it.each([
    [
      "a nonzero reader exit",
      () =>
        new CommandExitError({
          exitCode: 1,
          stdout: PRIVATE,
          stderr: PRIVATE,
          error: PRIVATE,
        }),
      "other",
    ],
    ["a generic provider failure", () => new Error(PRIVATE), "other"],
    [
      "a non-SDK error named TimeoutError",
      () =>
        Object.assign(new Error(`${PRIVATE}: ${SDK_TEXT.rpc_deadline}`), {
          name: "TimeoutError",
        }),
      "TimeoutError",
    ],
  ] as const)(
    "omits the reader labels for %s",
    async (_case, makeError, errorName) => {
      for (const phase of ["start", "wait"] as const) {
        warn.mockClear();
        (phase === "start" ? start : wait).mockRejectedValueOnce(makeError());

        const response = await POST(post({ action: "list" }));

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({
          error: "workspace_unavailable",
        });
        const line = loggedRejection();
        expectNoLeak(line);
        expect(JSON.parse(line)).toEqual({
          ...unexpected("list"),
          error_name: errorName,
        });
      }
    },
  );

  it("does not label a timeout outside the reader run", async () => {
    // A connect-time SDK timeout on list keeps only the existing fields.
    jest
      .mocked(Sandbox.connect)
      .mockRejectedValueOnce(sdkTimeout("rpc_deadline"));

    await POST(post({ action: "list" }));

    expect(start).not.toHaveBeenCalled();
    expect(JSON.parse(loggedRejection())).toEqual({
      ...unexpected("list"),
      failed_step: "connect",
    });
  });

  it("returns a list without logging and rechecks the fence after the wait", async () => {
    const response = await POST(post({ action: "list", sandboxId: SANDBOX }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      state: "running",
      sandboxId: SANDBOX,
      root: "/home/user",
      environmentLabel: "Cloud",
      ...listing,
    });
    expect(warn).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledWith(expect.any(String), {
      ...READER_OPTIONS,
      background: true,
    });
    expect(assertCloudWorkspaceAvailable).toHaveBeenCalledTimes(3);
    expect(wait.mock.invocationCallOrder[0]).toBeLessThan(
      jest.mocked(assertCloudWorkspaceAvailable).mock.invocationCallOrder[2],
    );
  });

  it("does not start the reader when the post-connect fence refuses", async () => {
    jest
      .mocked(assertCloudWorkspaceAvailable)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(sdkTimeout("rpc_deadline"));

    await POST(post({ action: "list", sandboxId: SANDBOX }));

    expect(start).not.toHaveBeenCalled();
    expect(JSON.parse(loggedRejection())).toEqual({
      ...unexpected("list"),
      failed_step: "fence",
    });
  });

  it.each(["preview", "download"] as const)(
    "keeps the single foreground run for %s and adds no labels",
    async (action) => {
      wait.mockRejectedValueOnce(sdkTimeout("rpc_deadline"));
      const body = { action, sandboxId: SANDBOX, path: "report.txt" };

      const response = await POST(post(body));

      expect(response.status).toBe(503);
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith(
        workspaceReaderCommand(
          workspaceRequest.parse({ chatId: "chat", ...body }),
        ),
        READER_OPTIONS,
      );
      expect(wait).toHaveBeenCalledTimes(1);
      const line = loggedRejection();
      expectNoLeak(line);
      expect(JSON.parse(line)).toEqual({
        event: "workspace_files_request_rejected",
        status: 503,
        action,
        reason: "unexpected_error",
        stage: "workspace",
        error_name: "TimeoutError",
      });
    },
  );
});

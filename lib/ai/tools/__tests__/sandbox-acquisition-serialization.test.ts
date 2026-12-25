const mockGetSandboxWithFallbackGuard = jest.fn();
const mockResetSandbox = jest.fn();
const mockQuarantineLocalConnection = jest.fn();
const mockIsE2BSandbox = jest.fn();
const mockLoggerWarn = jest.fn();
let mockTrackSandboxUsage: ((sandbox: unknown) => void) | undefined;
const mockNetworkQuery = jest.fn();
const mockStartLeaseHeartbeat = jest.fn(() => ({ stop: async () => {} }));
const mockReleaseIdleLease = jest.fn(async () => true);
jest.mock("../utils/e2b-lease", () => ({
  ...jest.requireActual("../utils/e2b-lease"),
  startE2BSandboxLeaseHeartbeat: (...args: unknown[]) =>
    (mockStartLeaseHeartbeat as (...a: unknown[]) => unknown)(...args),
  releaseE2BSandboxIdleLeaseBestEffort: (...args: unknown[]) =>
    (mockReleaseIdleLease as (...a: unknown[]) => unknown)(...args),
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    query: mockNetworkQuery,
    mutation: jest.fn(async () => true),
  }),
}));

jest.mock("../run-terminal-cmd", () => ({
  createRunTerminalCmd: jest.fn(() => ({})),
}));
jest.mock("../interact-terminal-session", () => ({
  createInteractTerminalSession: jest.fn(() => ({})),
}));
jest.mock("../get-terminal-files", () => ({
  createGetTerminalFiles: jest.fn(() => ({})),
}));
jest.mock("../file", () => ({
  createFile: jest.fn(() => ({})),
  createFileEdit: jest.fn(() => ({})),
  createFileWrite: jest.fn(() => ({})),
}));
jest.mock("../web-search", () => ({ createWebSearch: jest.fn(() => ({})) }));
jest.mock("../open-url", () => ({ createOpenUrlTool: jest.fn(() => ({})) }));
jest.mock("../todo-write", () => ({ createTodoWrite: jest.fn(() => ({})) }));
jest.mock("../notes", () => ({
  createCreateNote: jest.fn(() => ({})),
  createListNotes: jest.fn(() => ({})),
  createUpdateNote: jest.fn(() => ({})),
  createDeleteNote: jest.fn(() => ({})),
}));

jest.mock("../utils/hybrid-sandbox-manager", () => ({
  HybridSandboxManager: jest
    .fn()
    .mockImplementation((_userId, trackSandboxUsage, preference) => {
      mockTrackSandboxUsage = trackSandboxUsage;
      return {
        getEffectivePreference: () => preference,
        resetSandbox: mockResetSandbox,
        quarantineLocalConnection: mockQuarantineLocalConnection,
      };
    }),
}));

jest.mock("../utils/sandbox-manager", () => ({
  DefaultSandboxManager: jest.fn(() => ({
    getEffectivePreference: () => "e2b",
  })),
}));

jest.mock("../utils/sandbox-types", () => ({
  isE2BSandbox: (...args: unknown[]) => mockIsE2BSandbox(...args),
  isCentrifugoSandbox: (...args: unknown[]) => !mockIsE2BSandbox(...args),
  getCloudSandboxProviderForInstance: (
    sandbox: { provider?: string } | null,
  ) => (sandbox?.provider === "e2b" ? sandbox.provider : null),
}));

jest.mock("../utils/sandbox-fallback", () => ({
  getSandboxWithFallbackGuard: (...args: unknown[]) =>
    mockGetSandboxWithFallbackGuard(...args),
}));

const mockGetSandboxUploadedFileUrl = jest.fn();
jest.mock("../utils/sandbox-file-uploader", () => ({
  ...jest.requireActual("../utils/sandbox-file-uploader"),
  getSandboxUploadedFileUrl: (...args: unknown[]) =>
    mockGetSandboxUploadedFileUrl(...args),
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn() },
  getPostHogBooleanFlagDecisionForUser: jest.fn(async () => true),
}));
jest.mock("@/lib/logger", () => ({
  logger: { warn: (...args: unknown[]) => mockLoggerWarn(...args) },
}));

import { createTools } from "..";
import { createRunTerminalCmd } from "../run-terminal-cmd";
import { createOpenUrlTool } from "../open-url";
import { createFile } from "../file";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import { e2bCostPerMs } from "../utils/e2b-cost";
import {
  CLOUD_WORKSPACE_SIZES,
  rememberE2BSandboxBilledResources,
} from "../utils/e2b-workspace-size";

const E2B_COST_PER_MS = e2bCostPerMs(CLOUD_WORKSPACE_SIZES.standard);

describe("sandbox acquisition serialization", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getPostHogBooleanFlagDecisionForUser).mockResolvedValue(true);
    mockResetSandbox.mockResolvedValue(undefined);
    mockQuarantineLocalConnection.mockResolvedValue(undefined);
    mockIsE2BSandbox.mockReturnValue(false);
    mockTrackSandboxUsage = undefined;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const toolsFor = (
    mode: "agent" | "ask",
    policy: Parameters<typeof createTools>[22],
  ) => {
    const args: Parameters<typeof createTools> = [
      "user-1",
      "chat-1",
      {} as never,
      mode,
      {} as never,
    ];
    args[22] = policy;
    return Object.keys(createTools(...args).tools);
  };

  it("exposes manage_schedules only to Agent runs whose caller allows schedules", () => {
    expect(toolsFor("agent", { scheduleTools: {} })).toContain(
      "manage_schedules",
    );
    expect(toolsFor("agent", {})).not.toContain("manage_schedules");
    expect(toolsFor("ask", { scheduleTools: {} })).not.toContain(
      "manage_schedules",
    );
  });

  it("exposes compose_bounty_report only to Agent runs whose flag is on", () => {
    expect(toolsFor("agent", {})).not.toContain("compose_bounty_report");
    expect(
      toolsFor("agent", { findingBountyReportToolsEnabled: false }),
    ).not.toContain("compose_bounty_report");
    expect(
      toolsFor("ask", { findingBountyReportToolsEnabled: true }),
    ).not.toContain("compose_bounty_report");
    expect(
      toolsFor("agent", { findingBountyReportToolsEnabled: true }),
    ).toContain("compose_bounty_report");
  });

  it("gives only opted-in runs one preview URL resolver across tool rebuilds", () => {
    const args: Parameters<typeof createTools> = [
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
    ];
    const lastResolver = () => jest.mocked(createFile).mock.calls.at(-1)![2];

    const plain = createTools(...args);
    expect(lastResolver()).toBeUndefined();
    expect(plain.renewFileViewPreviewImageUrls).toBeUndefined();

    args[22] = { renewFileViewPreviewUrls: true };
    const run = createTools(...args);
    const resolver = lastResolver();
    expect(resolver).toBeDefined();
    run.getToolsForModel("model-grok-4.6-bedrock");
    expect(lastResolver()).toBe(resolver);
    expect(run.renewFileViewPreviewImageUrls).toBe(
      resolver!.renewProviderMessages,
    );
  });

  it("renews only the run's owner-checked user images through the run user's signer", async () => {
    const amzDate = (ms: number) =>
      new Date(ms)
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}/, "");
    const upload = (signedAtMs: number, sig: string) =>
      `https://files.s3.us-east-1.amazonaws.com/user-1/up.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=${amzDate(signedAtMs)}&X-Amz-Expires=900&X-Amz-Signature=${sig}`;
    const expired = upload(Date.now() - 3_600_000, "old");
    const fresh = upload(Date.now() - 1_000, "new");
    mockGetSandboxUploadedFileUrl.mockResolvedValue(fresh);
    const signal = new AbortController().signal;
    const args: Parameters<typeof createTools> = [
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
    ];
    args[20] = "run-1";
    const userTurn = (url: string) => [
      {
        role: "user" as const,
        content: [{ type: "file" as const, mediaType: "image/png", data: url }],
      },
    ];

    // Without the durable-run opt-in, provenance is ignored.
    args[22] = {
      ownerCheckedUserImageUrls: [{ fileId: "file-up", url: expired }],
    };
    const plain = createTools(...args);
    expect(plain.renewUserImageUiMessages).toBeUndefined();

    args[22] = {
      renewFileViewPreviewUrls: true,
      signal,
      ownerCheckedUserImageUrls: [{ fileId: "file-up", url: expired }],
    };
    const run = createTools(...args);
    const sent = await run.renewFileViewPreviewImageUrls!(userTurn(expired));

    expect(JSON.stringify(sent)).toContain(fresh);
    expect(mockGetSandboxUploadedFileUrl).toHaveBeenCalledTimes(1);
    expect(mockGetSandboxUploadedFileUrl).toHaveBeenCalledWith({
      fileId: "file-up",
      userId: "user-1",
      signal,
    });
    expect(phLogger.event).toHaveBeenCalledWith("user_image_url_renewal", {
      trigger_run_id: "run-1",
      surface: "provider_request",
      expired_image_count: 1,
      renewed_image_count: 1,
      reused_image_count: 0,
      failed_image_count: 0,
      lookup_count: 1,
      event_version: 1,
    });
  });

  it.each(["PREVIEW", "PRODUCTION"])(
    "builds %s parent tools without CAPTCHA hooks, flag lookups or connected-browser setup",
    async (environment) => {
      const originalEnv = process.env;
      // A leftover provider key must not re-enable any solver path.
      process.env = { ...originalEnv, TWOCAPTCHA_API_KEY: "test-provider-key" };
      const args: Parameters<typeof createTools> = [
        "user-1",
        "chat-1",
        {} as never,
        "agent",
        {} as never,
      ];
      args[9] = "service-key";
      args[20] = "run-1";
      args[22] = { environment };
      try {
        const created = createTools(...args);
        const context = jest.mocked(createRunTerminalCmd).mock.calls.at(-1)![0];
        expect(Object.keys(context).join(" ")).not.toMatch(
          /captcha|challenge/i,
        );
        expect(Object.keys(created).join(" ")).not.toMatch(/captcha/i);
        expect(created.tools.browser_handoff).toBeDefined();
        const run = jest.fn();
        const target = {
          commands: { run },
          sandboxKind: "centrifugo",
          supportsCommandStdin: () => true,
          getConnectionInfo: () => ({ connectionId: "local" }),
          isWindows: () => false,
        } as never;
        expect(await context.browserSessions!.prepare(target)).toEqual({});
        expect(run).not.toHaveBeenCalled();
        expect(getPostHogBooleanFlagDecisionForUser).not.toHaveBeenCalled();
        await created.cleanupBrowserSessions();
      } finally {
        process.env = originalEnv;
      }
    },
  );

  it("dispatches parent delegation and child tools without a scope lookup", async () => {
    const execute = jest.fn().mockResolvedValue({ result: "completed" });
    mockNetworkQuery.mockRejectedValue(new Error("scope storage unavailable"));
    const args: Parameters<typeof createTools> = [
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
    ];
    args[22] = {
      additionalTools: () => ({ delegate_task: { execute } as never }),
    };
    const { tools, getToolsForModel } = createTools(...args);
    const input = { task: "bounded offline analysis" };
    await tools.delegate_task.execute!(input, {
      toolCallId: "parent",
      messages: [],
    });
    await getToolsForModel("test-model").delegate_task.execute!(input, {
      toolCallId: "child",
      messages: [],
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(mockNetworkQuery).not.toHaveBeenCalled();
  });

  it.each(["ask", "agent"] as const)(
    "hands the runtime Reader meter to open_url in %s mode",
    (mode) => {
      const originalKey = process.env.JINA_API_KEY;
      process.env.JINA_API_KEY = "test-key";
      try {
        const onReaderUsage = jest.fn();
        const args: Parameters<typeof createTools> = [
          "user-1",
          "chat-1",
          {} as never,
          mode,
          {} as never,
        ];
        args[22] = { onReaderUsage };
        createTools(...args);
        const contexts = jest
          .mocked(createOpenUrlTool)
          .mock.calls.map(([context]) => context);
        expect(contexts.length).toBeGreaterThan(0);
        for (const context of contexts) {
          expect(context?.onReaderUsage).toBe(onReaderUsage);
        }
      } finally {
        if (originalKey === undefined) delete process.env.JINA_API_KEY;
        else process.env.JINA_API_KEY = originalKey;
      }
    },
  );

  it.each([
    ["agent", "e2b", true],
    ["agent", undefined, true],
    ["agent", "desktop", false],
    ["agent", "connection-1", false],
    ["ask", "e2b", false],
  ] as const)(
    "includes network context for %s/%s only when executing in E2B",
    async (mode, preference, expected) => {
      mockNetworkQuery.mockResolvedValue({
        policy: { mode: "offline", allow: [] },
        revision: 1,
        status: "ready",
      });
      const { cloudNetworkPrompt } = createTools(
        "user-1",
        "chat-1",
        {} as never,
        mode,
        {} as never,
        [],
        false,
        undefined,
        preference,
        "test-service-key",
      );
      const prompt = await cloudNetworkPrompt();
      if (expected) expect(prompt).toContain("Saved access: No internet");
      else {
        expect(prompt).toBe("");
        expect(mockNetworkQuery).not.toHaveBeenCalled();
      }
    },
  );

  it("does not let a pre-reset acquisition replace the refreshed sandbox", async () => {
    let resolveFirst!: (value: { sandbox: { id: string } }) => void;
    const firstAcquisition = new Promise<{ sandbox: { id: string } }>(
      (resolve) => {
        resolveFirst = resolve;
      },
    );
    mockGetSandboxWithFallbackGuard
      .mockReturnValueOnce(firstAcquisition)
      .mockResolvedValueOnce({ sandbox: { id: "refreshed" } });
    const { ensureSandbox } = createTools(
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
      undefined,
      true,
      undefined,
      "e2b",
      "service-key",
    );

    const original = ensureSandbox();
    await Promise.resolve();
    const refresh = ensureSandbox({ refresh: true, reason: "health_check" });
    const joinedAfterRefresh = ensureSandbox();
    resolveFirst({ sandbox: { id: "original" } });

    await expect(original).resolves.toEqual({ id: "original" });
    await expect(refresh).resolves.toEqual({ id: "refreshed" });
    await expect(joinedAfterRefresh).resolves.toEqual({ id: "refreshed" });
    expect(mockResetSandbox).toHaveBeenCalledWith("health_check");
    expect(mockGetSandboxWithFallbackGuard).toHaveBeenCalledTimes(2);
    expect(mockResetSandbox.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockGetSandboxWithFallbackGuard.mock.invocationCallOrder[0],
    );
  });

  it("never keeps a lease alive for a sandbox published after run-end cleanup", async () => {
    mockIsE2BSandbox.mockImplementation(
      (sandbox: { provider?: string } | null) => sandbox?.provider === "e2b",
    );
    const args: Parameters<typeof createTools> = [
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
    ];
    args[8] = "e2b";
    args[9] = "service-key";
    args[20] = "run-1";
    args[22] = { keepE2BLeaseAliveForRun: true };
    const { stopE2BSandboxRunLeaseHeartbeat } = createTools(...args);
    await stopE2BSandboxRunLeaseHeartbeat();

    // A slow acquisition (e.g. the turn-start inventory) lands after cleanup.
    const late = { provider: "e2b", sandboxId: "late" };
    mockTrackSandboxUsage?.(late);

    expect(mockStartLeaseHeartbeat).not.toHaveBeenCalled();
    expect(mockReleaseIdleLease).toHaveBeenCalledWith(late);
  });

  it("closes the run lease before a pending heartbeat stop settles", async () => {
    mockIsE2BSandbox.mockImplementation(
      (sandbox: { provider?: string } | null) => sandbox?.provider === "e2b",
    );
    let finishStop!: () => void;
    mockStartLeaseHeartbeat.mockImplementationOnce(() => ({
      stop: () => new Promise<void>((resolve) => (finishStop = resolve)),
    }));
    const args: Parameters<typeof createTools> = [
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
    ];
    args[8] = "e2b";
    args[9] = "service-key";
    args[20] = "run-1";
    args[22] = { keepE2BLeaseAliveForRun: true };
    const { stopE2BSandboxRunLeaseHeartbeat } = createTools(...args);
    mockTrackSandboxUsage?.({ provider: "e2b", sandboxId: "first" });
    expect(mockStartLeaseHeartbeat).toHaveBeenCalledTimes(1);

    const cleanup = stopE2BSandboxRunLeaseHeartbeat();
    // A late client publishes while the heartbeat stop is still pending.
    const late = { provider: "e2b", sandboxId: "late" };
    mockTrackSandboxUsage?.(late);
    expect(mockStartLeaseHeartbeat).toHaveBeenCalledTimes(1);
    expect(mockReleaseIdleLease).toHaveBeenCalledWith(late);

    finishStop();
    await cleanup;
  });

  it("accounts for E2B runtime", async () => {
    jest.useFakeTimers();
    mockIsE2BSandbox.mockImplementation(
      (sandbox: { provider?: string } | null) => sandbox?.provider === "e2b",
    );
    const { getSandboxSessionCost, getSandboxSessionUsage } = createTools(
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
      undefined,
      true,
      undefined,
      "e2b",
      "service-key",
    );

    mockTrackSandboxUsage?.({ provider: "e2b" });
    jest.advanceTimersByTime(1_000);

    await expect(getSandboxSessionCost()).resolves.toBeCloseTo(
      E2B_COST_PER_MS * 1_000,
      12,
    );
    await expect(getSandboxSessionUsage()).resolves.toEqual({
      totalCostDollars: E2B_COST_PER_MS * 1_000,
      e2bRuntimeMs: 1_000,
      e2bCostDollars: E2B_COST_PER_MS * 1_000,
    });
  });

  it.each(["e2b"])(
    "does not charge shared %s runtime to a child agent",
    async (provider) => {
      jest.useFakeTimers();
      mockIsE2BSandbox.mockImplementation(
        (sandbox: { provider?: string } | null) => sandbox?.provider === "e2b",
      );
      const { getSandboxSessionCost, getSandboxSessionUsage } = createTools(
        "user-1",
        "chat-1",
        {} as never,
        "agent",
        {} as never,
        undefined,
        true,
        undefined,
        "e2b",
        "service-key",
        undefined,
        undefined,
        "pro",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "run-1",
        undefined,
        { chargeSandboxRuntime: false },
      );

      mockTrackSandboxUsage?.({ provider });
      jest.advanceTimersByTime(5_000);

      await expect(getSandboxSessionCost()).resolves.toBe(0);
      await expect(getSandboxSessionUsage()).resolves.toEqual({
        totalCostDollars: 0,
        e2bRuntimeMs: 0,
        e2bCostDollars: 0,
      });
    },
  );

  it("does not reset or duplicate runtime when reconnecting the same provider", async () => {
    jest.useFakeTimers();
    const { getSandboxSessionUsage } = createTools(
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
      undefined,
      true,
      undefined,
      "e2b",
      "service-key",
    );
    mockTrackSandboxUsage?.({ provider: "e2b", sandboxId: "e2b-1" });
    jest.advanceTimersByTime(2_000);
    mockTrackSandboxUsage?.({ provider: "e2b", sandboxId: "e2b-1" });
    jest.advanceTimersByTime(3_000);
    await expect(getSandboxSessionUsage()).resolves.toMatchObject({
      e2bRuntimeMs: 5_000,
      e2bCostDollars: 5_000 * E2B_COST_PER_MS,
    });
  });

  it("charges each reconnected workspace client at its own size", async () => {
    jest.useFakeTimers();
    mockIsE2BSandbox.mockImplementation(
      (sandbox: { provider?: string } | null) => sandbox?.provider === "e2b",
    );
    const { getSandboxSessionUsage } = createTools(
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
      undefined,
      true,
      undefined,
      "e2b",
      "service-key",
    );
    const standard = { provider: "e2b", sandboxId: "e2b-1" };
    const performance = { provider: "e2b", sandboxId: "e2b-1" };
    rememberE2BSandboxBilledResources(standard, CLOUD_WORKSPACE_SIZES.standard);
    rememberE2BSandboxBilledResources(
      performance,
      CLOUD_WORKSPACE_SIZES.performance,
    );

    mockTrackSandboxUsage?.(standard);
    jest.advanceTimersByTime(2_000);
    mockTrackSandboxUsage?.(performance);
    jest.advanceTimersByTime(3_000);

    const usage = await getSandboxSessionUsage();
    expect(usage.e2bRuntimeMs).toBe(5_000);
    expect(usage.e2bCostDollars).toBeCloseTo(
      2_000 * E2B_COST_PER_MS +
        3_000 * e2bCostPerMs(CLOUD_WORKSPACE_SIZES.performance),
      12,
    );
  });

  it("stops cloud runtime billing while a non-cloud sandbox is active", async () => {
    jest.useFakeTimers();
    mockIsE2BSandbox.mockImplementation(
      (sandbox: { provider?: string } | null) => sandbox?.provider === "e2b",
    );
    const { getSandboxSessionUsage } = createTools(
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
      undefined,
      true,
      undefined,
      "e2b",
      "service-key",
    );

    mockTrackSandboxUsage?.({ provider: "e2b" });
    jest.advanceTimersByTime(1_000);
    mockTrackSandboxUsage?.({ provider: "local" });
    jest.advanceTimersByTime(2_000);
    mockTrackSandboxUsage?.({ provider: "e2b" });
    jest.advanceTimersByTime(3_000);

    await expect(getSandboxSessionUsage()).resolves.toEqual({
      totalCostDollars: E2B_COST_PER_MS * 4_000,
      e2bRuntimeMs: 4_000,
      e2bCostDollars: E2B_COST_PER_MS * 4_000,
    });
  });

  it("omits the login-save handler when allowSavedLoginSaves is false while keeping loadSavedLogins", async () => {
    const { BrowserSessions } =
      require("../utils/browser-sessions") as typeof import("../utils/browser-sessions");
    const { SavedLoginRedactor } =
      require("@/lib/saved-logins/shared/redactor") as typeof import("@/lib/saved-logins/shared/redactor");
    const setHandlerSpy = jest.spyOn(
      BrowserSessions.prototype,
      "setLoginSaveHandler",
    );
    const load = jest.fn(async () => "loaded-context");
    const savedLogins = {
      redactor: new SavedLoginRedactor(),
      saveFromHandoff: jest.fn(async () => "settled" as const),
      load,
    };
    const e2bSandbox = { provider: "e2b", sandboxId: "e2b-sched" };
    mockIsE2BSandbox.mockImplementation((s: unknown) => s === e2bSandbox);
    mockGetSandboxWithFallbackGuard.mockResolvedValue({ sandbox: e2bSandbox });

    try {
      const scheduled = createTools(
        "user-1",
        "chat-1",
        {} as never,
        "agent",
        {} as never,
        undefined,
        true,
        undefined,
        "e2b",
        "service-key",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "run-scheduled",
        undefined,
        { savedLogins, allowSavedLoginSaves: false },
      );
      expect(setHandlerSpy).not.toHaveBeenCalled();
      await expect(scheduled.loadSavedLogins()).resolves.toBe("loaded-context");
      expect(load).toHaveBeenCalledTimes(1);

      createTools(
        "user-1",
        "chat-1",
        {} as never,
        "agent",
        {} as never,
        undefined,
        true,
        undefined,
        "e2b",
        "service-key",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "run-interactive",
        undefined,
        { savedLogins, allowSavedLoginSaves: true },
      );
      expect(setHandlerSpy).toHaveBeenCalledTimes(1);
    } finally {
      setHandlerSpy.mockRestore();
    }
  });

  it("pauses the run lease heartbeat and releases E2B idle lease during waits, then restarts after resume", async () => {
    const stopFirst = jest.fn(async () => {});
    const stopSecond = jest.fn(async () => {});
    mockStartLeaseHeartbeat
      .mockReturnValueOnce({ stop: stopFirst })
      .mockReturnValueOnce({ stop: stopSecond });
    const e2bSandbox = { provider: "e2b", sandboxId: "e2b-wait" };
    mockIsE2BSandbox.mockImplementation((s: unknown) => s === e2bSandbox);

    const created = createTools(
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
      undefined,
      true,
      undefined,
      "e2b",
      "service-key",
      undefined,
      undefined,
      "pro",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "run-wait",
      undefined,
      { keepE2BLeaseAliveForRun: true },
    );

    mockTrackSandboxUsage?.(e2bSandbox);
    expect(mockStartLeaseHeartbeat).toHaveBeenCalledTimes(1);
    // What background work, such as a terminal's reconnect, waits for.
    const { whenNoHumanWait } =
      jest.mocked(createRunTerminalCmd).mock.lastCall![0];
    await whenNoHumanWait!();

    await created.suspendE2BSandboxLeaseForWait();
    const waitsOver = jest.fn();
    void whenNoHumanWait!().then(waitsOver);
    expect(stopFirst).toHaveBeenCalledTimes(1);
    expect(mockReleaseIdleLease).toHaveBeenCalledWith(e2bSandbox);

    // Nested wait does not restart the heartbeat prematurely when only one resumes.
    await created.suspendE2BSandboxLeaseForWait();
    created.resumeE2BSandboxLeaseAfterWait();
    expect(mockStartLeaseHeartbeat).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(waitsOver).not.toHaveBeenCalled();

    created.resumeE2BSandboxLeaseAfterWait();
    expect(mockStartLeaseHeartbeat).toHaveBeenCalledTimes(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(waitsOver).toHaveBeenCalledTimes(1);

    // A run that ends during a wait must not wake the sandbox afterwards.
    await created.suspendE2BSandboxLeaseForWait();
    const lateWork = expect(whenNoHumanWait!()).rejects.toThrow("ended");
    await created.stopE2BSandboxRunLeaseHeartbeat();
    expect(stopSecond).toHaveBeenCalledTimes(1);
    await lateWork;
  });

  it("releases a late-published E2B client during a wait and joins an in-flight suspension heartbeat stop at run end", async () => {
    let resolveStop!: () => void;
    const stopPromise = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });
    const stopFirst = jest.fn(() => stopPromise);
    mockStartLeaseHeartbeat.mockReturnValueOnce({ stop: stopFirst });
    const firstSandbox = { provider: "e2b", sandboxId: "e2b-first" };
    const lateSandbox = { provider: "e2b", sandboxId: "e2b-late" };
    mockIsE2BSandbox.mockImplementation(
      (s: unknown) => s === firstSandbox || s === lateSandbox,
    );

    const created = createTools(
      "user-1",
      "chat-1",
      {} as never,
      "agent",
      {} as never,
      undefined,
      true,
      undefined,
      "e2b",
      "service-key",
      undefined,
      undefined,
      "pro",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "run-wait-race",
      undefined,
      { keepE2BLeaseAliveForRun: true },
    );

    mockTrackSandboxUsage?.(firstSandbox);
    const suspendPromise = created.suspendE2BSandboxLeaseForWait();

    // A late client published while suspended must get its idle lease shortened immediately.
    mockTrackSandboxUsage?.(lateSandbox);
    expect(mockReleaseIdleLease).toHaveBeenCalledWith(lateSandbox);
    expect(mockStartLeaseHeartbeat).toHaveBeenCalledTimes(1);

    // Run-end stop must wait for the in-flight suspension heartbeat stop before returning.
    let runEndStopped = false;
    const runEndStopPromise = created
      .stopE2BSandboxRunLeaseHeartbeat()
      .then(() => {
        runEndStopped = true;
      });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(runEndStopped).toBe(false);

    resolveStop();
    await Promise.all([suspendPromise, runEndStopPromise]);
    expect(runEndStopped).toBe(true);
  });
});

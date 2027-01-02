import type { NextRequest } from "next/server";
import { accessLocalWorkspaceFiles } from "@/lib/sandbox/local-workspace-files";
import { resolveProjectExecutionContext } from "@/lib/chat/project-context";
import { getConvexClient } from "@/lib/db/convex-client";
import { GET, POST } from "../route";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getChatById, getProjectById } from "@/lib/db/actions";
import { accessCloudWorkspaceFiles } from "@/lib/sandbox/cloud-workspace-files";
import {
  assertUserCanAccessChatHistory,
  assertUserCanMakeCostIncurringRequest,
} from "@/lib/suspensions";
import { ChatSDKError } from "@/lib/errors";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { WorkspaceFileError } from "@/lib/sandbox/workspace-files";
import { recordAttachmentCommandReceiver } from "@/lib/ai/tools/utils/attachment-download-diagnostics";
import {
  LocalCommandDispatchError,
  LocalCommandRelayUnsubscribedError,
} from "@/lib/ai/tools/utils/local-sandbox-errors";
import type {
  PublishUncertainty,
  ReceiverCleanupReason,
} from "@/lib/centrifugo/receiver-diagnostics";
import { SandboxError, TimeoutError } from "@/lib/ai/tools/utils/e2b-errors";
import { CloudWorkspaceUnavailableError } from "@/lib/ai/tools/utils/cloud-workspace-guard";

jest.mock("@/lib/sandbox/local-workspace-files", () => ({
  accessLocalWorkspaceFiles: jest.fn(),
}));
jest.mock("@/lib/chat/project-context", () => ({
  resolveProjectExecutionContext: jest.fn().mockResolvedValue({}),
}));
jest.mock("@/lib/rate-limit/redis", () => ({ createRedisClient: jest.fn() }));

jest.mock("@/lib/auth/get-user-id", () => ({ getUserIDAndPro: jest.fn() }));
jest.mock("@/lib/db/actions", () => ({
  getChatById: jest.fn(),
  getProjectById: jest.fn(),
}));
jest.mock("@/lib/db/convex-client", () => ({ getConvexClient: jest.fn() }));
jest.mock("@/lib/sandbox/cloud-workspace-files", () => ({
  accessCloudWorkspaceFiles: jest.fn(),
}));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(),
  assertUserCanAccessChatHistory: jest.fn(),
}));
// The SDK's template builder imports an ESM parser unused by error handling.
jest.mock("dockerfile-ast", () => ({}), { virtual: true });
// Lets the history-guard tests below load the real shared guard.
jest.mock("server-only", () => ({}), { virtual: true });

jest.mock("next/server", () => ({
  NextResponse: {
    // Serializes eagerly, like the real response, so encoding failures throw.
    json: (body: unknown, init?: ResponseInit) => {
      const text = JSON.stringify(body);
      return {
        status: init?.status ?? 200,
        headers: new Headers(init?.headers),
        json: async () => JSON.parse(text),
      };
    },
  },
}));
const makeRequest = (
  url: string,
  body?: unknown,
  signal = new AbortController().signal,
) =>
  ({
    nextUrl: new URL(url),
    headers: new Headers({ origin: "https://preview.example" }),
    signal,
    text: async () => JSON.stringify(body),
  }) as unknown as NextRequest;
const request = (values = {}) =>
  makeRequest("https://preview.example/api/workspace-files", {
    chatId: "chat",
    action: "list",
    ...values,
  });
beforeEach(() => {
  jest.resetAllMocks();
  process.env.CONVEX_SERVICE_ROLE_KEY = "test";
  jest.mocked(getConvexClient).mockReturnValue({
    query: jest.fn(async (_ref, args) => args.preference),
  } as any);
  jest
    .mocked(
      require("@/lib/chat/project-context").resolveProjectExecutionContext,
    )
    .mockResolvedValue({});
  jest
    .mocked(accessLocalWorkspaceFiles)
    .mockResolvedValue({ state: "disconnected", environmentLabel: "Local" });
  jest.mocked(getUserIDAndPro).mockResolvedValue({
    userId: "owner",
    subscription: "pro",
    emailVerified: true,
  });
  jest
    .mocked(getChatById)
    .mockResolvedValue({ user_id: "owner", sandbox_type: "e2b" } as any);
  jest
    .mocked(accessCloudWorkspaceFiles)
    .mockResolvedValue({ state: "missing" });
});

it("keeps capability discovery separate from live sandbox access", async () => {
  const response = await GET(
    makeRequest("https://preview.example/api/workspace-files?chatId=chat"),
  );
  expect(await response.json()).toEqual({ enabled: true });
  expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();
});
it("preserves history-access denials without exposing internal details", async () => {
  jest
    .mocked(assertUserCanAccessChatHistory)
    .mockRejectedValue(
      new ChatSDKError("forbidden:chat", "private denial detail"),
    );
  const response = await GET(
    makeRequest("https://preview.example/api/workspace-files?chatId=chat"),
  );
  expect(response.status).toBe(403);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await response.json()).toEqual({ error: "forbidden" });
  expect(getChatById).not.toHaveBeenCalled();
  expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();
});
it("rejects another user's chat before sandbox access", async () => {
  jest.mocked(getChatById).mockResolvedValue({ user_id: "other" } as any);
  expect((await POST(request())).status).toBe(404);
  expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();
  expect(accessLocalWorkspaceFiles).not.toHaveBeenCalled();
});
it("preserves subscription and suspension gates", async () => {
  jest.mocked(getUserIDAndPro).mockResolvedValue({
    userId: "owner",
    subscription: "free",
    emailVerified: true,
  });
  expect((await POST(request())).status).toBe(403);
  jest.mocked(getUserIDAndPro).mockResolvedValue({
    userId: "owner",
    subscription: "pro",
    emailVerified: true,
  });
  jest
    .mocked(assertUserCanMakeCostIncurringRequest)
    .mockRejectedValue(new ChatSDKError("forbidden:chat", "blocked"));
  expect((await POST(request())).status).toBe(403);
  expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();
});
it("never probes cloud for a Desktop task and rejects traversal and unpinned downloads", async () => {
  jest
    .mocked(getChatById)
    .mockResolvedValue({ user_id: "owner", sandbox_type: "desktop" } as any);
  expect(await (await POST(request())).json()).toEqual({
    state: "disconnected",
    environmentLabel: "Local",
  });
  expect((await POST(request({ path: "../secret" }))).status).toBe(400);
  jest
    .mocked(getChatById)
    .mockResolvedValue({ user_id: "owner", sandbox_type: "e2b" } as any);
  expect(
    (await POST(request({ action: "download", path: "report.txt" }))).status,
  ).toBe(400);
  expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();
});
it("returns private responses and suppresses raw provider errors", async () => {
  jest
    .mocked(accessCloudWorkspaceFiles)
    .mockRejectedValue(new Error("SECRET provider URL"));
  const response = await POST(request());
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ error: "workspace_unavailable" });
});
it("bounds repeated workspace access before calling the provider", async () => {
  jest
    .mocked(createRedisClient)
    .mockReturnValue({ eval: async () => 121 } as any);
  const response = await POST(request());
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({ error: "rate_limited" });
  expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();
});

it("normalizes a legacy Desktop connection before checking its linked project folder", async () => {
  jest.mocked(getChatById).mockResolvedValue({
    user_id: "owner",
    sandbox_type: "legacy-session",
    project_id: "project",
  } as any);
  jest
    .mocked(getProjectById)
    .mockResolvedValue({ folder_path: "/Users/test/project" } as any);
  jest
    .mocked(resolveProjectExecutionContext)
    .mockImplementation(
      jest.requireActual("@/lib/chat/project-context")
        .resolveProjectExecutionContext,
    );
  const query = jest.fn().mockResolvedValue("desktop-environment:machine");
  jest.mocked(getConvexClient).mockReturnValue({ query } as any);
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(query).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ userId: "owner", preference: "legacy-session" }),
  );
  expect(accessLocalWorkspaceFiles).toHaveBeenCalledWith(
    "owner",
    "desktop-environment:machine",
    expect.anything(),
    "/Users/test/project",
    expect.anything(),
  );
  expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();
});

describe("POST rejection diagnostics", () => {
  // Every user-controlled or identifying value below carries this marker.
  const MARKER = "7f3e9c";
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.mocked(getUserIDAndPro).mockResolvedValue({
      userId: `user-${MARKER}`,
      subscription: "pro",
      emailVerified: true,
    });
    jest.mocked(getChatById).mockResolvedValue({
      user_id: `user-${MARKER}`,
      sandbox_type: "e2b",
    } as any);
  });
  afterEach(() => warn.mockRestore());

  const sensitive = (values = {}) =>
    request({ chatId: `chat-${MARKER}`, ...values });
  const rawRequest = (text: string, origin = "https://preview.example") =>
    ({
      nextUrl: new URL(
        `https://preview.example/api/workspace-files?q=${MARKER}`,
      ),
      headers: new Headers({ origin }),
      text: async () => text,
    }) as unknown as NextRequest;
  const expectRejection = async (
    response: Response | Promise<Response>,
    status: number,
    error: string,
    fields: Record<string, unknown>,
    body: Record<string, unknown> = { error },
  ) => {
    const resolved = await response;
    expect(resolved.status).toBe(status);
    expect(await resolved.json()).toEqual(body);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).not.toContain(MARKER);
    expect(JSON.parse(line)).toEqual({
      event: "workspace_files_request_rejected",
      status,
      ...fields,
    });
    warn.mockClear();
  };

  it("names each request validation failure without request values", async () => {
    await expectRejection(
      POST(rawRequest("{}", `https://${MARKER}.example`)),
      403,
      "forbidden",
      { reason: "origin_mismatch" },
    );
    await expectRejection(
      POST(rawRequest(`"${MARKER}${"x".repeat(8192)}"`)),
      400,
      "invalid_request",
      { reason: "body_too_large" },
    );
    await expectRejection(
      POST(rawRequest(`{"${MARKER}":`)),
      400,
      "invalid_request",
      { reason: "malformed_json" },
    );
    await expectRejection(
      POST(sensitive({ action: "preview", path: `../${MARKER}` })),
      400,
      "invalid_request",
      {
        reason: "invalid_schema",
        action: "preview",
        field: "path",
        issue_code: "custom",
        issue_count: 1,
      },
    );
    // Unrecognized property names are user-controlled and must not be logged.
    await expectRejection(
      POST(sensitive({ action: MARKER, [MARKER]: MARKER })),
      400,
      "invalid_request",
      {
        reason: "invalid_schema",
        field: "action",
        issue_code: "invalid_value",
        issue_count: 2,
      },
    );
    await expectRejection(
      POST(sensitive({ action: "download", path: `${MARKER}.txt` })),
      400,
      "invalid_request",
      { reason: "sandbox_id_missing", action: "download" },
    );
    expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();
  });

  it("distinguishes access, history, subscription and cost-suspension gates", async () => {
    jest.mocked(getChatById).mockResolvedValueOnce({ user_id: "other" } as any);
    await expectRejection(POST(sensitive()), 404, "not_found", {
      reason: "chat_not_owned",
      stage: "chat",
      action: "list",
    });
    jest
      .mocked(assertUserCanAccessChatHistory)
      .mockRejectedValueOnce(
        new ChatSDKError("forbidden:chat", `suspended ${MARKER}`),
      );
    await expectRejection(POST(sensitive()), 403, "forbidden", {
      reason: "history_access_denied",
      stage: "history_access",
      action: "list",
      error_type: "forbidden",
      error_surface: "chat",
    });
    jest
      .mocked(assertUserCanMakeCostIncurringRequest)
      .mockRejectedValueOnce(
        new ChatSDKError("forbidden:chat", `suspended ${MARKER}`),
      );
    await expectRejection(POST(sensitive()), 403, "forbidden", {
      reason: "cost_suspended",
      stage: "cost_gate",
      action: "list",
      error_type: "forbidden",
      error_surface: "chat",
    });
    jest.mocked(getUserIDAndPro).mockResolvedValueOnce({
      userId: `user-${MARKER}`,
      subscription: "free",
      emailVerified: true,
    });
    await expectRejection(POST(sensitive()), 403, "subscription_required", {
      reason: "subscription_required",
      action: "list",
    });
    expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();
  });

  it("logs known sandbox codes and only a fixed fallback for provider errors", async () => {
    const preview = {
      action: "preview",
      sandboxId: `sbx-${MARKER}`,
      path: `${MARKER}.txt`,
    };
    jest
      .mocked(accessCloudWorkspaceFiles)
      .mockRejectedValueOnce(new WorkspaceFileError("file_too_large", 400));
    await expectRejection(POST(sensitive(preview)), 400, "file_too_large", {
      reason: "workspace_file_error",
      stage: "workspace",
      action: "preview",
      error_code: "file_too_large",
    });
    jest
      .mocked(accessCloudWorkspaceFiles)
      .mockRejectedValueOnce(
        new TypeError(`https://${MARKER}.e2b.dev/home/user/${MARKER}`),
      );
    await expectRejection(
      POST(sensitive(preview)),
      503,
      "workspace_unavailable",
      {
        reason: "unexpected_error",
        stage: "workspace",
        action: "preview",
        error_name: "TypeError",
      },
    );
  });

  it("adds adapter list diagnostics to the log without changing the public error", async () => {
    jest.mocked(accessCloudWorkspaceFiles).mockRejectedValueOnce(
      new WorkspaceFileError("unreadable_path", 400, {
        reader: "cloud",
        reader_phase: "entry_stat",
        os_error_category: "permission",
      }),
    );
    await expectRejection(
      POST(sensitive({ path: `${MARKER}/reports` })),
      400,
      "unreadable_path",
      {
        reason: "workspace_file_error",
        stage: "workspace",
        action: "list",
        error_code: "unreadable_path",
        reader: "cloud",
        reader_phase: "entry_stat",
        os_error_category: "permission",
      },
    );
  });

  it.each([
    ["cloud", "connect", undefined, accessCloudWorkspaceFiles],
    [
      "local",
      "run_reader",
      "desktop-environment:machine",
      accessLocalWorkspaceFiles,
    ],
  ] as const)(
    "labels an unexpected %s list failure with its last access step",
    async (reader, step, environment, access) => {
      jest.mocked(access).mockImplementation(async (...args: unknown[]) => {
        (args.at(-1) as { step?: string }).step = step;
        throw new Error(`https://${MARKER}.example/home/user/${MARKER}`);
      });
      await expectRejection(
        POST(sensitive({ environment, path: `${MARKER}/reports` })),
        503,
        "workspace_unavailable",
        {
          reason: "unexpected_error",
          stage: "workspace",
          action: "list",
          error_name: "other",
          reader,
          failed_step: step,
        },
      );
      // The same failure on a non-list action keeps the existing fields.
      await expectRejection(
        POST(sensitive({ environment, action: "preview", sandboxId: "sbx" })),
        503,
        "workspace_unavailable",
        {
          reason: "unexpected_error",
          stage: "workspace",
          action: "preview",
          error_name: "other",
        },
      );
    },
  );

  it("leaves out steps outside the closed vocabulary", async () => {
    jest
      .mocked(accessCloudWorkspaceFiles)
      .mockImplementationOnce(async (_userId, _region, _input, progress) => {
        (progress as { step?: string }).step = MARKER;
        throw new Error(MARKER);
      });
    await expectRejection(POST(sensitive()), 503, "workspace_unavailable", {
      reason: "unexpected_error",
      stage: "workspace",
      action: "list",
      error_name: "other",
      reader: "cloud",
    });
  });

  it("logs the Cloud resume failure step without exposing provider details", async () => {
    jest
      .mocked(accessCloudWorkspaceFiles)
      .mockImplementationOnce(
        async (_userId, _region, _input, progress = {}) => {
          progress.step = "connect";
          throw new Error(`https://${MARKER}.e2b.dev/home/user/${MARKER}`);
        },
      );

    await expectRejection(
      POST(sensitive({ action: "resume", sandboxId: `sbx-${MARKER}` })),
      503,
      "workspace_unavailable",
      {
        reason: "unexpected_error",
        stage: "workspace",
        action: "resume",
        error_name: "other",
        reader: "cloud",
        failed_step: "connect",
        connect_error_kind: "other_error",
        connect_reported_status: "none",
      },
    );
  });

  describe("Cloud recovery refusals", () => {
    const refuse = (
      access:
        typeof accessCloudWorkspaceFiles | typeof accessLocalWorkspaceFiles,
      fields: Record<string, unknown>,
      error = new CloudWorkspaceUnavailableError(),
    ) =>
      jest.mocked(access).mockImplementationOnce(async (...args: unknown[]) => {
        Object.assign(args.at(-1) as object, fields);
        throw error;
      });
    const existing = (action: string, recovery_reason = "unknown") => ({
      reason: "recovery_required",
      stage: "workspace",
      action,
      recovery_reason,
    });

    it.each([
      ["list", {}],
      ["resume", { sandboxId: `sbx-${MARKER}` }],
    ] as const)(
      "adds the step and validated phase when Cloud %s is refused before the fence",
      async (action, values) => {
        refuse(accessCloudWorkspaceFiles, {
          step: "lookup",
          recoveryWorkspacePhase: "cleanup",
        });
        await expectRejection(
          POST(sensitive({ action, ...values })),
          409,
          "recovery_required",
          {
            ...existing(action),
            failed_step: "lookup",
            recovery_workspace_phase: "cleanup",
          },
        );
      },
    );

    it("adds only the step for guard and fence refusals, keeping their reason", async () => {
      refuse(
        accessCloudWorkspaceFiles,
        { step: "lookup" },
        new CloudWorkspaceUnavailableError("state_unavailable"),
      );
      await expectRejection(POST(sensitive()), 409, "recovery_required", {
        ...existing("list", "state_unavailable"),
        failed_step: "lookup",
      });
      refuse(accessCloudWorkspaceFiles, {
        step: "fence",
        recoveryWorkspacePhase: "cleanup",
      });
      await expectRejection(POST(sensitive()), 409, "recovery_required", {
        ...existing("list"),
        failed_step: "fence",
      });
    });

    it.each(["e2b", MARKER])(
      "leaves out a phase outside the refusal vocabulary (%s)",
      async (phase) => {
        refuse(accessCloudWorkspaceFiles, {
          step: "lookup",
          recoveryWorkspacePhase: phase,
        });
        await expectRejection(POST(sensitive()), 409, "recovery_required", {
          ...existing("list"),
          failed_step: "lookup",
        });
      },
    );

    it("keeps other actions and Local readers to the existing fields", async () => {
      const known = { step: "lookup", recoveryWorkspacePhase: "cleanup" };
      refuse(accessCloudWorkspaceFiles, known);
      await expectRejection(
        POST(sensitive({ action: "preview", sandboxId: "sbx", path: "a" })),
        409,
        "recovery_required",
        existing("preview"),
      );
      refuse(accessLocalWorkspaceFiles, known);
      await expectRejection(
        POST(sensitive({ environment: "desktop-environment:machine" })),
        409,
        "recovery_required",
        existing("list"),
      );
    });
  });

  describe("Cloud resume connect failures", () => {
    const TARGET =
      "8d4da71ba7e364a143197488d6337964d111f0b73e1780471e78cbc3b01f267b";
    // Every case installs the adapter's target reader, so the cases without a
    // fingerprint below are controls rather than missing fixtures.
    const failCloudAt = (
      step: string,
      error: unknown,
      fingerprint: () => string | null = () => TARGET,
    ) =>
      jest
        .mocked(accessCloudWorkspaceFiles)
        .mockImplementation(async (_userId, _region, _input, progress = {}) => {
          (progress as { step?: string }).step = step;
          progress.connectTargetFingerprint = fingerprint;
          throw error;
        });
    const resume = () =>
      sensitive({ action: "resume", sandboxId: `sbx-${MARKER}` });
    const unexpected = {
      reason: "unexpected_error",
      stage: "workspace",
      action: "resume",
      reader: "cloud",
    };
    // Shapes as E2B's connect and Node fetch produce them; text stays private.
    const conflict = () =>
      Object.assign(
        new SandboxError(`409: Sandbox sbx-${MARKER} is in pausing state`),
        { statusCode: 409 },
      );
    const guestAgent = () =>
      Object.assign(
        new SandboxError(
          `409: Sandbox sbx-${MARKER} guest agent was not responding`,
        ),
        { statusCode: 409 },
      );
    const guestAgentFields = {
      ...unexpected,
      error_name: "other",
      failed_step: "connect",
      connect_error_kind: "sandbox_error",
      connect_reported_status: 409,
      connect_conflict_message_signal: "guest_agent_unresponsive",
    };
    const fetchFailed = () =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error(`read ECONNRESET ${MARKER}.e2b.app`), {
          code: "ECONNRESET",
        }),
      });

    it.each([
      [
        "an SDK conflict",
        conflict,
        {
          error_name: "other",
          connect_error_kind: "sandbox_error",
          connect_reported_status: 409,
          connect_conflict_message_signal: "pausing",
        },
      ],
      [
        "an SDK request timeout",
        () => new TimeoutError(`Request to ${MARKER}.e2b.app timed out`),
        {
          error_name: "TimeoutError",
          connect_error_kind: "timeout",
          connect_reported_status: "none",
        },
      ],
      [
        "a Node fetch transport failure",
        fetchFailed,
        {
          error_name: "TypeError",
          connect_error_kind: "other_error",
          connect_reported_status: "none",
          connect_type_error_signal: "fetch_failed",
          connect_transport_code: "ECONNRESET",
        },
      ],
    ])("adds closed context for %s", async (_label, error, fields) => {
      failCloudAt("connect", error());
      await expectRejection(POST(resume()), 503, "workspace_unavailable", {
        ...unexpected,
        failed_step: "connect",
        ...fields,
      });
    });

    it("names the connect target only for an SDK 409 guest-agent conflict", async () => {
      failCloudAt("connect", guestAgent());
      await expectRejection(POST(resume()), 503, "workspace_unavailable", {
        ...guestAgentFields,
        connect_target_fingerprint: TARGET,
      });
      // The same text outside the SDK's conflict class is not a trusted signal.
      failCloudAt(
        "connect",
        Object.assign(new Error("409: guest agent was not responding"), {
          statusCode: 409,
        }),
      );
      await expectRejection(POST(resume()), 503, "workspace_unavailable", {
        ...unexpected,
        error_name: "other",
        failed_step: "connect",
        connect_error_kind: "other_error",
        connect_reported_status: 409,
      });
    });

    it.each([
      [
        "throws",
        () => {
          throw new Error(MARKER);
        },
      ],
      ["has no valid target", () => null],
      ["returns a raw identifier", () => `sbx-${MARKER}`],
    ])(
      "keeps the existing guest-agent fields when the target reader %s",
      async (_label, fingerprint) => {
        failCloudAt("connect", guestAgent(), fingerprint);
        await expectRejection(
          POST(resume()),
          503,
          "workspace_unavailable",
          guestAgentFields,
        );
      },
    );

    it("keeps list connect and resume fence failures to the existing fields", async () => {
      failCloudAt("connect", guestAgent());
      await expectRejection(POST(sensitive()), 503, "workspace_unavailable", {
        ...unexpected,
        action: "list",
        error_name: "other",
        failed_step: "connect",
      });
      failCloudAt("fence", guestAgent());
      await expectRejection(POST(resume()), 503, "workspace_unavailable", {
        ...unexpected,
        error_name: "other",
        failed_step: "fence",
      });
      failCloudAt("connect", conflict());
      await expectRejection(POST(sensitive()), 503, "workspace_unavailable", {
        ...unexpected,
        action: "list",
        error_name: "other",
        failed_step: "connect",
      });
      failCloudAt("fence", fetchFailed());
      await expectRejection(POST(resume()), 503, "workspace_unavailable", {
        ...unexpected,
        error_name: "TypeError",
        failed_step: "fence",
      });
    });
  });

  it.each([
    ["raw target", () => MARKER],
    ["invalid digest", () => "a".repeat(63)],
    [
      "throwing reader",
      () => {
        throw new Error(MARKER);
      },
    ],
  ] as const)(
    "keeps the Cloud reader timeout labels without a usable hash (%s)",
    async (_name, targetFingerprint) => {
      const failure = new Error(MARKER);
      jest
        .mocked(accessCloudWorkspaceFiles)
        .mockImplementationOnce(
          async (_userId, _region, _input, progress = {}) => {
            progress.step = "run_reader";
            progress.cloudReaderTimeout = (error) =>
              error === failure
                ? {
                    phase: "start",
                    timeoutOrigin: "rpc_canceled",
                    targetFingerprint,
                  }
                : undefined;
            throw failure;
          },
        );
      await expectRejection(POST(sensitive()), 503, "workspace_unavailable", {
        reason: "unexpected_error",
        stage: "workspace",
        action: "list",
        reader: "cloud",
        error_name: "other",
        failed_step: "run_reader",
        cloud_reader_sdk_phase_v1: "start",
        cloud_reader_timeout_origin_v1: "rpc_canceled",
      });
    },
  );

  it("keeps Local resume warnings scoped to the existing fields", async () => {
    jest
      .mocked(accessLocalWorkspaceFiles)
      .mockImplementationOnce(
        async (_userId, _preference, _input, _root, progress = {}) => {
          progress.step = "run_reader";
          throw new Error(MARKER);
        },
      );

    await expectRejection(
      POST(
        sensitive({
          action: "resume",
          environment: "desktop-environment:machine",
          sandboxId: `sbx-${MARKER}`,
        }),
      ),
      503,
      "workspace_unavailable",
      {
        reason: "unexpected_error",
        stage: "workspace",
        action: "resume",
        error_name: "other",
      },
    );
  });

  describe("local reader dispatch failures", () => {
    const environment = "desktop-environment:machine";
    const unexpected = {
      reason: "unexpected_error",
      stage: "workspace",
      error_name: "other",
    };
    // Files shows its disconnected state and rechecks this same connection.
    const relayDisconnected = {
      error: "environment_disconnected",
      sandboxId: `conn-${MARKER}`,
    };
    const failLocalAt = (step: string, error: unknown) =>
      jest
        .mocked(accessLocalWorkspaceFiles)
        .mockImplementationOnce(async (...args: unknown[]) => {
          (args.at(-1) as { step?: string }).step = step;
          throw error;
        });
    // Records what the Centrifugo command receiver binds to its rejection.
    const withReceiver = <T extends Error>(
      error: T,
      reason: ReceiverCleanupReason,
      publicationStarted: boolean,
      publishCompleted: boolean,
      firstMessageObserved = false,
      publishUncertainty?: PublishUncertainty,
    ) => {
      recordAttachmentCommandReceiver(error, {
        publishUncertainty,
        reason,
        connectedObserved: true,
        subscribedObserved: true,
        publicationStarted,
        publishCompleted,
        firstMessageObserved,
      });
      return error;
    };
    const publishedDeadline = (firstMessageObserved: boolean) =>
      withReceiver(
        new LocalCommandDispatchError(
          new Error(`Command timeout connectionId=conn-${MARKER}`),
          true,
        ),
        "deadline",
        true,
        false,
        firstMessageObserved,
      );
    const publishedDeadlineFields = {
      reader_failure: "dispatch_error",
      reader_publication_started: true,
      reader_receiver_reason: "deadline",
      reader_publish_completed: false,
    };

    it.each([
      [
        "a published dispatch failure with its receiver cleanup",
        () =>
          withReceiver(
            new LocalCommandDispatchError(new Error(`wss://${MARKER}`), true),
            "disconnected",
            true,
            true,
          ),
        {
          reader_failure: "dispatch_error",
          reader_publication_started: true,
          reader_receiver_reason: "disconnected",
          reader_publish_completed: true,
        },
      ],
      [
        "a receiver deadline after a first command message",
        () => publishedDeadline(true),
        {
          ...publishedDeadlineFields,
          reader_first_message_observed: true,
        },
      ],
      [
        "a receiver deadline without a first command message",
        () => publishedDeadline(false),
        {
          ...publishedDeadlineFields,
          reader_first_message_observed: false,
        },
      ],
      [
        "a receiver deadline whose first-message receipt is unknown",
        () => publishedDeadline(null as unknown as boolean),
        publishedDeadlineFields,
      ],
      [
        "a published dispatch failure without receiver evidence",
        () => new LocalCommandDispatchError(new Error(MARKER), true),
        { reader_failure: "dispatch_error", reader_publication_started: true },
      ],
      [
        "a dispatch failure before any receiver ran",
        () => new LocalCommandDispatchError(new Error(MARKER), false),
        { reader_failure: "dispatch_error", reader_publication_started: false },
      ],
      [
        "an unsubscribed relay with its receiver cleanup",
        () =>
          withReceiver(
            new LocalCommandRelayUnsubscribedError(`conn-${MARKER}`),
            "unsubscribed",
            false,
            false,
          ),
        {
          reader_failure: "relay_unsubscribed",
          reader_publication_started: false,
          reader_receiver_reason: "unsubscribed",
          reader_publish_completed: false,
        },
        relayDisconnected,
      ],
      [
        "an unsubscribed relay without receiver evidence",
        () => new LocalCommandRelayUnsubscribedError(`conn-${MARKER}`),
        { reader_failure: "relay_unsubscribed" },
        relayDisconnected,
      ],
    ])(
      "logs only the known facts of %s",
      async (_case, makeError, fields, body = undefined) => {
        failLocalAt("run_reader", makeError());
        await expectRejection(
          POST(sensitive({ environment, path: `${MARKER}/reports` })),
          503,
          body ? "environment_disconnected" : "workspace_unavailable",
          {
            ...unexpected,
            action: "list",
            reader: "local",
            failed_step: "run_reader",
            ...fields,
          },
          body,
        );
      },
    );

    describe("with a recorded publish uncertainty", () => {
      const HTTP_503 = {
        dispatch_uncertain_stage_v1: "http_5xx",
        dispatch_uncertain_http_status_v1: 503,
      } as const;
      const uncertainDispatch = (
        uncertainty: object,
        {
          reason = "deadline" as ReceiverCleanupReason,
          publicationStarted = true,
          publishCompleted = false,
        } = {},
      ) =>
        withReceiver(
          new LocalCommandDispatchError(
            new Error(`Command timeout connectionId=conn-${MARKER}`),
            publicationStarted,
          ),
          reason,
          publicationStarted,
          publishCompleted,
          false,
          uncertainty as PublishUncertainty,
        );
      const expectListWarning = async (
        error: unknown,
        fields: Record<string, unknown>,
      ) => {
        failLocalAt("run_reader", error);
        await expectRejection(
          POST(sensitive({ environment, path: `${MARKER}/reports` })),
          503,
          "workspace_unavailable",
          {
            ...unexpected,
            action: "list",
            reader: "local",
            failed_step: "run_reader",
            reader_failure: "dispatch_error",
            ...fields,
          },
        );
      };
      const deadlineFields = {
        ...publishedDeadlineFields,
        reader_first_message_observed: false,
      };

      it.each([
        ["http_5xx", 500, 500],
        ["http_5xx", 599, 599],
        ["http_5xx", 499, undefined],
        ["http_5xx", 600, undefined],
        ["http_5xx", 500.5, undefined],
        ["http_5xx", MARKER, undefined],
        ["response_timeout", 503, undefined],
        ["response_unreadable", undefined, undefined],
        ["request_transport", undefined, undefined],
        ["request_timeout", undefined, undefined],
      ])(
        "bounds publication detail for %s and %s",
        async (stage, status, expected) => {
          await expectListWarning(
            uncertainDispatch({
              dispatch_uncertain_stage_v1: stage,
              dispatch_uncertain_http_status_v1: status,
              private_detail: MARKER,
            }),
            {
              ...deadlineFields,
              reader_publish_uncertain_stage_v1: stage,
              ...(expected && {
                reader_publish_uncertain_http_status_v1: expected,
              }),
            },
          );
        },
      );

      it("omits both fields unless this rejection's own deadline left the publish unconfirmed", async () => {
        await expectListWarning(
          uncertainDispatch({
            ...HTTP_503,
            dispatch_uncertain_stage_v1: MARKER,
          }),
          deadlineFields,
        );
        await expectListWarning(
          uncertainDispatch(HTTP_503, { publishCompleted: true }),
          { ...deadlineFields, reader_publish_completed: true },
        );
        await expectListWarning(
          uncertainDispatch(HTTP_503, { publicationStarted: false }),
          { ...deadlineFields, reader_publication_started: false },
        );
        await expectListWarning(
          uncertainDispatch(HTTP_503, { reason: "disconnected" }),
          {
            ...publishedDeadlineFields,
            reader_receiver_reason: "disconnected",
          },
        );
        await expectListWarning(
          new LocalCommandDispatchError(uncertainDispatch(HTTP_503), true),
          { reader_publication_started: true },
        );
      });

      it("omits both fields for other actions, steps and readers", async () => {
        failLocalAt("run_reader", uncertainDispatch(HTTP_503));
        await expectRejection(
          POST(sensitive({ environment, action: "preview", sandboxId: "sbx" })),
          503,
          "workspace_unavailable",
          { ...unexpected, action: "preview" },
        );
        failLocalAt("lookup", uncertainDispatch(HTTP_503));
        await expectRejection(
          POST(sensitive({ environment })),
          503,
          "workspace_unavailable",
          {
            ...unexpected,
            action: "list",
            reader: "local",
            failed_step: "lookup",
          },
        );
        jest
          .mocked(accessCloudWorkspaceFiles)
          .mockImplementationOnce(async (_user, _region, _input, progress) => {
            if (progress) progress.step = "run_reader";
            throw uncertainDispatch(HTTP_503);
          });
        await expectRejection(POST(sensitive()), 503, "workspace_unavailable", {
          ...unexpected,
          action: "list",
          reader: "cloud",
          failed_step: "run_reader",
        });
      });
    });

    it("keeps Desktop stop-unconfirmed as its own closed reader code", async () => {
      failLocalAt(
        "run_reader",
        new WorkspaceFileError("desktop_stop_unconfirmed", 503),
      );
      await expectRejection(
        POST(sensitive({ environment, path: `${MARKER}/reports` })),
        503,
        "desktop_stop_unconfirmed",
        {
          reason: "workspace_file_error",
          stage: "workspace",
          action: "list",
          error_code: "desktop_stop_unconfirmed",
        },
      );
    });

    it.each([
      { local_reader_delivered_exit_v1: "exit_127" },
      {
        local_reader_delivered_exit_v1: "exit_1",
        local_reader_exit_1_stderr_v1: "python_traceback",
      },
      {
        local_reader_delivered_exit_v1: "exit_1",
        local_reader_exit_1_stderr_v1: "other",
        local_reader_exit_1_command_frame_v1: "observed",
      },
    ] as const)(
      "logs only the delivered list diagnostics for $local_reader_delivered_exit_v1 without returning them",
      async (diagnostics) => {
        failLocalAt(
          "run_reader",
          new WorkspaceFileError("local_reader_unavailable", 503, diagnostics),
        );
        await expectRejection(
          POST(sensitive({ environment, path: `${MARKER}/reports` })),
          503,
          "local_reader_unavailable",
          {
            reason: "workspace_file_error",
            stage: "workspace",
            action: "list",
            error_code: "local_reader_unavailable",
            ...diagnostics,
          },
        );
      },
    );

    it("reports a pre-dispatch relay rejection of a file read as disconnected", async () => {
      failLocalAt(
        "run_reader",
        new LocalCommandRelayUnsubscribedError(`conn-${MARKER}`),
      );
      await expectRejection(
        POST(sensitive({ environment, action: "download", sandboxId: "sbx" })),
        503,
        "environment_disconnected",
        { ...unexpected, action: "download" },
        relayDisconnected,
      );
    });

    it("keeps the existing fields outside a local list reader run", async () => {
      const typed = () =>
        withReceiver(
          new LocalCommandDispatchError(new Error(MARKER), true),
          "deadline",
          true,
          true,
        );
      failLocalAt("lookup", typed());
      await expectRejection(
        POST(sensitive({ environment })),
        503,
        "workspace_unavailable",
        {
          ...unexpected,
          action: "list",
          reader: "local",
          failed_step: "lookup",
        },
      );
      failLocalAt("run_reader", typed());
      await expectRejection(
        POST(sensitive({ environment, action: "preview", sandboxId: "sbx" })),
        503,
        "workspace_unavailable",
        { ...unexpected, action: "preview" },
      );
      jest
        .mocked(accessCloudWorkspaceFiles)
        .mockImplementationOnce(async (_userId, _region, _input, progress) => {
          if (progress) progress.step = "run_reader";
          throw typed();
        });
      await expectRejection(POST(sensitive()), 503, "workspace_unavailable", {
        ...unexpected,
        action: "list",
        reader: "cloud",
        failed_step: "run_reader",
      });
    });

    it("keeps the base fields when the rejection cannot be inspected", async () => {
      failLocalAt(
        "run_reader",
        Object.defineProperty(new Error(MARKER), "code", {
          get() {
            throw new Error(MARKER);
          },
        }),
      );
      await expectRejection(
        POST(sensitive({ environment })),
        503,
        "workspace_unavailable",
        {
          ...unexpected,
          action: "list",
          reader: "local",
          failed_step: "run_reader",
        },
      );
    });
  });

  it("does not attribute a later error to a successful workspace access", async () => {
    jest
      .mocked(accessCloudWorkspaceFiles)
      .mockImplementationOnce(async (_userId, _region, _input, progress) => {
        if (progress) progress.step = "decode";
        // Serializing the response fails after the access completed.
        return { state: "missing", size: BigInt(1) } as never;
      });
    await expectRejection(POST(sensitive()), 503, "workspace_unavailable", {
      reason: "unexpected_error",
      stage: "workspace",
      action: "list",
      error_name: "TypeError",
    });
  });

  it("does not log successful requests", async () => {
    expect((await POST(sensitive())).status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
  });

  it("preserves the original rejection when writing diagnostics throws", async () => {
    warn.mockImplementation(() => {
      throw new Error("Log transport unavailable");
    });
    const response = await POST(rawRequest("{"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
  });
});

describe("history guard transport failures", () => {
  // Runs the real shared guard; only the Convex query boundary is replaced.
  const query = jest.fn();
  const block = {
    category: "dispute_fraudulent",
    source: "stripe",
    source_id: "dp_1",
  };
  const fetchFailed = () => new TypeError("fetch failed");
  const probe = (signal?: AbortSignal) =>
    GET(
      makeRequest(
        "https://preview.example/api/workspace-files?chatId=chat",
        undefined,
        signal,
      ),
    );
  const expectNoDownstreamAccess = () => {
    expect(getChatById).not.toHaveBeenCalled();
    expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();
    expect(accessLocalWorkspaceFiles).not.toHaveBeenCalled();
  };
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "info").mockImplementation(() => {});
    jest
      .mocked(assertUserCanAccessChatHistory)
      .mockImplementation(
        jest.requireActual("@/lib/suspensions").assertUserCanAccessChatHistory,
      );
    jest.mocked(getConvexClient).mockReturnValue({ query } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each(["fetch failure", "plain 503"])(
    "enables the probe only after a %s is retried clear",
    async (caseName) => {
      if (caseName === "plain 503") {
        jest.mocked(getConvexClient).mockImplementation((_signal, observe) => {
          return {
            query: (...args: unknown[]) => {
              if (query.mock.calls.length === 0) {
                observe?.({ status: 503, hasRetryAfter: false });
              }
              return query(...args);
            },
          } as unknown as ReturnType<typeof getConvexClient>;
        });
      }
      query
        .mockRejectedValueOnce(
          caseName === "plain 503"
            ? new Error("Service Unavailable")
            : fetchFailed(),
        )
        .mockResolvedValueOnce(null);
      const response = await probe();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ enabled: true });
      expect(query).toHaveBeenCalledTimes(2);
      expect(query.mock.calls[1][1]).toEqual({
        serviceKey: "test",
        userId: "owner",
      });
      const retryOrder = query.mock.invocationCallOrder[1];
      expect(
        jest.mocked(getChatById).mock.invocationCallOrder[0],
      ).toBeGreaterThan(retryOrder);
    },
  );

  it("keeps a block returned by the retry as a denial", async () => {
    query.mockRejectedValueOnce(fetchFailed()).mockResolvedValueOnce(block);
    const response = await probe();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
    expect(query).toHaveBeenCalledTimes(2);
    expectNoDownstreamAccess();
  });

  it("fails closed after two transient reads", async () => {
    query
      .mockRejectedValueOnce(fetchFailed())
      .mockRejectedValueOnce(fetchFailed())
      .mockResolvedValueOnce(null);
    const response = await probe();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "workspace_unavailable" });
    expect(query).toHaveBeenCalledTimes(2);
    expectNoDownstreamAccess();
  });

  it("starts no retry after the request is aborted", async () => {
    // Abort delivered while the first read is in flight.
    const inFlight = new AbortController();
    query.mockImplementationOnce(async () => {
      inFlight.abort();
      throw fetchFailed();
    });
    expect((await probe(inFlight.signal)).status).toBe(503);
    expect(query).toHaveBeenCalledTimes(1);

    // Abort delivered during the retry backoff.
    query.mockClear();
    const backoff = new AbortController();
    warn.mockImplementation((line: string) => {
      if (line.includes('"event":"history_access_gate_read_retry"'))
        queueMicrotask(() => backoff.abort());
    });
    query.mockRejectedValueOnce(fetchFailed()).mockResolvedValueOnce(null);
    expect((await probe(backoff.signal)).status).toBe(503);
    expect(query).toHaveBeenCalledTimes(1);
    expectNoDownstreamAccess();
  });

  it.each([
    ["an application denial", block, 403, "forbidden"],
    [
      "a non-native fetch error",
      new Error("fetch failed"),
      503,
      "workspace_unavailable",
    ],
    [
      "an unknown TypeError",
      new TypeError("parser failure"),
      503,
      "workspace_unavailable",
    ],
  ])("does not retry %s", async (_name, outcome, status, error) => {
    if (outcome instanceof Error) query.mockRejectedValueOnce(outcome);
    else query.mockResolvedValueOnce(outcome);
    query.mockResolvedValueOnce(null);
    const response = await probe();
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(query).toHaveBeenCalledTimes(1);
    expectNoDownstreamAccess();
  });

  it("keeps POST on a single history read", async () => {
    query.mockRejectedValueOnce(fetchFailed()).mockResolvedValueOnce(null);
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "workspace_unavailable" });
    expect(query).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls.at(-1)?.[0]))).toEqual({
      event: "workspace_files_request_rejected",
      status: 503,
      action: "list",
      reason: "unexpected_error",
      stage: "history_access",
      error_name: "TypeError",
    });
    expectNoDownstreamAccess();
  });
});

describe("NBR workspace optimizations", () => {
  it("calls resolveEnvironmentPreferenceForBackend only once across route + accessLocalWorkspaceFiles", async () => {
    const previousWs = process.env.CENTRIFUGO_WS_URL;
    const previousSecret = process.env.CENTRIFUGO_TOKEN_SECRET;
    process.env.CENTRIFUGO_WS_URL = "wss://test.invalid";
    process.env.CENTRIFUGO_TOKEN_SECRET = "test";
    try {
      jest.mocked(getChatById).mockResolvedValue({
        user_id: "owner",
        sandbox_type: "legacy-session",
      } as any);
      const { getFunctionName } = await import("convex/server");
      const query = jest.fn(async (ref) => {
        if (
          getFunctionName(ref) ===
          "localSandbox:resolveEnvironmentPreferenceForBackend"
        ) {
          return "desktop-environment:machine";
        }
        return [];
      });
      jest.mocked(getConvexClient).mockReturnValue({ query } as any);
      jest
        .mocked(accessLocalWorkspaceFiles)
        .mockImplementationOnce(
          jest.requireActual("@/lib/sandbox/local-workspace-files")
            .accessLocalWorkspaceFiles,
        );

      const response = await POST(request());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        state: "disconnected",
        environmentLabel: "Local",
      });
      const calledFunctions = query.mock.calls.map(([ref]) =>
        getFunctionName(ref),
      );
      expect(
        calledFunctions.filter(
          (name) =>
            name === "localSandbox:resolveEnvironmentPreferenceForBackend",
        ),
      ).toHaveLength(1);
      expect(
        calledFunctions.filter(
          (name) => name === "localSandbox:listConnectionsForBackend",
        ),
      ).toHaveLength(1);
    } finally {
      if (previousWs === undefined) delete process.env.CENTRIFUGO_WS_URL;
      else process.env.CENTRIFUGO_WS_URL = previousWs;
      if (previousSecret === undefined)
        delete process.env.CENTRIFUGO_TOKEN_SECRET;
      else process.env.CENTRIFUGO_TOKEN_SECRET = previousSecret;
    }
  });

  it("streams raw binary bytes with security headers for Cloud downloads accepting application/octet-stream", async () => {
    const originalResponse = globalThis.Response;
    if (typeof globalThis.Response !== "function") {
      const primitives =
        require("next/dist/compiled/@edge-runtime/primitives/fetch") as {
          Response: typeof Response;
        };
      globalThis.Response = primitives.Response;
    }
    try {
      const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
      const revision = "f".repeat(64);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload);
          controller.close();
        },
      });
      jest.mocked(accessCloudWorkspaceFiles).mockResolvedValueOnce({
        kind: "binary_stream",
        state: "running",
        sandboxId: "sandbox-1",
        root: "/home/user",
        environmentLabel: "Cloud",
        size: payload.byteLength,
        revision,
        stream,
      } as any);

      const binaryRequest = {
        nextUrl: new URL("https://preview.example/api/workspace-files"),
        headers: new Headers({
          origin: "https://preview.example",
          accept: "application/octet-stream, application/json",
        }),
        signal: new AbortController().signal,
        text: async () =>
          JSON.stringify({
            chatId: "chat",
            action: "download",
            sandboxId: "sandbox-1",
            path: "reports/shot.png",
          }),
      } as unknown as NextRequest;

      const response = await POST(binaryRequest);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-disposition")).toBe(
        `attachment; filename="shot.png"; filename*=UTF-8''shot.png`,
      );
      expect(response.headers.get("x-workspace-size")).toBe("4");
      expect(response.headers.get("x-workspace-revision")).toBe(revision);
      expect(response.headers.get("x-workspace-sandbox-id")).toBe("sandbox-1");
      expect(accessCloudWorkspaceFiles).toHaveBeenCalledWith(
        "owner",
        expect.anything(),
        expect.objectContaining({
          action: "download",
          path: "reports/shot.png",
        }),
        expect.anything(),
        expect.objectContaining({ streamDownload: true }),
      );
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(Array.from(bytes)).toEqual(Array.from(payload));
    } finally {
      globalThis.Response = originalResponse;
    }
  });

  it.each([
    [
      "reports/报告.txt",
      `attachment; filename="__.txt"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.txt`,
    ],
    [
      "reports/📄.txt",
      `attachment; filename="_.txt"; filename*=UTF-8''%F0%9F%93%84.txt`,
    ],
  ])(
    "encodes Unicode download filename %s with RFC 5987 Content-Disposition without throwing",
    async (downloadPath, expectedDisposition) => {
      const originalResponse = globalThis.Response;
      if (typeof globalThis.Response !== "function") {
        const primitives =
          require("next/dist/compiled/@edge-runtime/primitives/fetch") as {
            Response: typeof Response;
          };
        globalThis.Response = primitives.Response;
      }
      try {
        const payload = new Uint8Array([0x6f, 0x6b]);
        const revision = "9".repeat(64);
        jest.mocked(accessCloudWorkspaceFiles).mockResolvedValueOnce({
          kind: "binary_stream",
          state: "running",
          sandboxId: "sandbox-1",
          root: "/home/user",
          environmentLabel: "Cloud",
          size: payload.byteLength,
          revision,
          stream: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(payload);
              controller.close();
            },
          }),
        } as any);

        const response = await POST({
          nextUrl: new URL("https://preview.example/api/workspace-files"),
          headers: new Headers({
            origin: "https://preview.example",
            accept: "application/octet-stream, application/json",
          }),
          signal: new AbortController().signal,
          text: async () =>
            JSON.stringify({
              chatId: "chat",
              action: "download",
              sandboxId: "sandbox-1",
              path: downloadPath,
            }),
        } as unknown as NextRequest);

        expect(response.status).toBe(200);
        expect(response.headers.get("content-disposition")).toBe(
          expectedDisposition,
        );
        expect(
          Array.from(new Uint8Array(await response.arrayBuffer())),
        ).toEqual(Array.from(payload));
      } finally {
        globalThis.Response = originalResponse;
      }
    },
  );
});

describe("POST pending diagnostics", () => {
  // Every user-controlled or identifying value below carries this marker.
  const MARKER = "4d2b8a";
  const PENDING = "workspace_files_request_pending";
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask"] });
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.mocked(getUserIDAndPro).mockResolvedValue({
      userId: `user-${MARKER}`,
      subscription: "pro",
      emailVerified: true,
    });
    jest.mocked(getChatById).mockResolvedValue({
      user_id: `user-${MARKER}`,
      sandbox_type: "e2b",
    } as any);
  });
  afterEach(() => {
    jest.useRealTimers();
    warn.mockRestore();
  });

  const sensitive = () =>
    request({
      chatId: `chat-${MARKER}`,
      sandboxId: `sbx-${MARKER}`,
      path: `${MARKER}/dir`,
      search: MARKER,
    });
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
  };
  const pendingWarnings = () =>
    warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes(PENDING));
  const expectOnePending = (fields: Record<string, unknown>) => {
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).not.toContain(MARKER);
    expect(JSON.parse(line)).toEqual({
      event: PENDING,
      diagnostic_version: 1,
      ...fields,
    });
  };

  it("warns once at 45s with the reader step a pending Cloud reader entered", async () => {
    const reader = deferred<{ state: "missing" }>();
    jest
      .mocked(accessCloudWorkspaceFiles)
      .mockImplementation(async (_user, _region, _input, progress) => {
        progress!.step = "run_reader";
        return reader.promise;
      });
    const response = POST(sensitive());
    await jest.advanceTimersByTimeAsync(44_999);
    expect(accessCloudWorkspaceFiles).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expectOnePending({
      stage: "workspace",
      action: "list",
      reader: "cloud",
      step: "run_reader",
    });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(warn).toHaveBeenCalledTimes(1);

    reader.resolve({ state: "missing" });
    const resolved = await response;
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toEqual({ state: "missing" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("reports the stage current when it fires, before any reader", async () => {
    const chat = deferred<unknown>();
    jest.mocked(getChatById).mockReturnValue(chat.promise as any);
    const response = POST(sensitive());
    await jest.advanceTimersByTimeAsync(45_000);
    expectOnePending({ stage: "chat", action: "list" });
    expect(accessCloudWorkspaceFiles).not.toHaveBeenCalled();

    chat.resolve({ user_id: `user-${MARKER}`, sandbox_type: "e2b" });
    expect((await response).status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("omits the action while the body is still unread", async () => {
    const body = deferred<string>();
    const response = POST({
      nextUrl: new URL("https://preview.example/api/workspace-files"),
      headers: new Headers({ origin: "https://preview.example" }),
      signal: new AbortController().signal,
      text: () => body.promise,
    } as unknown as NextRequest);
    await jest.advanceTimersByTimeAsync(45_000);
    expectOnePending({ stage: "request" });

    body.resolve(JSON.stringify({ chatId: `chat-${MARKER}`, action: "list" }));
    expect((await response).status).toBe(200);
  });

  it("clears the timer on early success, rejection, and failure", async () => {
    expect((await POST(sensitive())).status).toBe(200);
    expect(jest.getTimerCount()).toBe(0);
    jest.mocked(getChatById).mockResolvedValueOnce({ user_id: "other" } as any);
    expect((await POST(sensitive())).status).toBe(404);
    expect(jest.getTimerCount()).toBe(0);
    jest
      .mocked(accessCloudWorkspaceFiles)
      .mockRejectedValueOnce(new Error(`SECRET ${MARKER}`));
    expect((await POST(sensitive())).status).toBe(503);
    expect(jest.getTimerCount()).toBe(0);

    await jest.advanceTimersByTimeAsync(120_000);
    expect(pendingWarnings()).toEqual([]);
    // The existing rejection log is unchanged: one line per rejection.
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("does not arm for the GET capability probe", async () => {
    const chat = deferred<unknown>();
    jest.mocked(getChatById).mockReturnValue(chat.promise as any);
    const response = GET(
      makeRequest("https://preview.example/api/workspace-files?chatId=chat"),
    );
    await jest.advanceTimersByTimeAsync(0);
    expect(getChatById).toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(warn).not.toHaveBeenCalled();

    chat.resolve({ user_id: `user-${MARKER}`, sandbox_type: "e2b" });
    expect(await (await response).json()).toEqual({ enabled: true });
  });

  it("keeps the response when the pending logger throws", async () => {
    warn.mockImplementation(() => {
      throw new Error("logger down");
    });
    const reader = deferred<{ state: "missing" }>();
    jest
      .mocked(accessCloudWorkspaceFiles)
      .mockReturnValue(reader.promise as any);
    const response = POST(sensitive());
    await jest.advanceTimersByTimeAsync(45_000);
    expect(pendingWarnings()).toHaveLength(1);

    reader.resolve({ state: "missing" });
    const resolved = await response;
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toEqual({ state: "missing" });
  });
});

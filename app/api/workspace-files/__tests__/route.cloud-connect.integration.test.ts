// Runs the real route, Cloud adapter, E2B conflict classifier and target hash.
// Only auth, persistence, the availability fence and the SDK are replaced.
import type { NextRequest } from "next/server";
import { Sandbox } from "@e2b/code-interpreter";
import { POST } from "../route";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getChatById } from "@/lib/db/actions";
import { assertCloudWorkspaceAvailable } from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { SandboxError } from "@/lib/ai/tools/utils/e2b-errors";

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

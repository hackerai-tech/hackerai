import type { NextRequest } from "next/server";
import { tasks } from "@trigger.dev/sdk";
import { GET, POST } from "../route";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import {
  confirmRecovery,
  recoveryView,
  reopenRecovery,
} from "@/lib/cloud-recovery/service";
import { failConsent } from "@/lib/cloud-recovery/store";
import { ChatSDKError } from "@/lib/errors";
import { phLogger } from "@/lib/posthog/server";
jest.mock("@trigger.dev/sdk", () => ({ tasks: { trigger: jest.fn() } }));
jest.mock("@/lib/auth/get-user-id", () => ({ getUserIDAndPro: jest.fn() }));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(),
}));
jest.mock("@/lib/cloud-recovery/service", () => ({
  confirmRecovery: jest.fn(),
  recoveryView: jest.fn(),
  reopenRecovery: jest.fn(),
}));
jest.mock("@/lib/cloud-recovery/store", () => ({ failConsent: jest.fn() }));
jest.mock("@/lib/posthog/server", () => ({ phLogger: { flush: jest.fn() } }));
// Work scheduled for after the response; the test runs it explicitly.
const mockAfterResponse: Array<() => unknown> = [];
jest.mock("next/server", () => ({
  after: (callback: () => unknown) => {
    mockAfterResponse.push(callback);
  },
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => body,
    }),
  },
}));
Object.defineProperty(globalThis, "Response", {
  configurable: true,
  value: {
    json: (body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => body,
    }),
  },
});
const token = "7ad19af5-4d14-4d4b-aab7-90734610a6da";
const request = (body: unknown, origin = "https://preview.example.test") =>
  ({
    url: "https://preview.example.test/api/sandbox/recovery",
    headers: new Headers({ origin }),
    json: async () => body,
  }) as NextRequest;
beforeEach(() => {
  jest.resetAllMocks();
  mockAfterResponse.length = 0;
  jest.mocked(getUserIDAndPro).mockResolvedValue({
    userId: "session-owner",
    organizationId: "session-org",
    subscription: "pro",
    emailVerified: true,
  });
  jest.mocked(recoveryView).mockResolvedValue({ status: "recovering" });
  jest.mocked(failConsent).mockResolvedValue(undefined);
});
it("delivers the buffered status event only after responding", async () => {
  // A status read emits fewer events than the batch threshold, so without
  // this flush a short-lived function would drop them.
  expect((await GET(request({}))).status).toBe(200);
  // The status read checks the session's own organization, never the client's.
  expect(recoveryView).toHaveBeenCalledWith("session-owner", "session-org");
  expect(phLogger.flush).not.toHaveBeenCalled();
  await Promise.all(mockAfterResponse.map((run) => run()));
  expect(phLogger.flush).toHaveBeenCalledTimes(1);
});
it("requires authentication and a cloud-enabled plan", async () => {
  jest
    .mocked(getUserIDAndPro)
    .mockRejectedValueOnce(new ChatSDKError("unauthorized:auth"));
  expect((await GET(request({}))).status).toBe(401);
  jest.mocked(getUserIDAndPro).mockResolvedValueOnce({
    userId: "free",
    subscription: "free",
    emailVerified: true,
  });
  expect((await POST(request({ token, confirmed: true }))).status).toBe(403);
  expect(confirmRecovery).not.toHaveBeenCalled();
});
it.each([
  { token, confirmed: true, userId: "victim" },
  { token, confirmed: true, sandboxId: "victim" },
  { token, confirmed: true, organizationId: "victim-org" },
  { token, confirmed: "true" },
  { token },
])("rejects client-supplied identity or implicit consent", async (body) => {
  expect((await POST(request(body))).status).toBe(400);
  expect(tasks.trigger).not.toHaveBeenCalled();
});
it("requires same-origin confirmation", async () => {
  expect(
    (await POST(request({ token, confirmed: true }, "https://other.test")))
      .status,
  ).toBe(403);
  expect(confirmRecovery).not.toHaveBeenCalled();
});
it("dispatches using only server-owned consent and authenticated ownership", async () => {
  jest
    .mocked(confirmRecovery)
    .mockResolvedValue({ token, target: { region: "eu-central-1" } } as never);
  expect((await POST(request({ token, confirmed: true }))).status).toBe(202);
  expect(confirmRecovery).toHaveBeenCalledWith(
    "session-owner",
    token,
    true,
    "session-org",
  );
  expect(tasks.trigger).toHaveBeenCalledWith(
    "cloud-workspace-recovery",
    { userId: "session-owner", token, region: "eu-central-1" },
    expect.objectContaining({
      region: "eu-central-1",
      idempotencyKey: `cloud-recovery:${token}`,
    }),
  );
});
it("a replay or decline never dispatches a second task", async () => {
  jest.mocked(confirmRecovery).mockResolvedValue(null);
  await POST(request({ token, confirmed: false }));
  await POST(request({ token, confirmed: true }));
  expect(tasks.trigger).not.toHaveBeenCalled();
});
it("treats an uncertain dispatch as support-only and does not retry", async () => {
  jest
    .mocked(confirmRecovery)
    .mockResolvedValueOnce({ token, target: { region: "us-east-1" } } as never)
    .mockResolvedValue(null);
  jest
    .mocked(tasks.trigger)
    .mockRejectedValueOnce(new Error("request timed out"));
  jest.mocked(recoveryView).mockResolvedValue({ status: "support" });
  const response = await POST(request({ token, confirmed: true }));
  expect(await response.json()).toEqual({ status: "support" });
  expect(failConsent).toHaveBeenCalledWith("session-owner", token);
  await POST(request({ token, confirmed: true }));
  expect(tasks.trigger).toHaveBeenCalledTimes(1);
});

it("reopens a deferred warning without dispatching provider work", async () => {
  expect((await POST(request({ token, reopen: true }))).status).toBe(200);
  expect(reopenRecovery).toHaveBeenCalledWith("session-owner", token);
  expect(recoveryView).toHaveBeenCalledWith("session-owner", "session-org");
  expect(confirmRecovery).not.toHaveBeenCalled();
  expect(tasks.trigger).not.toHaveBeenCalled();
});

it("returns a fresh warning after dispatch failed before the worker claimed consent", async () => {
  const nextToken = "6ad19af5-4d14-4d4b-aab7-90734610a6da";
  jest
    .mocked(confirmRecovery)
    .mockResolvedValue({ token, target: { region: "us-east-1" } } as never);
  jest
    .mocked(tasks.trigger)
    .mockRejectedValueOnce(new Error("dispatch failed"));
  jest.mocked(recoveryView).mockImplementation(async () => {
    expect(failConsent).toHaveBeenCalledWith("session-owner", token);
    return { status: "offered", token: nextToken };
  });
  expect(
    await (await POST(request({ token, confirmed: true }))).json(),
  ).toEqual({ status: "offered", token: nextToken });
  expect(recoveryView).toHaveBeenCalledWith("session-owner", "session-org");
  expect(tasks.trigger).toHaveBeenCalledTimes(1);
});

import { reconcileCompletedRecovery } from "../completed";
import { createHmac } from "node:crypto";
import { resolveCurrentAgentEntitlementContext } from "@/lib/auth/agent-auto-review-entitlements";
import {
  Sandbox,
  SandboxError,
  ServiceBusyError,
  RateLimitError,
  AuthenticationError,
  NotFoundError,
} from "@e2b/code-interpreter";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import {
  getActiveTriggerRunsForUser,
  getCurrentAgentEntitlementContext,
} from "@/lib/db/actions";
import { listActiveSubagentsForUser } from "@/lib/db/subagents";
import {
  readCloudWorkspaceState,
  readE2BDiskRecoveryResult,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import {
  recoverE2BDiskOnly,
  DiskRecoveryError,
} from "@/lib/ai/tools/utils/e2b-disk-recovery";
import {
  GUEST_UNRESPONSIVE_RECOVERY_FLAG,
  claimRecoveryViewEvent,
  readConsent,
  readFailures,
  recoveryRedis,
  offerConsent,
  decideConsent,
  failConsent,
  renewConsent,
  retryPreflightConsent,
} from "../store";
import {
  recoveryView,
  confirmRecovery,
  executeCustomerRecovery,
  reopenRecovery,
  RecoveryUnavailable,
} from "../service";

// This SDK-only transitive dependency has no root pnpm link. Template parsing
// is unrelated to status reads; keep the SDK's real error types.
jest.mock("dockerfile-ast", () => ({}), { virtual: true });
jest.mock("@e2b/code-interpreter", () => ({
  ...jest.requireActual("@e2b/code-interpreter"),
  Sandbox: { getInfo: jest.fn(), list: jest.fn() },
}));
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
  phLogger: { event: jest.fn(), flush: jest.fn() },
}));
jest.mock("@/lib/db/actions", () => ({
  getActiveTriggerRunsForUser: jest.fn(),
  getCurrentAgentEntitlementContext: jest.fn(),
}));
jest.mock("@/lib/db/subagents", () => ({
  listActiveSubagentsForUser: jest.fn(),
}));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(),
}));
jest.mock("@/lib/ai/tools/utils/cloud-workspace-guard", () => ({
  ...jest.requireActual("@/lib/ai/tools/utils/cloud-workspace-guard"),
  readCloudWorkspaceState: jest.fn(),
  readE2BDiskRecoveryResult: jest.fn(),
}));
jest.mock("@/lib/ai/tools/utils/e2b-disk-recovery", () => ({
  ...jest.requireActual("@/lib/ai/tools/utils/e2b-disk-recovery"),
  recoverE2BDiskOnly: jest.fn(),
}));
jest.mock("../completed", () => ({ reconcileCompletedRecovery: jest.fn() }));
jest.mock("../store", () => ({
  ...jest.requireActual("../store"),
  claimRecoveryViewEvent: jest.fn(),
  readConsent: jest.fn(),
  readFailures: jest.fn(),
  recoveryRedis: jest.fn(),
  offerConsent: jest.fn(),
  decideConsent: jest.fn(),
  failConsent: jest.fn(),
  renewConsent: jest.fn(),
  retryPreflightConsent: jest.fn(),
}));
const token = "7ad19af5-4d14-4d4b-aab7-90734610a6da";
const target = {
  sandboxId: "synthetic",
  region: "us-east-1" as const,
  template: "terminal-agent-sandbox",
  sandboxVersion: "v12",
  attempts: [token, "6ad19af5-4d14-4d4b-aab7-90734610a6da"],
  uncertain: false,
  lastFailedAt: Date.now(),
};
const consent = {
  token,
  organizationId: "org-owner",
  target,
  status: "offered" as const,
  issuedAt: Date.now(),
};
const info = {
  sandboxId: "synthetic",
  state: "paused",
  metadata: {
    userID: "owner",
    template: target.template,
    sandboxVersion: "v12",
    e2bCluster: "us",
  },
  lifecycle: { autoResume: false, onTimeout: "pause" },
};
const exists = jest.fn();
const prior = process.env;
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(reconcileCompletedRecovery).mockResolvedValue(false);
  jest.mocked(phLogger.event).mockReset();
  jest.mocked(phLogger.flush).mockResolvedValue(undefined);
  process.env = {
    ...prior,
    HACKERAI_ENVIRONMENT: "preview",
    E2B_API_KEY: "synthetic-key",
    UPSTASH_REDIS_REST_URL: "https://synthetic.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "synthetic-token",
    NEXT_PUBLIC_CONVEX_URL: "https://synthetic.convex.cloud",
    NEXT_PUBLIC_POSTHOG_KEY: "synthetic-project",
  };
  process.env.CLOUD_DISK_RECOVERY_TARGETS = JSON.stringify({
    "us-east-1": {
      environment: "preview",
      e2bAccount: "synthetic-account",
      e2bProject: "synthetic-project",
      expectedApiKeyHmacSha256: createHmac("sha256", "synthetic-key")
        .update("hackerai-e2b-disk-recovery-target-v1")
        .digest("hex"),
      expectedRedisHost: "synthetic.upstash.io",
      expectedConvexUrl: process.env.NEXT_PUBLIC_CONVEX_URL,
      expectedDomain: "e2b.app",
      expectedPostHogKeyHmacSha256: createHmac("sha256", "synthetic-key")
        .update("synthetic-project")
        .digest("hex"),
    },
  });
  jest.mocked(getPostHogBooleanFlagDecisionForUser).mockResolvedValue(true);
  jest.mocked(claimRecoveryViewEvent).mockResolvedValue(true);
  jest.mocked(readConsent).mockResolvedValue(null);
  jest.mocked(readFailures).mockResolvedValue(target);
  jest.mocked(readCloudWorkspaceState).mockResolvedValue(null);
  jest.mocked(readE2BDiskRecoveryResult).mockResolvedValue(null);
  jest
    .mocked(getActiveTriggerRunsForUser)
    .mockResolvedValue({ runs: [], hasMore: false });
  jest
    .mocked(listActiveSubagentsForUser)
    .mockResolvedValue({ runs: [], hasMore: false });
  jest
    .mocked(getCurrentAgentEntitlementContext)
    .mockResolvedValue({ subscription: "pro" });
  exists.mockResolvedValue(0);
  jest.mocked(recoveryRedis).mockReturnValue({ exists } as never);
  jest.mocked(Sandbox.getInfo).mockResolvedValue(info as never);
  jest.mocked(Sandbox.list).mockReturnValue({
    hasNext: false,
    nextItems: async () => [info],
  } as never);
  jest.mocked(offerConsent).mockResolvedValue(consent);
  jest.mocked(decideConsent).mockResolvedValue(true);
  jest.mocked(failConsent).mockResolvedValue(undefined);
  jest.mocked(recoverE2BDiskOnly).mockResolvedValue({});
});
afterAll(() => {
  process.env = prior;
});
it.each([false, true])(
  "delivers buffered recovery outcome before worker settlement (failed=%s)",
  async (failed) => {
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...consent, status: "confirmed" });
    if (failed)
      jest
        .mocked(recoverE2BDiskOnly)
        .mockRejectedValueOnce(new Error("provider unavailable"));
    let release!: () => void;
    let flushing!: () => void;
    const started = new Promise<void>((resolve) => {
      flushing = resolve;
    });
    const delivered: string[] = [];
    const buffered: string[] = [];
    jest.mocked(phLogger.event).mockImplementation((_name, fields) => {
      buffered.push(String(fields?.outcome));
    });
    jest.mocked(phLogger.flush).mockImplementation(async () => {
      flushing();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      delivered.push(...buffered);
    });
    let settled = false;
    const run = executeCustomerRecovery("owner", token, "us-east-1").then(
      (value) => {
        settled = true;
        return value;
      },
      (error: Error) => {
        settled = true;
        return error;
      },
    );
    // Observe the terminal event without waiting forever when flush is absent.
    await Promise.race([started, run]);
    expect(settled).toBe(false);
    expect(delivered).toEqual([]);
    release();
    const outcome = await run;
    expect(delivered).toEqual([failed ? "support_required" : "verified"]);
    if (failed)
      expect(outcome).toEqual(
        expect.objectContaining({
          message: "Recovery requires support reconciliation",
        }),
      );
    else expect(outcome).toEqual({ status: "verified" });
  },
);
it.each([false, true])(
  "analytics failure preserves recovery outcome (failed=%s)",
  async (failed) => {
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...consent, status: "confirmed" });
    jest
      .mocked(phLogger.flush)
      .mockRejectedValueOnce(new Error("analytics unavailable"));
    if (failed)
      jest
        .mocked(recoverE2BDiskOnly)
        .mockRejectedValueOnce(new Error("provider unavailable"));
    const run = executeCustomerRecovery("owner", token, "us-east-1");
    if (failed)
      await expect(run).rejects.toThrow(
        "Recovery requires support reconciliation",
      );
    else await expect(run).resolves.toEqual({ status: "verified" });
  },
);
it("rechecks the confirmed organization's real paid-entitlement resolution before recovery", async () => {
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, status: "confirmed" });
  jest.mocked(getCurrentAgentEntitlementContext).mockImplementation((input) =>
    resolveCurrentAgentEntitlementContext(input, {
      workos: {
        userManagement: {
          listOrganizationMemberships: async () => ({ data: [{}] }),
        },
        organizations: {
          getOrganization: async () => ({ stripeCustomerId: "cus-test" }),
        },
      },
      stripe: {
        subscriptions: {
          list: async () => ({
            has_more: false,
            data: [
              {
                id: "sub-test",
                status: "active",
                items: {
                  data: [{ price: { lookup_key: "pro-monthly-plan" } }],
                },
              },
            ],
          }),
        },
      },
    }),
  );
  await expect(
    executeCustomerRecovery("owner", token, "us-east-1"),
  ).resolves.toEqual({ status: "verified" });
  expect(getCurrentAgentEntitlementContext).toHaveBeenCalledWith({
    userId: "owner",
    organizationId: "org-owner",
  });
  expect(recoverE2BDiskOnly).toHaveBeenCalledTimes(1);
});
it("defaults off before inspecting any workspace", async () => {
  delete process.env.CLOUD_DISK_RECOVERY_TARGETS;
  expect(await recoveryView("owner")).toEqual({ status: "hidden" });
  expect(readFailures).not.toHaveBeenCalled();
});
it("does not confirm or execute recovery without an authenticated organization binding", async () => {
  jest.mocked(readConsent).mockResolvedValue(consent);
  await expect(confirmRecovery("owner", token, true)).rejects.toThrow();
  expect(decideConsent).not.toHaveBeenCalled();
  jest.mocked(readConsent).mockResolvedValue({
    ...consent,
    organizationId: undefined,
    status: "confirmed",
  });
  await expect(
    executeCustomerRecovery("owner", token, "us-east-1"),
  ).rejects.toThrow("support reconciliation");
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
});
it("a missing/disabled assignment never authorizes consent", async () => {
  jest.mocked(getPostHogBooleanFlagDecisionForUser).mockResolvedValue(null);
  await expect(
    confirmRecovery("owner", token, true, "org-owner"),
  ).rejects.toThrow();
  expect(decideConsent).not.toHaveBeenCalled();
});
it("one failed acquisition is a normal retry, not recovery", async () => {
  jest.mocked(readFailures).mockResolvedValue({ ...target, attempts: [token] });
  expect(await recoveryView("owner")).toEqual({ status: "hidden" });
  expect(Sandbox.getInfo).not.toHaveBeenCalled();
});
it("offers only after server-owned identity, idle and provider checks", async () => {
  expect(await recoveryView("owner", "org-owner")).toEqual({
    status: "offered",
    token,
    reference: "CR-7ad19af5",
  });
  expect(offerConsent).toHaveBeenCalledWith("owner", target);
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  // Only a renewal after a pre-reboot failure looks up the current plan.
  expect(getCurrentAgentEntitlementContext).not.toHaveBeenCalled();
});
describe.each([false, true])(
  "provider status reads with existing offer=%s",
  (existing) => {
    it.each([
      new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
      new RateLimitError("rate limited"),
      Object.assign(new SandboxError("unavailable"), { statusCode: 502 }),
      Object.assign(new SandboxError("overloaded"), { statusCode: 529 }),
      new TypeError("fetch failed"),
    ])(
      "keeps temporary getInfo failure %s retryable without authorizing recovery",
      async (error) => {
        if (existing) jest.mocked(readConsent).mockResolvedValue(consent);
        jest.mocked(Sandbox.getInfo).mockRejectedValueOnce(error);
        expect(await recoveryView("owner")).toMatchObject({
          status: "waiting",
        });
        expect(offerConsent).not.toHaveBeenCalled();
        expect(decideConsent).not.toHaveBeenCalled();
        expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
        expect(await recoveryView("owner")).toMatchObject({
          status: "offered",
          token,
        });
      },
    );
    it.each([new ServiceBusyError("busy"), new TypeError("fetch failed")])(
      "rechecks inventory after a temporary provider refusal: %s",
      async (error) => {
        if (existing) jest.mocked(readConsent).mockResolvedValue(consent);
        jest.mocked(Sandbox.list).mockReturnValueOnce({
          hasNext: false,
          nextItems: async () => {
            throw error;
          },
        } as never);
        expect(await recoveryView("owner")).toMatchObject({
          status: "waiting",
        });
        expect(decideConsent).not.toHaveBeenCalled();
        expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
        expect(await recoveryView("owner")).toMatchObject({
          status: "offered",
          token,
        });
      },
    );
  },
);
it.each([
  new TypeError("programming error"),
  new AuthenticationError("invalid key"),
  new NotFoundError("sandbox absent"),
  new Error("unknown failure"),
])(
  "keeps definitive or unknown provider errors as support: %s",
  async (error) => {
    jest.mocked(readConsent).mockResolvedValue(consent);
    jest.mocked(Sandbox.getInfo).mockRejectedValueOnce(error);
    expect(await recoveryView("owner")).toMatchObject({ status: "support" });
    expect(decideConsent).not.toHaveBeenCalled();
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  },
);
it.each([undefined])(
  "cannot recover an unverified autoResume=%s workspace",
  async (autoResume) => {
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      ...info,
      lifecycle: { ...info.lifecycle, autoResume },
    } as never);
    expect(await recoveryView("owner")).toEqual({
      status: "support",
      reference: "CR-7ad19af5",
    });
    expect(offerConsent).not.toHaveBeenCalled();
  },
);
it.each([
  "owner",
  "region",
  "state",
  "hold",
  "inventory",
  "lease",
  "active",
  "child",
  "unknown",
  "migration",
  "cleanup",
  "uncertain",
  "runtime",
])("denies unsafe eligibility: %s", async (reason) => {
  if (reason === "owner")
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      ...info,
      metadata: { ...info.metadata, userID: "other" },
    } as never);
  if (reason === "region")
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      ...info,
      metadata: { ...info.metadata, e2bCluster: "eu" },
    } as never);
  if (reason === "state")
    jest
      .mocked(Sandbox.getInfo)
      .mockResolvedValue({ ...info, state: "running" } as never);
  if (reason === "hold")
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      ...info,
      metadata: { ...info.metadata, preservationHold: "true" },
    } as never);
  if (reason === "inventory")
    jest.mocked(Sandbox.list).mockReturnValue({
      hasNext: false,
      nextItems: async () => [info, { ...info, sandboxId: "other" }],
    } as never);
  if (reason === "lease") exists.mockResolvedValue(1);
  if (reason === "active")
    jest.mocked(getActiveTriggerRunsForUser).mockResolvedValue({
      runs: [{ chatId: "chat", triggerRunId: "run" }],
      hasMore: false,
    });
  if (reason === "child")
    jest
      .mocked(listActiveSubagentsForUser)
      .mockResolvedValue({ runs: [{}] as never, hasMore: false });
  if (reason === "unknown")
    jest
      .mocked(getActiveTriggerRunsForUser)
      .mockResolvedValue({ runs: [], hasMore: true });
  if (["migration", "cleanup"].includes(reason))
    jest
      .mocked(readCloudWorkspaceState)
      .mockResolvedValue({ phase: reason } as never);
  if (reason === "uncertain")
    jest.mocked(readFailures).mockResolvedValue({ ...target, uncertain: true });
  if (reason === "runtime")
    process.env.NEXT_PUBLIC_CONVEX_URL = "https://wrong.convex.cloud";
  expect(await recoveryView("owner")).toEqual({
    reference: "CR-7ad19af5",
    status: ["lease", "active", "child", "unknown"].includes(reason)
      ? "waiting"
      : "support",
  });
  expect(offerConsent).not.toHaveBeenCalled();
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
});
it("rejects consent from another owner or a modified/expired receipt", async () => {
  await expect(
    confirmRecovery("other", token, true, "org-owner"),
  ).rejects.toThrow();
  jest.mocked(readConsent).mockResolvedValue(consent);
  await expect(
    confirmRecovery("owner", "other-token", true, "org-owner"),
  ).rejects.toThrow();
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, issuedAt: Date.now() - 660000 });
  await expect(
    confirmRecovery("owner", token, true, "org-owner"),
  ).rejects.toThrow();
  expect(decideConsent).not.toHaveBeenCalled();
});
it("declining cannot invoke recovery and survives later reads", async () => {
  jest.mocked(readConsent).mockResolvedValue(consent);
  expect(await confirmRecovery("owner", token, false)).toBeNull();
  expect(decideConsent).toHaveBeenCalledWith(
    "owner",
    consent,
    false,
    undefined,
  );
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, status: "declined" });
  expect(await recoveryView("owner")).toEqual({
    status: "declined",
    token,
    reference: "CR-7ad19af5",
  });
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
});
it("only one concurrent confirmation dispatches work", async () => {
  jest.mocked(readConsent).mockResolvedValue(consent);
  jest
    .mocked(decideConsent)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  const results = await Promise.all([
    confirmRecovery("owner", token, true, "org-owner"),
    confirmRecovery("owner", token, true, "org-owner"),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
});
it("rechecks eligibility before execution and consumes only confirmed consent", async () => {
  jest.mocked(readConsent).mockResolvedValue(consent);
  await expect(
    executeCustomerRecovery("owner", token, "us-east-1"),
  ).rejects.toThrow();
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, status: "confirmed" });
  await expect(
    executeCustomerRecovery("owner", token, "eu-central-1"),
  ).rejects.toThrow();
  await expect(
    executeCustomerRecovery("owner", token, "us-east-1"),
  ).resolves.toEqual({ status: "verified" });
  expect(recoverE2BDiskOnly).toHaveBeenCalledWith(
    expect.objectContaining({
      userId: "owner",
      sandboxId: "synthetic",
      idempotencyKey: token,
    }),
    expect.objectContaining({ consentKey: "cloud_recovery_consent:v1:owner" }),
  );
});
it("marks failed provider work support-only without a second attempt", async () => {
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, status: "confirmed" });
  jest.mocked(recoverE2BDiskOnly).mockRejectedValueOnce(new Error("timeout"));
  await expect(
    executeCustomerRecovery("owner", token, "us-east-1"),
  ).rejects.toThrow("support reconciliation");
  expect(failConsent).toHaveBeenCalledWith("owner", token);
  jest.mocked(readConsent).mockResolvedValue({ ...consent, status: "failed" });
  expect(await recoveryView("owner")).toEqual({
    status: "support",
    reference: "CR-7ad19af5",
  });
  await expect(
    executeCustomerRecovery("owner", token, "us-east-1"),
  ).rejects.toThrow();
  expect(recoverE2BDiskOnly).toHaveBeenCalledTimes(1);
});
it("a completion receipt must match the exact sandbox and region", async () => {
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, status: "executing" });
  jest.mocked(readE2BDiskRecoveryResult).mockResolvedValue({
    token,
    status: "verified_ready",
    completedAt: new Date().toISOString(),
    sandboxId: "other",
    region: target.region,
  });
  expect((await recoveryView("owner")).status).toBe("recovering");
  jest.mocked(readE2BDiskRecoveryResult).mockResolvedValue({
    token,
    status: "verified_ready",
    completedAt: new Date().toISOString(),
    sandboxId: target.sandboxId,
    region: target.region,
  });
  jest.mocked(readCloudWorkspaceState).mockResolvedValue({
    version: 1,
    phase: "e2b",
    token,
    sourceId: target.sandboxId,
    destinationId: target.sandboxId,
    region: target.region,
  });
  expect(await recoveryView("owner")).toEqual({
    status: "recovered",
    reference: "CR-7ad19af5",
  });
});
it("an interrupted task becomes support-only while keeping its receipt", async () => {
  jest.mocked(readConsent).mockResolvedValue({
    ...consent,
    status: "confirmed",
    issuedAt: Date.now() - 26 * 60000,
  });
  expect((await recoveryView("owner")).status).toBe("support");
  expect(decideConsent).not.toHaveBeenCalled();
});

it("does not execute stale queued consent", async () => {
  jest.mocked(readConsent).mockResolvedValue({
    ...consent,
    status: "confirmed",
    issuedAt: Date.now() - 11 * 60000,
  });
  await expect(
    executeCustomerRecovery("owner", token, "us-east-1"),
  ).rejects.toThrow();
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  expect(failConsent).toHaveBeenCalledWith("owner", token);
});
it.each(["E2B_API_URL", "E2B_SANDBOX_URL", "E2B_DOMAIN", "E2B_DEBUG"])(
  "refuses an unverified provider override: %s",
  async (name) => {
    process.env[name] =
      name === "E2B_DEBUG" ? "true" : "https://unverified.example.test";
    expect(await recoveryView("owner")).toEqual({
      status: "support",
      reference: "CR-7ad19af5",
    });
    expect(Sandbox.getInfo).not.toHaveBeenCalled();
  },
);
it("a completed receipt cannot hide a newer durable recovery fence", async () => {
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, status: "executing" });
  jest.mocked(readE2BDiskRecoveryResult).mockResolvedValue({
    token,
    status: "verified_ready",
    completedAt: new Date().toISOString(),
    sandboxId: target.sandboxId,
    region: target.region,
  });
  jest.mocked(readCloudWorkspaceState).mockResolvedValue({
    phase: "recovery",
    token: "other-recovery",
    step: "support_required",
    startedAt: new Date().toISOString(),
  } as never);
  expect((await recoveryView("owner")).status).toBe("support");
});

it("refuses unrecognized workspace preservation fields", async () => {
  jest.mocked(readCloudWorkspaceState).mockResolvedValue({
    version: 1,
    phase: "e2b",
    token,
    sourceId: target.sandboxId,
    destinationId: target.sandboxId,
    region: target.region,
    preservationHold: "pending",
  } as never);
  expect(await recoveryView("owner")).toEqual({
    status: "support",
    reference: "CR-7ad19af5",
  });
  expect(offerConsent).not.toHaveBeenCalled();
});

it("a newer failure supersedes a verified receipt without allowing another reboot", async () => {
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, status: "executing" });
  jest.mocked(readCloudWorkspaceState).mockResolvedValue({
    version: 1,
    phase: "e2b",
    token,
    sourceId: target.sandboxId,
    destinationId: target.sandboxId,
    region: target.region,
  });
  jest.mocked(readE2BDiskRecoveryResult).mockResolvedValue({
    token,
    status: "verified_ready",
    sandboxId: target.sandboxId,
    region: target.region,
    completedAt: new Date(Date.now() - 60000).toISOString(),
  });
  jest
    .mocked(readFailures)
    .mockResolvedValue({ ...target, lastFailedAt: Date.now() });
  expect(await recoveryView("owner")).toEqual({
    status: "support",
    reference: "CR-7ad19af5",
  });
  expect(offerConsent).not.toHaveBeenCalled();
});
it("allows a timely confirmed consent even when the original offer is old", async () => {
  jest.mocked(readConsent).mockResolvedValue({
    ...consent,
    status: "confirmed",
    issuedAt: Date.now() - 13 * 60000,
    confirmedAt: Date.now() - 4 * 60000,
  });
  await expect(
    executeCustomerRecovery("owner", token, target.region),
  ).resolves.toEqual({ status: "verified" });
});
it("refuses a stale confirmation timestamp", async () => {
  jest.mocked(readConsent).mockResolvedValue({
    ...consent,
    status: "confirmed",
    issuedAt: Date.now() - 15 * 60000,
    confirmedAt: Date.now() - 11 * 60000,
  });
  await expect(
    executeCustomerRecovery("owner", token, target.region),
  ).rejects.toThrow();
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
});

it("permits a known auto-resume lifecycle with every other guard intact", async () => {
  jest.mocked(Sandbox.getInfo).mockResolvedValue({
    ...info,
    lifecycle: { autoResume: true, onTimeout: "pause" },
  } as never);
  expect(await recoveryView("owner")).toMatchObject({
    status: "offered",
    token,
  });
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
});
it("reopening deferred consent only renews an unconsumed receipt", async () => {
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, status: "declined" });
  await reopenRecovery("owner", token);
  expect(renewConsent).toHaveBeenCalledWith(
    "owner",
    expect.objectContaining({ token, status: "declined" }),
  );
  for (const status of ["confirmed", "executing", "failed"] as const) {
    jest.mocked(readConsent).mockResolvedValue({ ...consent, status });
    await expect(reopenRecovery("owner", token)).rejects.toThrow();
  }
  expect(renewConsent).toHaveBeenCalledTimes(1);
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
});
it("refreshes an expired unconsumed offer instead of sending it permanently to support", async () => {
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, issuedAt: Date.now() - 11 * 60000 });
  jest.mocked(renewConsent).mockResolvedValue(consent);
  expect(await recoveryView("owner")).toMatchObject({
    status: "offered",
    token,
  });
  expect(decideConsent).not.toHaveBeenCalled();
});

it("waits for the complete idle window before reconciling known resume deadlines", async () => {
  const failure = { ...target, uncertain: true, timeoutOnly: true };
  jest.mocked(readFailures).mockResolvedValue(failure);
  expect(await recoveryView("owner")).toMatchObject({ status: "waiting" });
  expect(Sandbox.getInfo).not.toHaveBeenCalled();
  jest
    .mocked(readFailures)
    .mockResolvedValue({ ...failure, lastFailedAt: Date.now() - 16 * 60000 });
  expect(await recoveryView("owner")).toMatchObject({ status: "offered" });
  jest
    .mocked(Sandbox.getInfo)
    .mockResolvedValue({ ...info, state: "running" } as never);
  expect(await recoveryView("owner")).toMatchObject({ status: "support" });
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
});
it("never treats an unknown old outcome as a reconciled deadline", async () => {
  jest.mocked(readFailures).mockResolvedValue({
    ...target,
    uncertain: true,
    timeoutOnly: false,
    lastFailedAt: Date.now() - 16 * 60000,
  });
  expect(await recoveryView("owner")).toMatchObject({ status: "support" });
  expect(Sandbox.getInfo).not.toHaveBeenCalled();
});

it("rollout rollback hides new offers but preserves support for consumed consent", async () => {
  jest.mocked(getPostHogBooleanFlagDecisionForUser).mockResolvedValue(false);
  jest.mocked(readConsent).mockResolvedValue(consent);
  expect(await recoveryView("owner")).toEqual({ status: "hidden" });
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, status: "executing" });
  expect(await recoveryView("owner")).toEqual({
    status: "support",
    reference: "CR-7ad19af5",
  });
  await expect(
    confirmRecovery("owner", token, true, "org-owner"),
  ).rejects.toThrow();
  expect(Sandbox.getInfo).not.toHaveBeenCalled();
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
});
it("removes the deferred card when ordinary reconnection already resolved the incident", async () => {
  jest
    .mocked(readConsent)
    .mockResolvedValue({ ...consent, status: "declined" });
  jest.mocked(readFailures).mockResolvedValue(null);
  expect(await recoveryView("owner")).toEqual({ status: "hidden" });
  expect(renewConsent).not.toHaveBeenCalled();
});

it.each(["offered", "declined"] as const)(
  "rebinds an unconsumed %s receipt when a new workspace has its own eligible incident",
  async (status) => {
    const nextTarget = { ...target, sandboxId: "next-workspace" };
    const nextToken = "2ad19af5-4d14-4d4b-aab7-90734610a6da";
    const oldConsent = { ...consent, status };
    jest.mocked(readConsent).mockResolvedValue(oldConsent);
    jest.mocked(readFailures).mockResolvedValue(nextTarget);
    jest.mocked(renewConsent).mockResolvedValue({
      ...consent,
      token: nextToken,
      target: nextTarget,
    });
    const nextInfo = { ...info, sandboxId: nextTarget.sandboxId };
    jest.mocked(Sandbox.getInfo).mockResolvedValue(nextInfo as never);
    jest.mocked(Sandbox.list).mockReturnValue({
      hasNext: false,
      nextItems: async () => [nextInfo],
    } as never);
    expect(await recoveryView("owner")).toMatchObject({
      status: "offered",
      token: nextToken,
    });
    expect(renewConsent).toHaveBeenCalledWith("owner", oldConsent, nextTarget);
    expect(decideConsent).not.toHaveBeenCalled();
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  },
);
it.each(["confirmed", "executing", "failed"] as const)(
  "never rebinds a consumed %s receipt to a later workspace",
  async (status) => {
    jest.mocked(readConsent).mockResolvedValue({ ...consent, status });
    jest
      .mocked(readFailures)
      .mockResolvedValue({ ...target, sandboxId: "next-workspace" });
    expect((await recoveryView("owner")).status).toBe(
      status === "failed" ? "support" : "recovering",
    );
    expect(renewConsent).not.toHaveBeenCalled();
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  },
);

it.each(["v12", "v13"])(
  "offers and executes consent-bound recovery for %s",
  async (version) => {
    const versionTarget = { ...target, sandboxVersion: version };
    const versionInfo = {
      ...info,
      metadata: { ...info.metadata, sandboxVersion: version },
    };
    const versionConsent = { ...consent, target: versionTarget };
    jest.mocked(readFailures).mockResolvedValue(versionTarget);
    jest.mocked(Sandbox.getInfo).mockResolvedValue(versionInfo as never);
    jest.mocked(Sandbox.list).mockReturnValue({
      hasNext: false,
      nextItems: async () => [versionInfo],
    } as never);
    jest.mocked(offerConsent).mockResolvedValue(versionConsent);
    expect(await recoveryView("owner")).toMatchObject({ status: "offered" });
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...versionConsent, status: "confirmed" });
    await expect(
      executeCustomerRecovery("owner", token, "us-east-1"),
    ).resolves.toEqual({ status: "verified" });
    expect(recoverE2BDiskOnly).toHaveBeenCalledWith(
      expect.objectContaining({ expectedSandboxVersion: version }),
      expect.anything(),
    );
  },
);

it.each([undefined, "v11", "v14"])(
  "does not offer recovery for unsupported generation %s",
  async (version) => {
    jest
      .mocked(readFailures)
      .mockResolvedValue({ ...target, sandboxVersion: version } as never);
    expect(await recoveryView("owner")).toMatchObject({ status: "support" });
    expect(offerConsent).not.toHaveBeenCalled();
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  },
);

it.each(["activity", "active_runs"])(
  "records the precise pre-reboot %s blocker without provider work",
  async (stage) => {
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...consent, status: "confirmed" });
    if (stage === "activity") exists.mockResolvedValue(1);
    else
      jest.mocked(getActiveTriggerRunsForUser).mockResolvedValue({
        runs: [{ chatId: "private-chat", triggerRunId: "private-run" }],
        hasMore: false,
      });
    await expect(
      executeCustomerRecovery("owner", token, "us-east-1"),
    ).rejects.toThrow("support reconciliation");
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_workspace_customer_recovery_completed",
      {
        userId: "owner",
        outcome: "support_required",
        recovery_failure_reason: "other",
        recovery_stage: stage,
        recovery_reason: "busy",
      },
    );
    expect(failConsent).toHaveBeenCalledWith("owner", token);
  },
);
it.each(["reboot", "capability", "preservation", "private-stage"])(
  "only emits allowlisted recovery diagnostics for %s",
  async (stage) => {
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...consent, status: "confirmed" });
    jest.mocked(recoverE2BDiskOnly).mockRejectedValueOnce(
      new DiskRecoveryError(stage, "private-provider-message", {
        authorization: "private-auth",
        sandboxId: "private-workspace",
      }),
    );
    await expect(
      executeCustomerRecovery("owner", token, "us-east-1"),
    ).rejects.toThrow("support reconciliation");
    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_workspace_customer_recovery_completed",
      {
        userId: "owner",
        outcome: "support_required",
        recovery_failure_reason: "other",
        recovery_stage: "disk_recovery",
        recovery_reason: "operation_failed",
        ...(stage !== "private-stage" ? { disk_recovery_stage: stage } : {}),
      },
    );
    expect(JSON.stringify(jest.mocked(phLogger.event).mock.calls)).not.toMatch(
      /private-|original-files/,
    );
  },
);

it.each([
  ["inventory", "probe_write", true],
  ["inventory", "probe_read", true],
  ["inventory", "probe_mismatch", true],
  ["inventory", "readiness", true],
  ["inventory", "listing", true],
  ["inventory", "inventory_bound", true],
  ["inventory", "metadata", true],
  ["inventory", "runtime_diagnostics", true],
  ["inventory", "claim_record", true],
  ["inventory", "private-step", false],
  ["inventory", { path: "private-path" }, false],
  ["inventory", undefined, false],
  ["backup", "listing", false],
])(
  "reports only an allowlisted inventory step (%s, %s)",
  async (stage, inventoryStep, reported) => {
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...consent, status: "confirmed" });
    jest.mocked(recoverE2BDiskOnly).mockRejectedValueOnce(
      new DiskRecoveryError(stage, "private-provider-message", {
        inventoryStep,
        sandboxId: "private-workspace",
      }),
    );
    await expect(
      executeCustomerRecovery("owner", token, "us-east-1"),
    ).rejects.toThrow("support reconciliation");
    expect(jest.mocked(phLogger.event).mock.calls).toEqual([
      [
        "cloud_workspace_customer_recovery_completed",
        {
          userId: "owner",
          outcome: "support_required",
          recovery_failure_reason: "other",
          recovery_stage: "disk_recovery",
          recovery_reason: "operation_failed",
          disk_recovery_stage: stage,
          ...(reported && { disk_recovery_inventory_step: inventoryStep }),
        },
      ],
    ]);
    expect(recoverE2BDiskOnly).toHaveBeenCalledTimes(1);
  },
);

it.each(["disabled", "lookup-error", "wrong-region"])(
  "settles confirmed consent when dispatch is %s, before provider work",
  async (condition) => {
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...consent, status: "confirmed" });
    if (condition === "disabled")
      jest
        .mocked(getPostHogBooleanFlagDecisionForUser)
        .mockResolvedValue(false);
    if (condition === "lookup-error")
      jest
        .mocked(getPostHogBooleanFlagDecisionForUser)
        .mockRejectedValueOnce(new Error("private-flag-error"));
    await expect(
      executeCustomerRecovery(
        "owner",
        token,
        condition === "wrong-region" ? "eu-central-1" : "us-east-1",
      ),
    ).rejects.toThrow("support reconciliation");
    expect(failConsent).toHaveBeenCalledWith("owner", token);
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_workspace_customer_recovery_completed",
      expect.objectContaining({
        outcome: "support_required",
        recovery_stage: "dispatch",
      }),
    );
  },
);
it.each(["offered", "executing", "failed"] as const)(
  "does not settle a %s receipt when a duplicate worker arrives",
  async (status) => {
    jest.mocked(readConsent).mockResolvedValue({ ...consent, status });
    await expect(
      executeCustomerRecovery("owner", token, "us-east-1"),
    ).rejects.toThrow();
    expect(failConsent).not.toHaveBeenCalled();
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  },
);

describe("fresh consent after a verified pre-reboot failure", () => {
  const failed = {
    ...consent,
    status: "failed" as const,
    failurePhase: "before_reboot" as const,
  };
  beforeEach(() => {
    jest.mocked(readConsent).mockResolvedValue(failed);
    jest.mocked(retryPreflightConsent).mockResolvedValue({
      ...consent,
      token: "6ad19af5-4d14-4d4b-aab7-90734610a6da",
    });
  });
  it("offers a new approval without dispatching recovery or reusing the old token", async () => {
    const view = await recoveryView("owner", "org-owner");
    expect(view).toMatchObject({
      status: "offered",
      token: "6ad19af5-4d14-4d4b-aab7-90734610a6da",
    });
    expect(getCurrentAgentEntitlementContext).toHaveBeenCalledWith({
      userId: "owner",
      organizationId: "org-owner",
    });
    expect(retryPreflightConsent).toHaveBeenCalledWith("owner", failed, target);
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
    expect(await confirmRecovery("owner", token, true, "org-owner")).toBeNull();
    expect(decideConsent).not.toHaveBeenCalled();
  });
  // The worker refuses a Free organization at execution, so renewing approval
  // for it would loop: approve, fail before reboot, and be asked again.
  it.each([
    [
      "is Free",
      "org-owner",
      () => Promise.resolve({ subscription: "free" as const }),
    ],
    ["cannot be resolved", "org-owner", () => Promise.reject(new Error("x"))],
    [
      "is missing",
      undefined,
      () => Promise.resolve({ subscription: "pro" as const }),
    ],
  ] as const)(
    "does not renew approval when the session organization %s",
    async (_case, organizationId, lookup) => {
      jest.mocked(getCurrentAgentEntitlementContext).mockImplementation(lookup);
      expect(await recoveryView("owner", organizationId)).toEqual({
        status: "support",
        reference: "CR-7ad19af5",
      });
      // A lookup without the organization could resolve a different plan.
      if (!organizationId)
        expect(getCurrentAgentEntitlementContext).not.toHaveBeenCalled();
      expect(retryPreflightConsent).not.toHaveBeenCalled();
      expect(decideConsent).not.toHaveBeenCalled();
      expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
      expect(phLogger.event).toHaveBeenCalledWith(
        "cloud_workspace_recovery_view_resolved",
        expect.objectContaining({
          recovery_view_status: "support",
          recovery_view_reason: "ineligible",
          recovery_eligibility_stage: "entitlement",
        }),
      );
    },
  );
  it("renews approval once the current session organization is paid again", async () => {
    jest
      .mocked(getCurrentAgentEntitlementContext)
      .mockImplementation(async ({ organizationId }) => ({
        subscription: organizationId === "org-paid" ? "pro" : "free",
      }));
    expect(await recoveryView("owner", "org-owner")).toMatchObject({
      status: "support",
    });
    expect(retryPreflightConsent).not.toHaveBeenCalled();
    expect(await recoveryView("owner", "org-paid")).toMatchObject({
      status: "offered",
      token: "6ad19af5-4d14-4d4b-aab7-90734610a6da",
    });
    expect(getCurrentAgentEntitlementContext).toHaveBeenLastCalledWith({
      userId: "owner",
      organizationId: "org-paid",
    });
    expect(retryPreflightConsent).toHaveBeenCalledTimes(1);
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  });
  it("waits for idle work before renewing approval", async () => {
    exists.mockResolvedValue(1);
    expect(await recoveryView("owner", "org-owner")).toMatchObject({
      status: "waiting",
    });
    expect(retryPreflightConsent).not.toHaveBeenCalled();
    expect(getCurrentAgentEntitlementContext).not.toHaveBeenCalled();
  });
  it("requires current failure evidence and never fabricates a new failure timestamp", async () => {
    jest.mocked(readFailures).mockResolvedValue(null);
    expect(await recoveryView("owner")).toMatchObject({ status: "hidden" });
    expect(retryPreflightConsent).not.toHaveBeenCalled();
  });
  it("does not transfer failed approval to a different workspace", async () => {
    jest
      .mocked(readFailures)
      .mockResolvedValue({ ...target, sandboxId: "other" });
    expect(await recoveryView("owner")).toMatchObject({ status: "support" });
    expect(retryPreflightConsent).not.toHaveBeenCalled();
  });
  it("keeps a reboot or unknown outcome support-only", async () => {
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...failed, failurePhase: "reboot_or_unknown" });
    expect(await recoveryView("owner")).toMatchObject({ status: "support" });
    expect(retryPreflightConsent).not.toHaveBeenCalled();
  });
  it("does not offer approval after a concurrent recovery claim wins", async () => {
    jest.mocked(retryPreflightConsent).mockResolvedValue(null);
    expect(await recoveryView("owner", "org-owner")).toMatchObject({
      status: "waiting",
    });
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  });
});

it("offers fresh consent after archiving a verified previous recovery, without dispatching", async () => {
  jest
    .mocked(readConsent)
    .mockResolvedValueOnce({ ...consent, status: "executing" })
    .mockResolvedValue(null);
  jest.mocked(readCloudWorkspaceState).mockResolvedValue({
    version: 1,
    phase: "e2b",
    token,
    sourceId: target.sandboxId,
    destinationId: target.sandboxId,
    region: target.region,
  });
  jest.mocked(readE2BDiskRecoveryResult).mockResolvedValue({
    token,
    status: "verified_ready",
    sandboxId: target.sandboxId,
    region: target.region,
    completedAt: new Date(Date.now() - 60000).toISOString(),
  });
  jest.mocked(reconcileCompletedRecovery).mockResolvedValue(true);
  expect((await recoveryView("owner")).status).toBe("offered");
  expect(offerConsent).toHaveBeenCalledWith("owner", target);
  expect(decideConsent).not.toHaveBeenCalled();
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
});
it.each([false, true])(
  "retained paused copies only permit recovery with an exact pin (pinned=%s)",
  async (pinned) => {
    if (pinned)
      jest.mocked(readCloudWorkspaceState).mockResolvedValue({
        version: 1,
        phase: "e2b",
        token,
        sourceId: target.sandboxId,
        destinationId: target.sandboxId,
        region: target.region,
      });
    const pages = [[{ ...info, sandboxId: "retained-copy" }], [info]];
    let page = 0;
    jest.mocked(Sandbox.list).mockReturnValue({
      get hasNext() {
        return page < pages.length;
      },
      nextItems: async () => pages[page++],
    } as never);
    expect((await recoveryView("owner")).status).toBe(
      pinned ? "offered" : "support",
    );
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  },
);

it("automatically reoffers an expired unclaimed dispatch after fresh checks without rebooting", async () => {
  jest
    .mocked(readConsent)
    .mockResolvedValueOnce({
      ...consent,
      status: "confirmed",
      confirmedAt: Date.now() - 11 * 60000,
    })
    .mockResolvedValue({
      ...consent,
      status: "failed",
      failurePhase: "before_reboot",
    });
  jest.mocked(retryPreflightConsent).mockResolvedValue({
    ...consent,
    token: "6ad19af5-4d14-4d4b-aab7-90734610a6da",
  });
  expect((await recoveryView("owner", "org-owner")).status).toBe("offered");
  // The reconciled read keeps the session's organization for the paid check.
  expect(getCurrentAgentEntitlementContext).toHaveBeenCalledWith({
    userId: "owner",
    organizationId: "org-owner",
  });
  expect(failConsent).toHaveBeenCalledWith("owner", token, expect.any(Number));
  expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  expect(decideConsent).not.toHaveBeenCalled();
});

describe("workspaces created with a creation token", () => {
  // Every workspace HackerAI creates carries this key; it is not a hold.
  const created = {
    ...info,
    metadata: {
      ...info.metadata,
      secure: "true",
      workspaceCreationToken: "5ad19af5-4d14-4d4b-aab7-90734610a6da",
    },
  };
  it("are eligible for the consented recovery", async () => {
    jest.mocked(Sandbox.getInfo).mockResolvedValue(created as never);
    jest.mocked(Sandbox.list).mockReturnValue({
      hasNext: false,
      nextItems: async () => [created],
    } as never);
    expect(await recoveryView("owner")).toMatchObject({ status: "offered" });
  });
  it("still need operator review when other metadata is present", async () => {
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      ...created,
      metadata: { ...created.metadata, preservationHold: "true" },
    } as never);
    expect(await recoveryView("owner")).toMatchObject({ status: "support" });
    expect(offerConsent).not.toHaveBeenCalled();
  });
});

describe("E2B refuses to restore memory captured with a hung guest agent", () => {
  // One refusal is definite: the provider repeats it until a reboot.
  const refused = {
    ...target,
    attempts: [token],
    uncertain: false,
    reason: "guest_agent_unresponsive" as const,
  };
  const refusalRollout = (enabled: boolean | null) =>
    jest
      .mocked(getPostHogBooleanFlagDecisionForUser)
      .mockImplementation(async (flag) =>
        flag === GUEST_UNRESPONSIVE_RECOVERY_FLAG ? enabled : true,
      );
  beforeEach(() => {
    jest.mocked(readFailures).mockResolvedValue(refused);
  });

  it("offers the consented recovery after a single refusal, without rebooting", async () => {
    refusalRollout(true);
    expect(await recoveryView("owner")).toEqual({
      status: "offered",
      token,
      reference: "CR-7ad19af5",
      failureReason: "guest_agent_unresponsive",
    });
    expect(offerConsent).toHaveBeenCalledWith("owner", refused);
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  });

  it.each([false, null])(
    "changes nothing while its rollout is off or unavailable (%s)",
    async (decision) => {
      refusalRollout(decision);
      // One failed acquisition stays an ordinary retry, as before.
      expect(await recoveryView("owner")).toEqual({ status: "hidden" });
      // Repeated refusals stay with support, as the 409 always did.
      jest.mocked(readFailures).mockResolvedValue({
        ...refused,
        attempts: target.attempts,
      });
      expect(await recoveryView("owner")).toEqual({
        status: "support",
        reference: "CR-7ad19af5",
      });
      expect(offerConsent).not.toHaveBeenCalled();
      expect(Sandbox.getInfo).not.toHaveBeenCalled();
    },
  );

  it("runs the one confirmed recovery and labels its outcome for the rollout readout", async () => {
    refusalRollout(true);
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...consent, target: refused, status: "confirmed" });
    await expect(
      executeCustomerRecovery("owner", token, "us-east-1"),
    ).resolves.toEqual({ status: "verified" });
    expect(recoverE2BDiskOnly).toHaveBeenCalledTimes(1);
    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_workspace_customer_recovery_completed",
      {
        userId: "owner",
        outcome: "verified",
        recovery_failure_reason: "guest_agent_unresponsive",
      },
    );
  });

  it("cannot confirm or execute an earlier offer after the rollout is disabled", async () => {
    refusalRollout(false);
    const offer = { ...consent, target: refused };
    jest.mocked(readConsent).mockResolvedValue(offer);
    expect(await recoveryView("owner")).toMatchObject({ status: "support" });
    await expect(
      confirmRecovery("owner", token, true, "org-owner"),
    ).rejects.toThrow();
    expect(decideConsent).not.toHaveBeenCalled();
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...offer, status: "confirmed" });
    await expect(
      executeCustomerRecovery("owner", token, "us-east-1"),
    ).rejects.toThrow("support reconciliation");
    expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
  });

  it.each([
    ["a running workspace", { state: "running" }],
    ["an unverified lifecycle", { lifecycle: { onTimeout: "kill" } }],
  ])("keeps every provider safeguard: %s", async (_label, change) => {
    refusalRollout(true);
    jest
      .mocked(Sandbox.getInfo)
      .mockResolvedValue({ ...info, ...change } as never);
    expect(await recoveryView("owner")).toMatchObject({ status: "support" });
    expect(offerConsent).not.toHaveBeenCalled();
  });

  it("waits for recent activity to drain before offering", async () => {
    refusalRollout(true);
    exists.mockResolvedValue(1);
    expect(await recoveryView("owner")).toMatchObject({ status: "waiting" });
    expect(offerConsent).not.toHaveBeenCalled();
  });

  it("does not treat a later uncertain failure as the refusal", async () => {
    refusalRollout(true);
    // The store drops the reason when any other failure follows it.
    jest.mocked(readFailures).mockResolvedValue({
      ...target,
      uncertain: true,
      timeoutOnly: false,
    });
    expect(await recoveryView("owner")).toMatchObject({ status: "support" });
    expect(offerConsent).not.toHaveBeenCalled();
  });
});

describe("recovery status analytics", () => {
  const reported = () =>
    jest
      .mocked(phLogger.event)
      .mock.calls.filter(
        ([name]) => name === "cloud_workspace_recovery_view_resolved",
      )
      .map(([, fields]) => fields);

  it.each([
    [
      "an offer",
      () => {},
      { recovery_view_status: "offered", recovery_failure_reason: "other" },
    ],
    [
      "a support-only uncertain outcome",
      () =>
        jest
          .mocked(readFailures)
          .mockResolvedValue({ ...target, uncertain: true }),
      {
        recovery_view_status: "support",
        recovery_view_reason: "uncertain_outcome",
      },
    ],
    [
      "a refusal outside its rollout",
      () => {
        jest
          .mocked(getPostHogBooleanFlagDecisionForUser)
          .mockImplementation(
            async (flag) => flag !== GUEST_UNRESPONSIVE_RECOVERY_FLAG,
          );
        jest.mocked(readFailures).mockResolvedValue({
          ...target,
          reason: "guest_agent_unresponsive",
        });
      },
      {
        recovery_view_status: "support",
        recovery_view_reason: "refusal_rollout_disabled",
        recovery_failure_reason: "guest_agent_unresponsive",
      },
    ],
    [
      "the eligibility check that refused",
      () =>
        jest.mocked(Sandbox.getInfo).mockResolvedValue({
          ...info,
          metadata: { ...info.metadata, preservationHold: "true" },
        } as never),
      {
        recovery_view_status: "support",
        recovery_view_reason: "ineligible",
        recovery_eligibility_stage: "provider_identity",
        recovery_provider_identity_check: "metadata",
      },
    ],
    [
      "a single ordinary failure that needs no recovery",
      () =>
        jest
          .mocked(readFailures)
          .mockResolvedValue({ ...target, attempts: [token] }),
      {
        recovery_view_status: "not_needed",
        recovery_view_reason: "insufficient_failures",
      },
    ],
  ])(
    "reports %s with closed labels only",
    async (_label, arrange, expected) => {
      arrange();
      await recoveryView("owner");
      expect(reported()).toEqual([expect.objectContaining(expected)]);
      const [fields] = reported();
      // The person is identified only by the event's distinct id.
      expect(Object.keys(fields ?? {}).sort()).toEqual(
        [
          "userId",
          "cloud_workspace_recovery_view_event_version",
          "recovery_view_status",
          "recovery_view_reason",
          "recovery_eligibility_stage",
          "recovery_failure_reason",
          // Present only when the provider identity stage refused.
          ...("recovery_provider_identity_check" in expected
            ? ["recovery_provider_identity_check"]
            : []),
        ].sort(),
      );
      const serialized = JSON.stringify({ ...fields, userId: undefined });
      for (const identifier of [
        target.sandboxId,
        token,
        "CR-",
        target.template,
      ])
        expect(serialized).not.toContain(identifier);
    },
  );

  describe("provider identity check", () => {
    const expectNothingPrivate = (view: unknown) =>
      expect(
        JSON.stringify([
          view,
          jest.mocked(phLogger.event).mock.calls,
          jest.mocked(claimRecoveryViewEvent).mock.calls,
        ]),
      ).not.toMatch(/private/i);

    const { metadata } = info;
    it.each([
      ["sandbox_id", { sandboxId: "private-workspace" }],
      ["paused_state", { state: "running" }],
      ["owner", { metadata: { ...metadata, userID: "private-user" } }],
      ["cluster", { metadata: { ...metadata, e2bCluster: "private-cluster" } }],
      ["template", { metadata: { ...metadata, template: "private-template" } }],
      [
        "version",
        { metadata: { ...metadata, sandboxVersion: "private-version" } },
      ],
      ["lifecycle", { lifecycle: { autoResume: false, onTimeout: "kill" } }],
      ["lifecycle", { lifecycle: { onTimeout: "pause" } }],
      ["metadata", { metadata: { ...metadata, privateHold: "private-hold" } }],
    ])("names a %s mismatch: %j", async (check, change) => {
      jest
        .mocked(Sandbox.getInfo)
        .mockResolvedValue({ ...info, ...change } as never);
      const view = await recoveryView("owner");
      expect(view).toEqual({ status: "support", reference: "CR-7ad19af5" });
      expect(reported()).toEqual([
        expect.objectContaining({
          recovery_view_status: "support",
          recovery_eligibility_stage: "provider_identity",
          recovery_provider_identity_check: check,
        }),
      ]);
      expectNothingPrivate(view);
      expect(Sandbox.list).not.toHaveBeenCalled();
      expect(offerConsent).not.toHaveBeenCalled();
    });

    it("names only the first of several mismatches, in evaluation order", async () => {
      const wrong = {
        sandboxId: "other",
        state: "running",
        metadata: {
          userID: "other",
          e2bCluster: "eu",
          template: "other",
          sandboxVersion: "v11",
          preservationHold: "true",
        },
        lifecycle: { autoResume: false, onTimeout: "kill" },
      };
      jest.mocked(Sandbox.getInfo).mockResolvedValue(wrong as never);
      // Correct each reported mismatch in turn to reveal the next one.
      const corrections: [string, () => void][] = [
        ["sandbox_id", () => (wrong.sandboxId = info.sandboxId)],
        ["paused_state", () => (wrong.state = info.state)],
        ["owner", () => (wrong.metadata.userID = metadata.userID)],
        ["cluster", () => (wrong.metadata.e2bCluster = metadata.e2bCluster)],
        ["template", () => (wrong.metadata.template = metadata.template)],
        [
          "version",
          () => (wrong.metadata.sandboxVersion = metadata.sandboxVersion),
        ],
        ["lifecycle", () => (wrong.lifecycle = info.lifecycle)],
        ["metadata", () => {}],
      ];
      for (const [, correct] of corrections) {
        await recoveryView("owner");
        correct();
      }
      expect(
        reported().map((fields) => fields?.recovery_provider_identity_check),
      ).toEqual(corrections.map(([check]) => check));
    });

    it.each([
      ["waiting", new DOMException("private-timeout", "TimeoutError")],
      ["support", new NotFoundError("private-provider-text")],
    ])(
      "separates a failed lookup from a mismatch while staying %s",
      async (status, error) => {
        jest.mocked(Sandbox.getInfo).mockRejectedValueOnce(error);
        const view = await recoveryView("owner");
        expect(view).toEqual({ status, reference: "CR-7ad19af5" });
        expect(reported()).toEqual([
          expect.objectContaining({
            recovery_view_status: status,
            recovery_eligibility_stage: "provider_identity",
            recovery_provider_identity_check: "lookup",
          }),
        ]);
        expectNothingPrivate(view);
      },
    );

    it("names routing when the region becomes unavailable before the lookup", async () => {
      const { "us-east-1": manifest } = JSON.parse(
        process.env.CLOUD_DISK_RECOVERY_TARGETS!,
      );
      process.env.E2B_EU_API_KEY = "synthetic-key";
      delete process.env.E2B_EU_DOMAIN;
      delete process.env.E2B_EU_TEMPLATE;
      process.env.CLOUD_DISK_RECOVERY_TARGETS = JSON.stringify({
        "eu-central-1": { ...manifest, expectedDomain: "e2b-juliett.dev" },
      });
      jest
        .mocked(readFailures)
        .mockResolvedValue({ ...target, region: "eu-central-1" });
      // The last read before provider identity.
      jest.mocked(listActiveSubagentsForUser).mockImplementation(async () => {
        delete process.env.E2B_EU_API_KEY;
        return { runs: [], hasMore: false };
      });
      expect(await recoveryView("owner")).toEqual({
        status: "support",
        reference: "CR-7ad19af5",
      });
      expect(reported()).toEqual([
        expect.objectContaining({
          recovery_eligibility_stage: "provider_identity",
          recovery_provider_identity_check: "routing",
        }),
      ]);
      expect(Sandbox.getInfo).not.toHaveBeenCalled();
    });

    it.each([
      [
        "an inventory refusal",
        () =>
          jest.mocked(Sandbox.list).mockReturnValue({
            hasNext: false,
            nextItems: async () => [info, { ...info, sandboxId: "other" }],
          } as never),
        {
          recovery_view_status: "support",
          recovery_view_reason: "ineligible",
          recovery_eligibility_stage: "provider_inventory",
          recovery_failure_reason: "other",
        },
      ],
      [
        "an offer",
        () => {},
        { recovery_view_status: "offered", recovery_failure_reason: "other" },
      ],
    ])(
      "is absent from %s, whose deduplication state is unchanged",
      async (_label, arrange, state) => {
        arrange();
        await recoveryView("owner");
        expect(reported()).toHaveLength(1);
        expect(reported()[0]).not.toHaveProperty(
          "recovery_provider_identity_check",
        );
        expect(claimRecoveryViewEvent).toHaveBeenCalledWith(
          "owner",
          JSON.stringify(state),
        );
      },
    );

    it("stays out of consent errors and the worker outcome, which still fail closed", async () => {
      jest
        .mocked(Sandbox.getInfo)
        .mockResolvedValue({ ...info, state: "running" } as never);
      jest.mocked(readConsent).mockResolvedValue(consent);
      const refusal = await confirmRecovery(
        "owner",
        token,
        true,
        "org-owner",
      ).catch((error) => error);
      expect(refusal).toBeInstanceOf(RecoveryUnavailable);
      expect(refusal.message).toBe("");
      expect(Object.keys(refusal)).toEqual([]);
      expect(decideConsent).not.toHaveBeenCalled();

      jest
        .mocked(readConsent)
        .mockResolvedValue({ ...consent, status: "confirmed" });
      await expect(
        executeCustomerRecovery("owner", token, "us-east-1"),
      ).rejects.toThrow("Recovery requires support reconciliation");
      expect(recoverE2BDiskOnly).not.toHaveBeenCalled();
      expect(failConsent).toHaveBeenCalledWith("owner", token);
      expect(jest.mocked(phLogger.event).mock.calls).toEqual([
        [
          "cloud_workspace_customer_recovery_completed",
          {
            userId: "owner",
            outcome: "support_required",
            recovery_failure_reason: "other",
            recovery_stage: "provider_identity",
            recovery_reason: "ineligible",
          },
        ],
      ]);
    });
  });

  it("labels an existing offer with the refusal that now permits it", async () => {
    // The consent still holds the ordinary failures it was issued for.
    jest.mocked(readConsent).mockResolvedValue(consent);
    jest.mocked(readFailures).mockResolvedValue({
      ...target,
      reason: "guest_agent_unresponsive",
    });
    expect(await recoveryView("owner")).toMatchObject({
      status: "offered",
      failureReason: "guest_agent_unresponsive",
    });
    expect(reported()).toEqual([
      expect.objectContaining({
        recovery_failure_reason: "guest_agent_unresponsive",
      }),
    ]);
  });

  it("keeps an in-progress recovery visible when the labelling read fails", async () => {
    // An executing consent resolves its view without reading failures.
    jest
      .mocked(readConsent)
      .mockResolvedValue({ ...consent, status: "executing" });
    jest.mocked(readFailures).mockRejectedValue(new Error("store unavailable"));
    expect(await recoveryView("owner")).toMatchObject({ status: "recovering" });
  });

  it("keeps a hidden view when the reads that only label it fail", async () => {
    jest
      .mocked(readFailures)
      .mockResolvedValueOnce({ ...target, attempts: [token] })
      .mockRejectedValue(new Error("store unavailable"));
    expect(await recoveryView("owner")).toEqual({ status: "hidden" });
  });

  it("reports nothing when no failure is recorded", async () => {
    jest.mocked(readFailures).mockResolvedValue(null);
    expect(await recoveryView("owner")).toEqual({ status: "hidden" });
    expect(claimRecoveryViewEvent).not.toHaveBeenCalled();
    expect(reported()).toEqual([]);
  });

  it("does not repeat an unchanged status while the page polls", async () => {
    jest
      .mocked(claimRecoveryViewEvent)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    await recoveryView("owner");
    await recoveryView("owner");
    expect(reported()).toHaveLength(1);
    const states = jest
      .mocked(claimRecoveryViewEvent)
      .mock.calls.map(([, state]) => state);
    expect(states[0]).toBe(states[1]);
  });

  it.each([
    [
      "the deduplication store",
      () =>
        jest
          .mocked(claimRecoveryViewEvent)
          .mockRejectedValue(new Error("store unavailable")),
    ],
    [
      "event capture",
      () =>
        jest.mocked(phLogger.event).mockImplementation(() => {
          throw new Error("analytics unavailable");
        }),
    ],
  ])("still shows the offer when %s fails", async (_label, arrange) => {
    arrange();
    expect(await recoveryView("owner")).toEqual({
      status: "offered",
      token,
      reference: "CR-7ad19af5",
    });
  });
});

/** @jest-environment node */

import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

const mockReadAssignment = jest.fn<() => Promise<unknown>>();
const mockWriteAssignment = jest.fn<() => Promise<"OK" | null>>();
const mockFlag = jest.fn<() => Promise<unknown>>();
const mockListMemberships = jest.fn<() => Promise<unknown>>();
const mockGetOrganization = jest.fn<() => Promise<unknown>>();
const mockListCustomers = jest.fn<() => Promise<unknown>>();
const mockListSubscriptions = jest.fn<() => Promise<unknown>>();
const mockEvent = jest.fn();
const mockFlush = jest.fn();

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => ({
    get: mockReadAssignment,
    set: mockWriteAssignment,
  }),
}));
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: () => ({
    getFeatureFlagResult: mockFlag,
    capture: mockEvent,
    flush: mockFlush,
  }),
}));
jest.mock("next/server", () => ({
  ...jest.requireActual<object>("next/server"),
  after: (callback: () => void) => callback(),
}));
jest.mock("@/app/api/workos", () => ({
  workos: {
    userManagement: { listOrganizationMemberships: mockListMemberships },
    organizations: { getOrganization: mockGetOrganization },
  },
}));
jest.mock("@/app/api/stripe", () => ({
  stripe: {
    customers: { list: mockListCustomers },
    subscriptions: { list: mockListSubscriptions },
  },
}));

const { resolveProPlusEntryVariant } =
  require("../pro-plus-entry.server") as typeof import("../pro-plus-entry.server");
const request = new NextRequest(
  "https://hackerai.example/api/pricing/entry-plan",
  { headers: { cookie: "hackerai_analytics_consent=accepted" } },
);
const session = { userId: "user_new", subscription: "free" };
const account = {
  email: "new@example.test",
  createdAt: "2026-01-02T00:00:00Z",
};

describe("Pro+ entry assignment", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockReadAssignment.mockResolvedValue(null);
    mockWriteAssignment.mockResolvedValue("OK");
    mockListMemberships.mockResolvedValue({ data: [] });
    mockListCustomers.mockResolvedValue({ data: [], has_more: false });
    mockFlag.mockResolvedValue({
      enabled: true,
      variant: "test",
      payload: { version: 1, enrollmentStartAt: "2026-01-01T00:00:00Z" },
    });
  });

  it("keeps existing and currently paid accounts out of the experiment", async () => {
    await expect(
      resolveProPlusEntryVariant(request, session, {
        ...account,
        createdAt: "2025-12-31T23:59:59Z",
      }),
    ).resolves.toBeUndefined();
    await expect(
      resolveProPlusEntryVariant(
        request,
        {
          ...session,
          subscription: "pro",
        },
        account,
      ),
    ).resolves.toBeUndefined();
    expect(mockWriteAssignment).not.toHaveBeenCalled();
    expect(mockEvent).not.toHaveBeenCalled();
  });

  it("excludes free accounts with prior billing from another membership", async () => {
    mockListMemberships.mockResolvedValue({
      data: [{ organizationId: "org_other" }],
    });
    mockGetOrganization.mockResolvedValue({ stripeCustomerId: "cus_other" });
    mockListSubscriptions.mockResolvedValue({ data: [{ status: "canceled" }] });

    await expect(
      resolveProPlusEntryVariant(request, session, account),
    ).resolves.toBeUndefined();
    expect(mockListSubscriptions).toHaveBeenCalledWith({
      customer: "cus_other",
      status: "all",
      limit: 1,
    });
    expect(mockWriteAssignment).not.toHaveBeenCalled();
  });

  it("returns the stored winner when the first offer resolves concurrently", async () => {
    mockWriteAssignment.mockResolvedValue(null);
    const assignedAt = "2026-01-02T01:23:00Z";
    mockReadAssignment
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ variant: "control", assignedAt });

    await expect(
      resolveProPlusEntryVariant(request, session, account),
    ).resolves.toBe("control");
    await expect(
      resolveProPlusEntryVariant(request, session, account),
    ).resolves.toBe("control");
    expect(mockFlag).toHaveBeenCalledTimes(1);
    expect(mockFlag).toHaveBeenCalledWith(
      "hac248_pro_plus_entry_plan",
      session.userId,
      {
        sendFeatureFlagEvents: false,
      },
    );
    expect(mockEvent).toHaveBeenCalledTimes(2);
    expect(mockEvent.mock.calls[0]).toEqual(mockEvent.mock.calls[1]);
    expect(mockEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "hac248_pro_plus_entry_assigned",
        timestamp: new Date(assignedAt),
        properties: expect.objectContaining({
          pricing_experiment_variant: "control",
        }),
      }),
    );
  });

  it("keeps the current offer when enrollment is off", async () => {
    mockFlag.mockResolvedValue({ enabled: false });
    await expect(
      resolveProPlusEntryVariant(request, session, account),
    ).resolves.toBeUndefined();
    expect(mockWriteAssignment).not.toHaveBeenCalled();
  });
});

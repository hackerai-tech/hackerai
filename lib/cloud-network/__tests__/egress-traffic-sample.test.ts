import { phLogger } from "@/lib/posthog/server";
import {
  parseCounters,
  sampleManagedEgressTraffic,
} from "../egress-traffic-sample";

jest.mock("@/lib/posthog/server", () => ({ phLogger: { event: jest.fn() } }));

const POOL = {
  addresses: ["198.51.100.10:1081", "198.51.100.11:1081"],
  username: "qa-pool-user",
  password: "synthetic-pool-secret",
};
const originalEnv = process.env;
beforeEach(() => {
  jest.clearAllMocks();
  process.env = {
    ...originalEnv,
    // The minimal pilot configuration: the pin alone enrolls the account.
    E2B_MANAGED_EGRESS_CLUSTERS: "us",
    E2B_MANAGED_EGRESS_US_POOL: JSON.stringify(POOL),
    E2B_MANAGED_EGRESS_US_ASSIGNMENTS: "owner=198.51.100.11:1081",
  };
  for (const name of [
    "E2B_MANAGED_EGRESS_ENABLED",
    "E2B_MANAGED_EGRESS_USERS",
    "E2B_MANAGED_EGRESS_DESTINATIONS",
  ])
    delete process.env[name];
});
afterAll(() => {
  process.env = originalEnv;
});

const sandbox = (run: jest.Mock) => ({
  sandboxId: "us-workspace",
  commands: { run },
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

it("records the pinned pool address and the workspace's cumulative counters", async () => {
  const run = jest.fn(async () => ({ stdout: "20159811\n5142414\n" }));
  sampleManagedEgressTraffic(sandbox(run), "owner", "us");
  await settle();
  expect(run).toHaveBeenCalledWith(
    expect.stringContaining("/sys/class/net/eth0/statistics/rx_bytes"),
    { timeoutMs: 5_000, requestTimeoutMs: 5_000 },
  );
  expect(phLogger.event).toHaveBeenCalledWith("managed_egress_traffic_sample", {
    userId: "owner",
    cluster: "us",
    proxy_address: "198.51.100.11:1081",
    sandbox_id: "us-workspace",
    rx_bytes: 20159811,
    tx_bytes: 5142414,
    managed_egress_traffic_sample_event_version: 1,
  });
});

it.each<[string, () => void, string, "us" | "eu"]>([
  [
    "an account outside the pilot",
    () => {
      process.env.E2B_MANAGED_EGRESS_US_ASSIGNMENTS =
        "qa-other=198.51.100.11:1081";
    },
    "owner",
    "us",
  ],
  [
    "a paused pool",
    () => {
      delete process.env.E2B_MANAGED_EGRESS_CLUSTERS;
    },
    "owner",
    "us",
  ],
  ["an EU workspace", () => {}, "owner", "eu"],
  [
    "invalid pool configuration",
    () => {
      process.env.E2B_MANAGED_EGRESS_US_POOL = "not json";
    },
    "owner",
    "us",
  ],
])("never samples or throws for %s", async (_label, setup, userId, cluster) => {
  setup();
  const run = jest.fn(async () => ({ stdout: "1\n2\n" }));
  expect(() =>
    sampleManagedEgressTraffic(sandbox(run), userId, cluster),
  ).not.toThrow();
  await settle();
  expect(run).not.toHaveBeenCalled();
  expect(phLogger.event).not.toHaveBeenCalled();
});

it("drops a failed or malformed read without an event or a rejection", async () => {
  const failed = jest.fn(async () => {
    throw new Error("command timed out");
  });
  sampleManagedEgressTraffic(sandbox(failed), "owner", "us");
  const malformed = jest.fn(async () => ({ stdout: "cat: no such file\n" }));
  sampleManagedEgressTraffic(sandbox(malformed), "owner", "us");
  await settle();
  expect(failed).toHaveBeenCalled();
  expect(malformed).toHaveBeenCalled();
  expect(phLogger.event).not.toHaveBeenCalled();
});

it.each([
  ["", null],
  ["12\n", null],
  ["12\n34\n56\n", null],
  ["-1\n34\n", null],
  ["1e3\n34\n", null],
  ["99999999999999999999\n1\n", null],
  ["12\n34\n", { rx: 12, tx: 34 }],
  ["  12\n34  ", { rx: 12, tx: 34 }],
])("parses counters %p strictly", (stdout, expected) => {
  expect(parseCounters(stdout)).toEqual(expected);
});

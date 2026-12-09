/** @jest-environment node */
jest.mock("@trigger.dev/sdk", () => ({
  schedules: { task: (definition: unknown) => definition },
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("@/lib/rate-limit/redis", () => ({ createRedisClient: jest.fn() }));

import { logger } from "@trigger.dev/sdk";
import fixture from "@/scripts/egress/tests/credentials.json";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { registerAttributedWorkspace } from "@/lib/cloud-network/egress-attribution";
import {
  ingestTelemetryBatch,
  telemetryBatchSchema,
  telemetryMinuteKey,
} from "@/lib/cloud-network/egress-telemetry";
import {
  EgressBurstAlertError,
  egressBurstAlertsTask,
  runEgressBurstAlerts,
} from "../egress-burst-alerts";

const [first, second, europe] = fixture.vectors;
const MINUTE = 30_000_000;
const OLDEST = MINUTE - 5;
/** Runs two minutes after MINUTE, so MINUTE is the latest settled window. */
const at = (minute = MINUTE) => new Date((minute + 2) * 60_000);
const originalEnv = process.env;
let store: Map<string, string>;
let redis: Record<string, jest.Mock>;
/** Key-value semantics of the Upstash calls the task uses. */
function fakeRedis() {
  store = new Map();
  const read = (key: string) => {
    const value = store.get(key);
    return value === undefined ? null : JSON.parse(value);
  };
  redis = {
    set: jest.fn(
      async (key: string, value: string, opts?: { nx?: boolean }) => {
        if (opts?.nx && store.has(key)) return null;
        store.set(key, value);
        return "OK";
      },
    ),
    get: jest.fn(async (key: string) => read(key)),
    mget: jest.fn(async (...keys: string[]) => keys.map(read)),
    expire: jest.fn(async () => 1),
  };
  jest.mocked(createRedisClient).mockReturnValue(redis as never);
}

type Count = { owner: string; workspace: string; connections: number };
/** Through the real ingestion path, as the route stores collector uploads. */
async function upload(
  region: "us" | "eu",
  minute: number,
  counts: Count[] = [],
  extra: Partial<Record<string, unknown>> = {},
) {
  const batch = telemetryBatchSchema.parse({
    version: 1,
    region,
    minute,
    complete: true,
    droppedEvents: 0,
    droppedBatches: 0,
    overflowConnections: 0,
    counts,
    ...extra,
  });
  const body = Buffer.from(JSON.stringify(batch));
  expect(
    await ingestTelemetryBatch(redis as never, batch, body, minute * 60_000),
  ).toBe("accepted");
}
/** Only managed-egress regions (EU) run a collector; US uses direct egress. */
async function uploadQuietMinute(minute: number) {
  await upload("eu", minute);
}
function removeEuFixtureHistory() {
  for (let minute = OLDEST; minute <= MINUTE - 3; minute++)
    store.delete(telemetryMinuteKey("eu", minute));
}
const count = (vector: typeof first, connections: number) => ({
  owner: vector.owner,
  workspace: vector.workspace,
  connections,
});
const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (rejection: unknown) => rejection,
  );
  expect(error).toBeInstanceOf(EgressBurstAlertError);
  return error as EgressBurstAlertError;
};
const ok = (promise: Promise<unknown>) =>
  expect(promise).resolves.toEqual({ status: "ok" });

const volumeWarnings = () =>
  jest
    .mocked(logger.warn)
    .mock.calls.filter(([message]) => message === "High connection volume");

beforeEach(async () => {
  jest.clearAllMocks();
  process.env = {
    ...originalEnv,
    E2B_EGRESS_BURST_ALERTS_ENABLED: "true",
    E2B_EGRESS_BURST_THRESHOLD: "5",
    E2B_MANAGED_EGRESS_CLUSTERS: "eu",
  };
  fakeRedis();
  // Quiet coverage at the warning deadline for runs at MINUTE.
  for (let minute = OLDEST; minute <= MINUTE - 3; minute++)
    await uploadQuietMinute(minute);
});
afterAll(() => {
  process.env = originalEnv;
});

it("warns with verified IDs without failing", async () => {
  await registerAttributedWorkspace("eu", first, first.userId, first.sandboxId);
  // Registered to someone else: never reported as this owner's sandbox.
  store.set(
    `egress-attribution:v1:eu:workspace:${second.workspace}`,
    JSON.stringify({
      userId: "user_other",
      sandboxId: "foreign",
      owner: first.owner,
    }),
  );
  const quiet = {
    owner: "a".repeat(32),
    workspace: "b".repeat(32),
    connections: 4,
  };
  // 3 + 2 crosses the threshold; neither workspace does alone.
  await upload("eu", MINUTE, [count(first, 3), count(second, 2), quiet]);

  await ok(runEgressBurstAlerts(at()));
  expect(volumeWarnings()).toEqual([
    [
      "High connection volume",
      {
        region: "eu",
        minute: MINUTE,
        ownerRef: first.owner,
        userId: first.userId,
        sandboxIds: [first.sandboxId],
        unverifiedWorkspaces: 1,
        workspaces: 2,
        connections: 5,
        threshold: 5,
      },
    ],
  ]);
  expect(logger.error).not.toHaveBeenCalled();
});

it("warns about unattributed overflow without failing", async () => {
  await upload("eu", MINUTE, [], { overflowConnections: 7 });
  await ok(runEgressBurstAlerts(at()));
  expect(volumeWarnings()).toEqual([
    [
      "High connection volume",
      {
        region: "eu",
        minute: MINUTE,
        unattributed: true,
        connections: 7,
        threshold: 5,
      },
    ],
  ]);
});

it("deduplicates a logged minute and warns again for a new minute", async () => {
  await upload("eu", MINUTE, [count(first, 9)]);
  // Concurrent runs both succeed; at worst the warning is duplicated.
  const results = await Promise.allSettled([
    runEgressBurstAlerts(at()),
    runEgressBurstAlerts(at()),
  ]);
  expect(results.map(({ status }) => status)).toEqual([
    "fulfilled",
    "fulfilled",
  ]);
  const afterConcurrent = volumeWarnings().length;
  expect(afterConcurrent).toBeGreaterThanOrEqual(1);
  expect(afterConcurrent).toBeLessThanOrEqual(2);

  // Three minutes later MINUTE is still in the 6-minute window, not logged again.
  await uploadQuietMinute(MINUTE - 2);
  await uploadQuietMinute(MINUTE - 1);
  await ok(runEgressBurstAlerts(at(MINUTE + 3)));
  expect(volumeWarnings()).toHaveLength(afterConcurrent);

  // A new minute for the same owner gets its own warning.
  await upload("eu", MINUTE + 3, [count(first, 6)]);
  await ok(runEgressBurstAlerts(at(MINUTE + 3)));
  expect(volumeWarnings()).toHaveLength(afterConcurrent + 1);
  expect(volumeWarnings().at(-1)).toEqual([
    "High connection volume",
    expect.objectContaining({ minute: MINUTE + 3, connections: 6 }),
  ]);
});

it("logs the 20 largest candidates first and the rest next run", async () => {
  const owners = Array.from({ length: 25 }, (_, index) => ({
    owner: index.toString(16).padStart(32, "0"),
    workspace: "f".repeat(32),
    connections: 5 + index,
  }));
  await upload("eu", MINUTE, owners);
  await ok(runEgressBurstAlerts(at()));
  const loggedCounts = () =>
    volumeWarnings().map(([, data]) => data?.connections);
  expect(loggedCounts()).toEqual(
    Array.from({ length: 20 }, (_, index) => 29 - index),
  );
  expect(logger.warn).toHaveBeenCalledWith(
    "High connection volume warnings deferred to the next run",
    { pending: 25, warned: 20 },
  );

  await ok(runEgressBurstAlerts(at()));
  await ok(runEgressBurstAlerts(at()));
  expect(loggedCounts()).toEqual(
    Array.from({ length: 25 }, (_, index) => 29 - index),
  );
});

it("logs an expiring warning ahead of stronger warnings that can wait", async () => {
  store.delete(telemetryMinuteKey("eu", OLDEST));
  await upload("eu", OLDEST, [count(first, 5)]);
  await upload(
    "eu",
    MINUTE,
    Array.from({ length: 20 }, (_, index) => ({
      ...count(first, 6),
      owner: index.toString(16).padStart(32, "0"),
    })),
  );

  await ok(runEgressBurstAlerts(at()));
  expect(volumeWarnings()).toHaveLength(20);
  expect(volumeWarnings()[0][1]).toMatchObject({
    minute: OLDEST,
    connections: 5,
  });

  await uploadQuietMinute(MINUTE - 2);
  await uploadQuietMinute(MINUTE - 1);
  await ok(runEgressBurstAlerts(at(MINUTE + 3)));
  expect(volumeWarnings()).toHaveLength(21);
  expect(volumeWarnings()[20][1]).toMatchObject({
    minute: MINUTE,
    connections: 6,
  });
});

it("reports incomplete coverage if an expiring warning exceeds the logging limit", async () => {
  store.delete(telemetryMinuteKey("eu", OLDEST));
  await upload(
    "eu",
    OLDEST,
    Array.from({ length: 21 }, (_, index) => ({
      ...count(first, 6),
      owner: index.toString(16).padStart(32, "0"),
    })),
  );

  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.failures).toEqual([{ kind: "warning_capacity" }]);
  expect(volumeWarnings()).toHaveLength(20);
  expect(logger.warn).toHaveBeenCalledWith(
    "High connection volume warnings expired before logging",
    { minute: OLDEST, expired: 1 },
  );
  await uploadQuietMinute(MINUTE - 2);
  await uploadQuietMinute(MINUTE - 1);
  await uploadQuietMinute(MINUTE);
  await ok(runEgressBurstAlerts(at(MINUTE + 3)));
  expect(volumeWarnings()).toHaveLength(20);
});

it("does not mark a failed warning, and retries next run", async () => {
  await upload("eu", MINUTE, [count(first, 5)]);
  jest.mocked(logger.warn).mockImplementationOnce(() => {
    throw new Error("log sink unavailable");
  });
  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.message).toBe(
    "Egress attribution alert: alert state could not be recorded",
  );
  expect([...store.keys()].some((key) => key.startsWith("egress-burst:"))).toBe(
    false,
  );
  await ok(runEgressBurstAlerts(at()));
  // The failed attempt is recorded by the mock too.
  expect(volumeWarnings()).toHaveLength(2);
});

it("fails on an uncertain mark after logging and tolerates one duplicate", async () => {
  await upload("eu", MINUTE, [count(first, 5)]);
  const set = redis.set.getMockImplementation()!;
  redis.set.mockImplementation(async (key: string, ...rest: unknown[]) => {
    if (key.startsWith("egress-burst:")) throw new Error("timeout");
    return set(key, ...rest);
  });
  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.message).toBe(
    "Egress attribution alert: alert state could not be recorded",
  );
  redis.set.mockImplementation(set);
  await ok(runEgressBurstAlerts(at()));
  await ok(runEgressBurstAlerts(at()));
  // Logged again once after the failed mark, then deduplicated.
  expect(volumeWarnings()).toHaveLength(2);
});

it("evaluates a late upload while its minute is still in the window", async () => {
  await uploadQuietMinute(MINUTE - 2);
  await upload("eu", MINUTE - 1);
  await ok(runEgressBurstAlerts(at()));
  expect(volumeWarnings()).toHaveLength(0);
  await upload("eu", MINUTE, [count(first, 5)]);
  await ok(runEgressBurstAlerts(at(MINUTE + 3)));
  expect(volumeWarnings()).toHaveLength(1);
});

it("does not warn below the threshold or aggregate across minutes", async () => {
  // The threshold applies to one owner's connections within one minute.
  await upload("eu", MINUTE, [count(first, 4)]);
  await upload("eu", MINUTE - 1, [count(first, 4)]);
  await ok(runEgressBurstAlerts(at()));
  expect(volumeWarnings()).toHaveLength(0);
});

it("watches only managed-egress regions, never reading US telemetry", async () => {
  // US uses E2B's direct egress: its collector is gone, so a missing US
  // heartbeat is not a failure, and leftover US records are never evaluated.
  await ok(runEgressBurstAlerts(at()));
  await upload("us", MINUTE, [count(first, 9)], { droppedBatches: 1 });
  await upload("us", MINUTE - 5, [count(first, 9)]);
  await ok(runEgressBurstAlerts(at()));
  expect(volumeWarnings()).toHaveLength(0);
  const readKeys = redis.mget.mock.calls.flat() as string[];
  expect(readKeys).toContain(telemetryMinuteKey("eu", MINUTE));
  expect(
    readKeys.filter((key) => key.startsWith("egress-telemetry:v1:us:")),
  ).toEqual([]);
});

it("fails on a missing collector heartbeat rather than reading it as zero", async () => {
  // EU has uploaded nothing in the evaluated minutes; an older minute does not count.
  removeEuFixtureHistory();
  await upload("eu", MINUTE - 6);
  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.message).toBe(
    "Egress attribution alert: eu collector heartbeat missing",
  );
  // The run log names the exact settled window that had no upload.
  const missing = jest
    .mocked(logger.warn)
    .mock.calls.filter(
      ([message]) => message === "Egress collector heartbeat missing",
    );
  expect(missing).toEqual([
    [
      "Egress collector heartbeat missing",
      {
        region: "eu",
        firstMinute: MINUTE - 5,
        lastMinute: MINUTE,
        windowStart: new Date((MINUTE - 5) * 60_000).toISOString(),
        windowEnd: new Date((MINUTE + 1) * 60_000).toISOString(),
        scheduledAt: at().toISOString(),
      },
    ],
  ]);
  // Not deduplicated: every run fails while the condition lasts.
  await failure(runEgressBurstAlerts(at()));
});

it.each([false, true])(
  "checks the last opportunity to warn for a missing minute (late upload: %s)",
  async (lateUpload) => {
    const minute = OLDEST;
    store.delete(telemetryMinuteKey("eu", minute));
    for (let m = minute - 3; m <= minute - 1; m++) await uploadQuietMinute(m);
    await uploadQuietMinute(MINUTE - 1);
    await uploadQuietMinute(MINUTE);

    // Three minutes earlier, OLDEST is still inside the non-expiring half of the window.
    await ok(runEgressBurstAlerts(at(MINUTE - 3)));
    if (lateUpload) {
      await upload("eu", minute, [count(first, 5)]);
      await ok(runEgressBurstAlerts(at()));
      expect(volumeWarnings()).toEqual([
        [
          "High connection volume",
          expect.objectContaining({ region: "eu", minute, connections: 5 }),
        ],
      ]);
    } else {
      const error = await failure(runEgressBurstAlerts(at()));
      expect(error.failures).toEqual([
        { kind: "missing_minute", region: "eu" },
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        "Egress telemetry minute missing",
        {
          region: "eu",
          minute,
        },
      );
    }
  },
);

it("reports missing minutes anywhere in the 3-minute expiring slice", async () => {
  store.delete(telemetryMinuteKey("eu", MINUTE - 4));
  await uploadQuietMinute(MINUTE - 1);
  await uploadQuietMinute(MINUTE);

  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.failures).toEqual([{ kind: "missing_minute", region: "eu" }]);
  expect(logger.warn).toHaveBeenCalledWith("Egress telemetry minute missing", {
    region: "eu",
    minute: MINUTE - 4,
  });
});

it("alerts on an incomplete minute even when the missing event count is unknown", async () => {
  // Startup and a failed journal stream both produce this shape. Neither
  // proves zero traffic, so a continuously broken stream must keep alerting.
  await upload("eu", MINUTE, [], { complete: false });
  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.message).toBe(
    "Egress attribution alert: eu collector reported lost telemetry",
  );
  await failure(runEgressBurstAlerts(at()));
  expect(logger.warn).toHaveBeenCalledWith("Egress telemetry incomplete", {
    region: "eu",
    minute: MINUTE,
    complete: false,
    droppedEvents: 0,
    droppedBatches: 0,
  });
});

it.each([
  ["dropped events", { complete: false, droppedEvents: 2 }],
  ["dropped batches", { droppedBatches: 1 }],
])("fails on reported %s", async (_label, extra) => {
  await upload("eu", MINUTE, [], extra);
  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.message).toBe(
    "Egress attribution alert: eu collector reported lost telemetry",
  );
});

it("fails for lost telemetry but still warns about high volume in that minute", async () => {
  await upload("eu", MINUTE, [count(first, 9)], { droppedBatches: 1 });
  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.failures.map(({ kind }) => kind)).toEqual(["loss"]);
  expect(volumeWarnings()).toHaveLength(1);
});

it("fails when the registry cannot be read, and warns on recovery", async () => {
  await upload("eu", MINUTE, [count(first, 5)]);
  const read = redis.mget.getMockImplementation()!;
  redis.mget.mockImplementation(async (...keys: string[]) => {
    if (keys[0].startsWith("egress-attribution:")) throw new Error("down");
    return read(...keys);
  });
  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.message).toBe(
    "Egress attribution alert: alert state could not be recorded",
  );
  expect(volumeWarnings()).toHaveLength(0);
  redis.mget.mockImplementation(read);
  await ok(runEgressBurstAlerts(at()));
  expect(volumeWarnings()).toHaveLength(1);
});

it("recovers a failed attribution read for L-2 on the next scheduled run (L+3)", async () => {
  await upload("eu", MINUTE - 2, [count(first, 5)]);
  await uploadQuietMinute(MINUTE - 1);
  await uploadQuietMinute(MINUTE);
  const read = redis.mget.getMockImplementation()!;
  redis.mget.mockImplementation(async (...keys: string[]) => {
    if (keys[0].startsWith("egress-attribution:")) throw new Error("down");
    return read(...keys);
  });

  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.message).toBe(
    "Egress attribution alert: alert state could not be recorded",
  );
  expect(volumeWarnings()).toHaveLength(0);

  redis.mget.mockImplementation(read);
  await ok(runEgressBurstAlerts(at(MINUTE + 3)));
  expect(volumeWarnings()).toEqual([
    [
      "High connection volume",
      expect.objectContaining({
        region: "eu",
        minute: MINUTE - 2,
        connections: 5,
      }),
    ],
  ]);
});

it.each([undefined, "", "false"])(
  "is off for %p without reading the threshold or store",
  async (enabled) => {
    if (enabled === undefined)
      delete process.env.E2B_EGRESS_BURST_ALERTS_ENABLED;
    else process.env.E2B_EGRESS_BURST_ALERTS_ENABLED = enabled;
    delete process.env.E2B_EGRESS_BURST_THRESHOLD;
    jest.mocked(createRedisClient).mockClear();
    await expect(runEgressBurstAlerts(at())).resolves.toEqual({
      status: "disabled",
    });
    expect(createRedisClient).not.toHaveBeenCalled();
  },
);

it("watches no region while every proxy is paused", async () => {
  delete process.env.E2B_MANAGED_EGRESS_CLUSTERS;
  // Leftover telemetry from a workspace not yet cleared is not read.
  await upload("eu", MINUTE, [count(first, 9)]);
  await ok(runEgressBurstAlerts(at()));
  expect(volumeWarnings()).toHaveLength(0);
  expect(redis.mget).not.toHaveBeenCalled();
});

it.each<[string, Record<string, string | undefined>]>([
  ["an invalid toggle", { E2B_EGRESS_BURST_ALERTS_ENABLED: "TRUE" }],
  ["no explicit threshold", { E2B_EGRESS_BURST_THRESHOLD: undefined }],
  ["a zero threshold", { E2B_EGRESS_BURST_THRESHOLD: "0" }],
  ["a fractional threshold", { E2B_EGRESS_BURST_THRESHOLD: "2.5" }],
  ["an unknown proxied cluster", { E2B_MANAGED_EGRESS_CLUSTERS: "eu,us" }],
])("fails with a configuration error on %s", async (_label, overrides) => {
  for (const [name, value] of Object.entries(overrides))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  await upload("eu", MINUTE, [count(first, 9)]);
  const error = await failure(runEgressBurstAlerts(at()));
  expect(error.message).toBe(
    "Egress attribution alert: alert configuration is missing or invalid",
  );
  expect(redis.mget).not.toHaveBeenCalled();
});

it("is scheduled every 3 minutes in Production only, without retries", () => {
  expect(egressBurstAlertsTask).toMatchObject({
    id: "egress-burst-alerts",
    cron: { pattern: "*/3 * * * *", environments: ["PRODUCTION"] },
    retry: { maxAttempts: 1 },
  });
});

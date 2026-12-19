// Explicit Redis integration suite, run by CI after redis-server installation.
// The HAC-281 Free allowance Lua runs unchanged in isolated Redis: the
// capped refill sums the same month buckets every other policy writes, and
// the legacy weekly arm shadows into them, so a mocked eval cannot prove it.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";

let mockSocket: string;
const encode = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
const mockCommand = (...args: unknown[]) =>
  JSON.parse(
    execFileSync(
      "redis-cli",
      ["-s", mockSocket, "--json", ...args.map(encode)],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
// Mirrors the Upstash client's automatic JSON deserialization.
const mockDecode = (v: unknown) => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};
jest.mock("../../lib/rate-limit/redis", () => ({
  createRedisClient: () => ({
    get: async (key: string) => mockDecode(mockCommand("GET", key)),
    eval: async (lua: string, keys: string[], args: unknown[]) =>
      mockDecode(mockCommand("EVAL", lua, keys.length, ...keys, ...args)),
  }),
}));

import {
  saveAgentUsageCheckpoint,
  type AgentUsageCheckpoint,
} from "../../lib/analytics/agent-usage-checkpoint";
import {
  checkFreeMonthlyCostLimit,
  claimFreeAllowanceSubjectOwner,
  extendFreeIntroLedger,
  recordFreeMonthlyCost,
  recordFreeMonthlySubagentCost,
} from "../../lib/rate-limit/free-monthly-cost";
import {
  FREE_ALLOWANCE_WEEK_MS,
  getFreeIntroAllowancePolicy,
  getFreeWeeklyAllowanceWindow,
} from "../../lib/rate-limit/free-allowance-period";

let directory: string;
let server: ChildProcess;

beforeAll(async () => {
  directory = mkdtempSync("/tmp/hai-weekly-allowance-");
  mockSocket = join(directory, "redis.sock");
  server = spawn(
    "redis-server",
    [
      "--port",
      "0",
      "--unixsocket",
      mockSocket,
      "--save",
      "",
      "--appendonly",
      "no",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.stdout!.on("data", (data) => {
      if (String(data).toLowerCase().includes("ready to accept connections"))
        resolve();
    });
    server.once("exit", (code) =>
      reject(new Error(`Redis exited before readiness (${code})`)),
    );
  });
});
afterAll(async () => {
  const exited = once(server, "exit");
  server.kill("SIGTERM");
  await exited;
  rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => {
  mockCommand("FLUSHALL");
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const SUBJECT = `free_quota:v2:${"c".repeat(64)}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = 37 * DAY_MS; // 30-day intro plus 7-day grace
const monthKey = (ms: number) => {
  const date = new Date(ms);
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `free_monthly_cost:${SUBJECT}:${date.getUTCFullYear()}-${month}`;
};
const nextMonthStart = (ms: number) => {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
};
const points = (key: string) => Number(mockCommand("GET", key) ?? 0);
// Absolute expiries from Redis itself, which keeps its real clock while the
// application clock is pinned.
const expiresAt = (key: string) => Number(mockCommand("PEXPIRETIME", key));
const redisNowMs = () => {
  const [seconds, micros] = mockCommand("TIME") as [string, string];
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
};
const realNow = new Date();
// The 15th at noon two months ahead: no same-month case crosses a month
// boundary, and every absolute expiry is in Redis's real future.
const MID_MONTH = Date.UTC(
  realNow.getUTCFullYear(),
  realNow.getUTCMonth() + 2,
  15,
  12,
);
const pinNow = (ms: number) => jest.spyOn(Date, "now").mockReturnValue(ms);

describe("capped refill", () => {
  it("keeps prior shared spend and monthly-path writes in one intro ledger", async () => {
    pinNow(MID_MONTH);
    const signup = MID_MONTH - 2 * DAY_MS;
    const refill = getFreeIntroAllowancePolicy(signup, Date.now())!;
    const bucket = monthKey(MID_MONTH);
    const retainedUntil = nextMonthStart(MID_MONTH) + RETENTION_MS;

    // Another account on the subject spent before this signup enrolled.
    await recordFreeMonthlyCost(SUBJECT, 0.05);
    expect(expiresAt(bucket)).toBe(retainedUntil);
    // Already longer than this signup's intro and grace: not shortened.
    await extendFreeIntroLedger(SUBJECT, signup);
    expect(expiresAt(bucket)).toBe(retainedUntil);

    await recordFreeMonthlyCost(SUBJECT, 0.1, refill);
    // A flag outage and an older child worker charge the monthly path.
    await recordFreeMonthlyCost(SUBJECT, 0.02);
    await recordFreeMonthlySubagentCost(SUBJECT, "child_old", 0.03);
    expect(points(bucket)).toBe(2000);
    expect(expiresAt(bucket)).toBe(retainedUntil);

    await expect(
      checkFreeMonthlyCostLimit(SUBJECT, undefined, refill),
    ).resolves.toMatchObject({
      allowancePeriod: "refill",
      monthlyRemainingAtStart: 500,
      monthlyResetTime: new Date(signup + 7 * DAY_MS),
    });
  });

  it("adds one refill at 168 hours without a reset at the month boundary", async () => {
    // Two months ahead so every absolute expiry is in Redis's future.
    const now = new Date();
    const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1);
    const signup = month + 24 * DAY_MS + 15.5 * 60 * 60 * 1000; // the 25th
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });

    jest.setSystemTime(signup + DAY_MS);
    const refill = getFreeIntroAllowancePolicy(signup, Date.now())!;
    await recordFreeMonthlyCost(SUBJECT, 0.2, refill);

    // 168 hours later is always in the next UTC month.
    jest.setSystemTime(signup + 7 * DAY_MS);
    const intro = getFreeIntroAllowancePolicy(signup, Date.now())!;
    expect(intro.period).toBe("intro");
    expect(monthKey(Date.now())).not.toBe(monthKey(signup));
    await expect(
      checkFreeMonthlyCostLimit(SUBJECT, undefined, intro),
    ).resolves.toMatchObject({ monthlyRemainingAtStart: 3000 });

    // A child checkpoint sums both months atomically; retries and an older
    // monthly-path settlement of the same run add nothing.
    await expect(
      recordFreeMonthlySubagentCost(SUBJECT, "child_1", 0.25, undefined, intro),
    ).resolves.toEqual({ usedPoints: 4500, limitPoints: 5000 });
    await expect(
      recordFreeMonthlySubagentCost(SUBJECT, "child_1", 0.25, undefined, intro),
    ).resolves.toEqual({ usedPoints: 4500, limitPoints: 5000 });
    await recordFreeMonthlySubagentCost(SUBJECT, "child_1", 0.25);
    expect(points(monthKey(signup))).toBe(2000);
    expect(points(monthKey(Date.now()))).toBe(2500);

    // Flag off: the unchanged monthly check reads only this month.
    await expect(checkFreeMonthlyCostLimit(SUBJECT)).rejects.toMatchObject({
      metadata: expect.objectContaining({
        capReason: "free_monthly_exhausted",
      }),
    });

    await recordFreeMonthlySubagentCost(
      SUBJECT,
      "child_1",
      0.3,
      undefined,
      intro,
    );
    // Day 30 falls in this month, whose spend already exhausts the monthly
    // allowance, so the next funds arrive at the following month.
    await expect(
      checkFreeMonthlyCostLimit(SUBJECT, undefined, intro),
    ).rejects.toMatchObject({
      metadata: expect.objectContaining({
        allowancePeriod: "intro",
        resetTimestamp: Date.UTC(
          new Date(month).getUTCFullYear(),
          new Date(month).getUTCMonth() + 2,
          1,
        ),
      }),
    });
  });
});

describe("capped refill subject ownership", () => {
  it("keeps the first enrolled owner of a shared subject", async () => {
    const owner = { userId: "user_a", variant: "test" as const, anchorMs: 1 };
    await expect(claimFreeAllowanceSubjectOwner(SUBJECT, null)).resolves.toBe(
      null,
    );
    expect(mockCommand("KEYS", "free_capped_refill_owner:*")).toEqual([]);

    await expect(
      claimFreeAllowanceSubjectOwner(SUBJECT, owner),
    ).resolves.toEqual(owner);
    await expect(
      claimFreeAllowanceSubjectOwner(SUBJECT, {
        userId: "user_b",
        variant: "control",
        anchorMs: 2,
      }),
    ).resolves.toEqual(owner);
    await expect(
      claimFreeAllowanceSubjectOwner(SUBJECT, null),
    ).resolves.toEqual(owner);
  });

  it("never enrolls a subject from the replaced weekly experiment", async () => {
    mockCommand(
      "SET",
      `free_weekly_allowance_owner:v1:${SUBJECT}`,
      "test:1:user_weekly",
    );
    await expect(
      claimFreeAllowanceSubjectOwner(SUBJECT, {
        userId: "user_new_alias",
        variant: "test",
        anchorMs: 2,
      }),
    ).resolves.toBe(null);
    expect(mockCommand("KEYS", "free_capped_refill_owner:*")).toEqual([]);
  });
});

describe("legacy weekly runs", () => {
  beforeEach(() => {
    pinNow(MID_MONTH);
  });
  // A week that started yesterday, so its ledger is live for this run.
  const week = () =>
    getFreeWeeklyAllowanceWindow(
      Date.now() - FREE_ALLOWANCE_WEEK_MS * 3 - DAY_MS,
      Date.now(),
    );
  const ledgers = () =>
    Object.fromEntries(
      ["free_weekly_cost", "free_monthly_cost"].flatMap((prefix) =>
        (mockCommand("KEYS", `${prefix}:*`) as string[]).map((key) => [
          prefix,
          Number(mockCommand("GET", key)),
        ]),
      ),
    );

  it("counts weekly-arm spend in the monthly ledger a flag-off check reads", async () => {
    const allowance = week();
    await recordFreeMonthlyCost(SUBJECT, 0.2, allowance);

    expect(ledgers()).toEqual({
      free_weekly_cost: 2000,
      free_monthly_cost: 2000,
    });
    await expect(
      checkFreeMonthlyCostLimit(SUBJECT, undefined, allowance),
    ).resolves.toMatchObject({ monthlyRemainingAtStart: 500 });
    // Flag off: no allowance, so the monthly check sees the weekly spend.
    await expect(checkFreeMonthlyCostLimit(SUBJECT)).resolves.toMatchObject({
      monthlyRemainingAtStart: 500,
    });
  });

  it("charges a replayed or arm-switched child checkpoint only once", async () => {
    const allowance = week();
    await expect(
      recordFreeMonthlySubagentCost(
        SUBJECT,
        "run_1",
        0.05,
        undefined,
        allowance,
      ),
    ).resolves.toMatchObject({ usedPoints: 500 });
    await recordFreeMonthlySubagentCost(
      SUBJECT,
      "run_1",
      0.05,
      undefined,
      allowance,
    );
    // An older worker settling the same child on the monthly path.
    await recordFreeMonthlySubagentCost(SUBJECT, "run_1", 0.05);
    expect(ledgers()).toEqual({
      free_weekly_cost: 500,
      free_monthly_cost: 500,
    });

    await recordFreeMonthlySubagentCost(
      SUBJECT,
      "run_1",
      0.08,
      undefined,
      allowance,
    );
    expect(ledgers()).toEqual({
      free_weekly_cost: 800,
      free_monthly_cost: 800,
    });
  });
});

describe("month bucket and checkpoint retention", () => {
  it.each(["parent", "child"])(
    "retains a pre-enrollment %s charge through a last-minute signup's intro",
    async (writer) => {
      // Thirty minutes before a month ends, with no owner recorded yet (a late
      // enrollment or a flag outage). An older worker left a short expiry.
      const monthEnd = nextMonthStart(MID_MONTH);
      pinNow(monthEnd - 30 * 60 * 1000);
      const bucket = monthKey(Date.now());
      mockCommand("SET", bucket, "100", "PX", "60000");

      if (writer === "parent") await recordFreeMonthlyCost(SUBJECT, 0.25);
      else await recordFreeMonthlySubagentCost(SUBJECT, "child", 0.25);

      expect(points(bucket)).toBe(2600);
      // Readable until a signup in this month's last instant ends its grace.
      expect(expiresAt(bucket)).toBe(monthEnd + RETENTION_MS);
      expect(mockCommand("KEYS", "free_capped_refill_owner:*")).toEqual([]);
    },
  );

  it("never shortens a later bucket expiry", async () => {
    pinNow(MID_MONTH);
    const signup = MID_MONTH - DAY_MS;
    const intro = { period: "intro" as const, anchorMs: signup };
    const bucket = monthKey(MID_MONTH);
    const later = nextMonthStart(MID_MONTH) + 90 * DAY_MS;
    mockCommand("SET", bucket, "100");
    mockCommand("PEXPIREAT", bucket, String(later));

    await recordFreeMonthlyCost(SUBJECT, 0.01);
    await recordFreeMonthlyCost(SUBJECT, 0.01, intro);
    await recordFreeMonthlySubagentCost(SUBJECT, "child", 0.01);
    await recordFreeMonthlySubagentCost(
      SUBJECT,
      "child",
      0.02,
      undefined,
      intro,
    );
    await extendFreeIntroLedger(SUBJECT, signup);

    expect(points(bucket)).toBe(500);
    expect(expiresAt(bucket)).toBe(later);
  });

  it("does not shorten a prior expiry when the application clock lags Redis", async () => {
    const now = redisNowMs() - 60_000;
    pinNow(now);
    const bucket = monthKey(now);
    const later = now + RETENTION_MS + 1000;
    mockCommand("SET", bucket, "100", "PXAT", later);
    await extendFreeIntroLedger(SUBJECT, now);
    expect(expiresAt(bucket)).toBe(later);
  });

  it("keeps a child checkpoint long enough that a day-33 replay cannot recharge", async () => {
    const signup = MID_MONTH;
    const intro = { period: "refill" as const, anchorMs: signup };
    pinNow(signup + DAY_MS);
    await recordFreeMonthlySubagentCost(
      SUBJECT,
      "child",
      0.1,
      undefined,
      intro,
    );
    const checkpoint = `free_monthly_subagent_cost:${SUBJECT}:child`;
    // Redis's own clock: the checkpoint outlives the whole intro and grace
    // from its last delta, not just a calendar month.
    expect(expiresAt(checkpoint) - redisNowMs()).toBeGreaterThanOrEqual(
      RETENTION_MS - 5_000,
    );

    // The frozen run replays the same cumulative total on day 33.
    pinNow(signup + 33 * DAY_MS);
    await expect(
      recordFreeMonthlySubagentCost(SUBJECT, "child", 0.1, undefined, intro),
    ).resolves.toEqual({ usedPoints: 1000, limitPoints: 2500 });
    expect(points(monthKey(signup + DAY_MS))).toBe(1000);
    expect(points(monthKey(signup + 33 * DAY_MS))).toBe(0);
  });
});

it("keeps only the latest Agent receipt and seals it on cancellation", async () => {
  const snapshot: AgentUsageCheckpoint = {
    settlementId: "settlement-1",
    sequence: 3,
    phase: "step",
    // Not exactly representable in a short decimal; must survive storage.
    costDollars: 0.1 + 0.2,
    modelCostDollars: 0.25,
    nonModelCostDollars: 0.05000000000000002,
    inputTokens: 1200,
    outputTokens: 340,
    includedPoints: 2500.5,
    extraPoints: 0,
    midRunCount: 2,
    admissionOperationId: "admission-1",
  };

  const key = "agent_usage_checkpoint:v1:run-1";
  const read = () => mockDecode(mockCommand("HGET", key, "payload"));
  const write = (change: Partial<AgentUsageCheckpoint>) =>
    saveAgentUsageCheckpoint("run-1", { ...snapshot, ...change });
  const start = redisNowMs();
  const wider = { ...snapshot, prompt: "private" };
  await saveAgentUsageCheckpoint("run-1", wider);
  expect(read()).toStrictEqual(snapshot);
  const expiry = expiresAt(key);
  expect(expiry).toBeGreaterThanOrEqual(start + 7 * DAY_MS);
  expect(expiry).toBeLessThanOrEqual(redisNowMs() + 7 * DAY_MS);

  await write({ sequence: 2 });
  await write({ costDollars: 2 });
  await write({ sequence: 4, settlementId: "other" });
  await expect(write({ sequence: 4, costDollars: NaN })).rejects.toThrow();
  expect(read()).toStrictEqual(snapshot);
  expect(expiresAt(key)).toBe(expiry);

  const final = {
    ...snapshot,
    sequence: 4,
    phase: "canceled" as const,
    modelCostDollars: 0.05,
    costDollars: 0.1,
  };
  await write(final);
  await write({ sequence: 5 });
  await write({ sequence: 6, phase: "settled" });
  expect(read()).toStrictEqual(final);
});

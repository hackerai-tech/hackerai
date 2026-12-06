// Explicit Redis integration suite, run by CI after redis-server installation.
// The HAC-281 weekly allowance Lua runs unchanged in isolated Redis: the
// monthly shadow is what flag-off recovery reads, so a mocked eval cannot
// prove it.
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
  checkFreeMonthlyCostLimit,
  claimFreeAllowanceSubjectOwner,
  recordFreeMonthlyCost,
  recordFreeMonthlySubagentCost,
} from "../../lib/rate-limit/free-monthly-cost";
import {
  FREE_ALLOWANCE_WEEK_MS,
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

const SUBJECT = `free_quota:v2:${"c".repeat(64)}`;
// A week that started yesterday, so its ledger is live for this run.
const week = () =>
  getFreeWeeklyAllowanceWindow(
    Date.now() - FREE_ALLOWANCE_WEEK_MS * 3 - 24 * 60 * 60 * 1000,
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
    recordFreeMonthlySubagentCost(SUBJECT, "run_1", 0.05, undefined, allowance),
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

it("keeps the first enrolled owner of a shared subject", async () => {
  const owner = { userId: "user_a", variant: "test" as const, anchorMs: 1 };
  await expect(claimFreeAllowanceSubjectOwner(SUBJECT, null)).resolves.toBe(
    null,
  );
  expect(mockCommand("KEYS", "free_weekly_allowance_owner:*")).toEqual([]);

  await expect(claimFreeAllowanceSubjectOwner(SUBJECT, owner)).resolves.toEqual(
    owner,
  );
  await expect(
    claimFreeAllowanceSubjectOwner(SUBJECT, {
      userId: "user_b",
      variant: "control",
      anchorMs: 2,
    }),
  ).resolves.toEqual(owner);
  await expect(claimFreeAllowanceSubjectOwner(SUBJECT, null)).resolves.toEqual(
    owner,
  );
});

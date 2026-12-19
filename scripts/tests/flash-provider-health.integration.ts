/** @jest-environment node */
// Exercise the production Lua with Redis's clock and expiry semantics.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { promisify } from "node:util";
import {
  morphBypassActive,
  recordFlashTimeoutRecovery,
  recordFlashStartWait,
  recordSlowMorph,
} from "../../lib/ai/flash-provider-health";

const run = promisify(execFile);
const directory = mkdtempSync("/tmp/hai-flash-");
const socket = directory + "/redis.sock";
let server: ChildProcess;
async function mockCommand(...args: (string | number)[]) {
  const { stdout } = await run("redis-cli", [
    "-s",
    socket,
    "--json",
    ...args.map(String),
  ]);
  return JSON.parse(stdout);
}
jest.mock("../../lib/rate-limit/redis", () => ({
  createRedisClient: () => ({
    get: async (key: string) => {
      const value = await mockCommand("GET", key);
      return value === null ? null : Number(value);
    },
    eval: (lua: string, keys: string[], args: string[]) =>
      mockCommand("EVAL", lua, keys.length, ...keys, ...args),
  }),
}));

beforeAll(async () => {
  server = spawn("redis-server", [
    "--port",
    "0",
    "--unixsocket",
    socket,
    "--save",
    "",
    "--appendonly",
    "no",
  ]);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("exit", () => reject(new Error("Redis exited during startup")));
    server.stdout!.on("data", (chunk) => {
      if (/ready to accept connections/i.test(String(chunk))) resolve();
    });
  });
});
afterAll(async () => {
  if (server?.pid && server.exitCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  rmSync(directory, { recursive: true, force: true });
});

it("recovers a 119.632s cluster after a late receipt and subtracts the lag from the bypass", async () => {
  const last = Date.now() - 53_808;
  const record = (user: string, at: number) =>
    recordSlowMorph("late", user, at);
  expect(await record("a", last - 119_632)).toBe(false);
  expect(await record("b", last - 119_494)).toBe(false);
  expect(await record("c", last)).toBe(true);
  expect(await morphBypassActive("late")).toBe(true);
  const key = "flash_morph:v1:{late}:until";
  expect(await mockCommand("PEXPIRETIME", key)).toBe(last + 300_000);
  expect(await record("d", Date.now())).toBe(false);
  expect(await mockCommand("GET", key)).toBe(String(last + 300_000));
  expect(await morphBypassActive("other")).toBe(false);
});

it("rejects stale clusters, over-wide windows, duplicate users and future timestamps", async () => {
  const now = Date.now();
  for (const [env, offsets] of [
    ["stale", [90_000, 80_000, 61_000]],
    ["wide", [130_000, 50_000, 10_000]],
    ["skew-wide", [118_000, 1_000, -4_000]],
    ["future", [20_000, 10_000, -30_000]],
  ] as const) {
    for (const [n, age] of offsets.entries()) {
      expect(await recordSlowMorph(env, String(n), now - age)).toBe(false);
    }
  }
  for (const user of ["a", "a", "b", "a"]) {
    expect(await recordSlowMorph("duplicates", user, Date.now())).toBe(false);
  }
});

it("tolerates small clock skew without extending the bypass past five minutes", async () => {
  const now = Date.now();
  expect(await recordSlowMorph("skew", "a", now - 115_000)).toBe(false);
  expect(await recordSlowMorph("skew", "b", now - 1_000)).toBe(false);
  expect(await recordSlowMorph("skew", "c", now + 4_000)).toBe(true);
  const expiry = await mockCommand(
    "PEXPIRETIME",
    "flash_morph:v1:{skew}:until",
  );
  expect(expiry).toBeGreaterThanOrEqual(now + 300_000);
  expect(expiry).toBeLessThanOrEqual(Date.now() + 300_000);
});

it("finds an out-of-order cluster even with a newer unrelated observation", async () => {
  const last = Date.now() - 40_000;
  const record = (user: string, at: number) =>
    recordSlowMorph("mixed", user, at);
  expect(await record("a", last - 115_000)).toBe(false);
  expect(await record("b", last)).toBe(false);
  expect(await record("b", Date.now())).toBe(false);
  expect(await record("c", last - 105_000)).toBe(true);
  expect(await mockCommand("GET", "flash_morph:v1:{mixed}:until")).toBe(
    String(last + 300_000),
  );
});

it("elects a single shadow opening without consuming or enabling a live bypass", async () => {
  const now = Date.now();
  await recordSlowMorph("same", "a", now);
  await recordSlowMorph("same", "b", now);
  expect(await recordFlashStartWait("same", "c", now)).toBe(false);
  expect(await recordFlashStartWait("same", "d", now)).toBe(false);
  expect(await recordFlashStartWait("same", "e", now)).toBe(true);
  expect(await morphBypassActive("same")).toBe(false);
  const votes = await Promise.all(
    Array.from({ length: 8 }, (_, n) =>
      recordFlashTimeoutRecovery("same", String(n), now),
    ),
  );
  expect(votes.filter(Boolean)).toHaveLength(1);
  expect(await morphBypassActive("same")).toBe(false);
  expect(await recordSlowMorph("same", "c", now)).toBe(true);
});

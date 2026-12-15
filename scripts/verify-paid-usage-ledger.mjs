#!/usr/bin/env node
// Runs the actual production Lua transactions against an isolated local Redis.
// No application credentials, cloud deployment, or customer data are used.
import assert from "node:assert/strict";
import { execFileSync, execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const bucketSource = readFileSync(
  join(root, "lib/rate-limit/token-bucket.ts"),
  "utf8",
);
const limitSource = readFileSync(
  join(root, "lib/rate-limit/paid-bucket.ts"),
  "utf8",
);
const script = (source, name) => {
  const match = source.match(
    new RegExp(`const ${name} = \u0060([\\s\\S]*?)\u0060;`),
  );
  assert.ok(match, `Missing production script ${name}`);
  return match[1];
};
const limitLua = script(limitSource, "PAID_BUCKET_LIMIT_SCRIPT");
const paidLua = script(bucketSource, "APPLY_PAID_BUCKET_RESET_SCRIPT");
const refundLua = script(bucketSource, "REFUND_BUCKET_TOKENS_SCRIPT");
const holdLua = script(bucketSource, "FREEZE_DELINQUENT_BUCKET_SCRIPT");
const initLua = script(bucketSource, "SET_MONTHLY_BUCKET_STATE_SCRIPT");
const stashTierChangeLua = script(
  bucketSource,
  "STASH_TIER_CHANGE_BUCKET_SCRIPT",
);
const seatDebtLua = script(bucketSource, "APPLY_TEAM_SEAT_DEBT_SCRIPT");
const directory = mkdtempSync(join(tmpdir(), "paid-ledger-"));
const socket = join(directory, "redis.sock");
const redisCli = process.env.REDIS_CLI_BIN ?? "redis-cli";
const server = spawn(
  process.env.REDIS_SERVER_BIN ?? "redis-server",
  [
    "--port",
    "0",
    "--unixsocket",
    socket,
    "--unixsocketperm",
    "700",
    "--save",
    "",
    "--appendonly",
    "no",
  ],
  { stdio: "ignore" },
);
let startupError;
server.on("error", (error) => {
  startupError = error;
});
const command = (...args) =>
  JSON.parse(
    execFileSync(redisCli, ["-s", socket, "--json", ...args.map(String)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
const evalLua = (lua, key, args) => command("EVAL", lua, 1, key, ...args);
const day = 86400000;
const start = Date.UTC(2026, 8, 1);
const paid = (key, at, end, invoice = "in_current", allocation = 250000) =>
  evalLua(paidLua, key, [
    allocation,
    allocation,
    250000,
    at,
    end > 0 ? end - 30 * day : at,
    35 * 86400,
    at,
    "sub_current",
    invoice,
    end,
  ]);
const limit = (key, at, debit = 0) =>
  evalLua(limitLua, key, [250000, 30 * day, at, debit]);
let cases = 0;
const check = async (name, test) => {
  await test();
  cases++;
  console.log(`PASS ${name}`);
};

try {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (startupError) throw startupError;
    try {
      if (command("PING") === "PONG") break;
    } catch {}
    if (attempt === 99) throw new Error("Local Redis did not start");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await check(
    "late payment restores full allowance once without moving its deadline",
    () => {
      const key = "late";
      command(
        "HSET",
        key,
        "tokens",
        5000,
        "cycleAllocation",
        250000,
        "refilledAt",
        start,
      );
      evalLua(holdLua, key, [
        250000,
        start + day,
        start + day,
        35 * 86400,
        "sub_current",
        "in_current",
      ]);
      assert.equal(limit(key, start + 2 * day, 3000)[1], 2000);
      assert.deepEqual(paid(key, start + 4 * day, start + 31 * day), [
        1,
        1,
        start + day,
      ]);
      assert.deepEqual(limit(key, start + 4 * day, 25000), [
        1,
        225000,
        start + 31 * day,
        250000,
      ]);
      assert.equal(paid(key, start + 4 * day, start + 31 * day)[0], 2);
      assert.equal(limit(key, start + 5 * day)[1], 225000);
      assert.equal(command("TTL", key), -1);
    },
  );
  await check(
    "paying an expired period does not create a fresh 30-day allowance",
    () => {
      const key = "expired-payment";
      paid(key, start + 40 * day, start + 31 * day);
      assert.deepEqual(limit(key, start + 40 * day, 1), [
        0,
        0,
        start + 31 * day,
        250000,
      ]);
      assert.equal(limit(key, start + 100 * day)[1], 0);
      assert.equal(paid(key, start + 40 * day, start + 31 * day)[0], 2);
      assert.equal(limit(key, start + 100 * day)[1], 0);
    },
  );
  for (const days of [28, 29, 30, 31]) {
    await check(
      `${days}-day paid month expires without minting an unpaid allowance`,
      () => {
        const key = `month-${days}`;
        paid(key, start, start + days * day);
        assert.equal(limit(key, start + day, 150000)[1], 100000);
        assert.equal(limit(key, start + days * day - 1)[1], 100000);
        assert.deepEqual(limit(key, start + days * day, 1), [
          0,
          0,
          start + days * day,
          250000,
        ]);
        assert.equal(limit(key, start + 100 * day)[1], 0);
        assert.equal(command("TTL", key), -1);
      },
    );
  }
  await check(
    "delinquency holds preserve subsequent spending after 45 days and retries",
    () => {
      const key = "hold";
      command(
        "HSET",
        key,
        "tokens",
        10000,
        "cycleAllocation",
        250000,
        "refilledAt",
        start,
      );
      evalLua(holdLua, key, [
        250000,
        start,
        start,
        35 * 86400,
        "sub_current",
        "in_failed",
      ]);
      limit(key, start + day, 7000);
      assert.equal(limit(key, start + 45 * day)[1], 3000);
      assert.equal(
        evalLua(holdLua, key, [
          250000,
          start + 46 * day,
          start + 46 * day,
          35 * 86400,
          "sub_current",
          "in_failed",
        ])[0],
        2,
      );
      assert.equal(limit(key, start + 90 * day)[1], 3000);
      assert.equal(command("TTL", key), -1);
    },
  );
  for (const monthly of [true, false]) {
    await check(
      `refunds cannot cross a ${monthly ? "paid renewal" : "timer refill"}`,
      () => {
        const key = monthly ? "paid-refund" : "annual-refund";
        const debit = (at, candidate) =>
          evalLua(limitLua, key, [250000, 30 * day, at, 1, 0, candidate])[5];
        const refund = (cycle, id) =>
          evalLua(refundLua, key, ["usage-refund:" + id, 1, 250000, cycle]);
        paid(key, start, monthly ? start + 30 * day : 0);
        const first = debit(start, "old");
        refund(first, "retry");
        assert.equal(limit(key, start)[1], 250000);
        const delayed = debit(start, "old-again");
        const next = start + 30 * day;
        if (monthly) paid(key, next, next + 31 * day, "in_next");
        const current = debit(next, "current");
        refund(delayed, "delayed");
        refund(first, "retry");
        assert.equal(limit(key, next)[1], 249999);
        refund(current, "current");
        assert.equal(limit(key, next)[1], 250000);
        debit(next, "another");
        refund(current, "current");
        assert.equal(limit(key, next)[1], 249999);
      },
    );
  }
  await check(
    "refunds respect both a prorated allocation and the default plan ceiling",
    () => {
      const key = "refund-ceiling";
      for (const allocation of [100, 250000]) {
        command("DEL", key);
        if (allocation === 100)
          paid(key, start, start + 30 * day, "pro-rated", allocation);
        const cycle = evalLua(limitLua, key, [
          250000,
          30 * day,
          start,
          1,
          0,
          "cycle",
        ])[5];
        evalLua(refundLua, key, ["usage-refund:cap", 500000, 250000, cycle]);
        assert.equal(Number(command("HGET", key, "tokens")), allocation);
      }
    },
  );
  await check("rejected debit leaves included credits intact", () => {
    paid("reject", start, start + 31 * day, "in_reject", 50);
    assert.deepEqual(limit("reject", start, 70), [0, 50, start + 31 * day, 50]);
    assert.equal(limit("reject", start, 30)[1], 20);
  });
  await check(
    "settlement consumes the partial balance after a concurrent debit",
    () => {
      paid("partial", start, start + 31 * day, "in_partial", 100);
      assert.equal(limit("partial", start)[1], 100);
      limit("partial", start, 60);
      assert.deepEqual(
        evalLua(limitLua, "partial", [250000, 30 * day, start, 100, 1]),
        [0, 0, start + 31 * day, 100, 40],
      );
    },
  );
  await check(
    "seat debt transfers once before a new allowance is spendable",
    () => {
      command("SET", "seat:debt", 400000);
      const apply = () =>
        command(
          "EVAL",
          seatDebtLua,
          3,
          "seat:bucket",
          "seat:debt",
          "seat:flag",
          400000,
          start,
          30 * 86400,
        );
      assert.equal(apply(), 400000);
      assert.equal(apply(), 0);
      assert.equal(command("GET", "seat:debt"), "0");
      assert.equal(command("HGET", "seat:bucket", "tokens"), "0");
    },
  );
  await check("seat debt only claims credits actually consumed", () => {
    command("SET", "partial-seat:debt", 400000);
    command(
      "HSET",
      "partial-seat:bucket",
      "tokens",
      10000,
      "cycleAllocation",
      400000,
    );
    assert.equal(
      command(
        "EVAL",
        seatDebtLua,
        3,
        "partial-seat:bucket",
        "partial-seat:debt",
        "partial-seat:flag",
        400000,
        start,
        30 * 86400,
      ),
      10000,
    );
    assert.equal(command("GET", "partial-seat:debt"), "390000");
    assert.equal(command("HGET", "partial-seat:bucket", "tokens"), "0");
  });
  await check("parallel debits spend the allowance exactly once", async () => {
    paid("concurrent", start, start + 31 * day, "in_parallel", 100);
    const run = promisify(execFile);
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        run(redisCli, [
          "-s",
          socket,
          "--json",
          "EVAL",
          limitLua,
          "1",
          "concurrent",
          "250000",
          String(30 * day),
          String(start),
          "10",
        ]).then(({ stdout }) => JSON.parse(stdout)),
      ),
    );
    assert.equal(results.filter(([success]) => success === 1).length, 10);
    assert.equal(command("HGET", "concurrent", "tokens"), "0");
  });
  await check("older payment cannot clear a newer failed renewal", () => {
    paid("stale", start, start + 31 * day);
    evalLua(holdLua, "stale", [
      250000,
      start + 31 * day,
      start + 31 * day,
      35 * 86400,
      "sub_current",
      "in_new",
    ]);
    assert.equal(paid("stale", start + day, start + 31 * day)[0], 0);
    assert.equal(command("HGET", "stale", "billingInvoiceId"), "in_new");
  });
  await check(
    "annual buckets retain the existing monthly allowance schedule",
    () => {
      paid("annual", start, 0);
      limit("annual", start, 150000);
      assert.equal(limit("annual", start + 30 * day)[1], 250000);
    },
  );
  await check("annual refill clears prior tier debt before an upgrade", () => {
    const key = "annual-refill-upgrade";
    command(
      "HSET",
      key,
      "tokens",
      0,
      "cycleAllocation",
      600000,
      "tierChangeConsumedOffset",
      900000,
      "refilledAt",
      start,
    );
    assert.equal(
      evalLua(limitLua, key, [600000, 30 * day, start + 30 * day, 100000])[1],
      500000,
    );
    assert.equal(command("HGET", key, "tierChangeConsumedOffset"), "0");
    const state = JSON.parse(
      command(
        "EVAL",
        stashTierChangeLua,
        3,
        key,
        `${key}:stash`,
        `${key}:completed`,
        600000,
        start + 30 * day,
        "pro-plus",
        3600,
        "sub-current",
        "ultra",
        "transition-1",
      ),
    );
    assert.equal(state.consumedCredits, 100000);
  });
  await check(
    "prorated monthly initialization retains its payment deadline",
    () => {
      evalLua(initLua, "proration", [
        120000,
        200000,
        250000,
        start,
        start + day - 30 * day,
        35 * 86400,
        start + day,
      ]);
      assert.deepEqual(limit("proration", start, 10000), [
        1,
        110000,
        start + day,
        200000,
      ]);
      assert.equal(limit("proration", start + day)[1], 0);
    },
  );
  console.log(`${cases} real Redis ledger scenarios passed`);
} finally {
  try {
    command("SHUTDOWN", "NOSAVE");
  } catch {}
  if (server.exitCode === null) server.kill("SIGTERM");
  rmSync(directory, { recursive: true, force: true });
}

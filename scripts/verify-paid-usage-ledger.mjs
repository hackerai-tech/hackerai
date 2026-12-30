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
const restoreAnnualLua = script(
  bucketSource,
  "RESTORE_ANNUAL_ALLOWANCE_SCHEDULE_SCRIPT",
);
const applyTierChangeLua = script(
  bucketSource,
  "APPLY_TIER_CHANGE_BUCKET_SCRIPT",
);
const seatDebtLua = script(bucketSource, "APPLY_TEAM_SEAT_DEBT_SCRIPT");
const clearOrgDebtLua = script(bucketSource, "CLEAR_ORG_REMOVED_USAGE_SCRIPT");
const addOrgUsageLua = script(bucketSource, "ADD_ORG_REMOVED_USAGE_SCRIPT");
const claimSeatsLua = script(bucketSource, "CLAIM_REMOVED_SEATS_SCRIPT");
const releaseSeatsLua = script(bucketSource, "RELEASE_REMOVED_SEATS_SCRIPT");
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
  const debitCycle = (key, at, points) =>
    evalLua(limitLua, key, [
      290000,
      30 * day,
      at,
      points,
      0,
      `${key}-cycle`,
    ])[5];
  const limitHeld = (key, at) =>
    evalLua(limitLua, key, [250000, 30 * day, at, 0, 0, "", 290000])[1];
  const refundCycle = (key, cycle, id, points) =>
    evalLua(refundLua, key, [`usage-refund:${id}`, points, 290000, cycle]);
  const holdBucket = (key, at, invoice) =>
    evalLua(holdLua, key, [
      290000,
      at,
      at,
      35 * 86400,
      "sub_current",
      invoice,
      250000,
    ]);
  const paidPro = (key, at, end) =>
    evalLua(paidLua, key, [
      290000,
      290000,
      290000,
      at,
      at,
      35 * 86400,
      at,
      "sub_current",
      "in_paid",
      end,
    ]);
  await check(
    "a payment hold returns refunded points from the paid cycle exactly once",
    () => {
      const key = "hold-refund";
      const end = start + 30 * day;
      paidPro(key, start, end);
      const cycle = debitCycle(key, start, 1000);
      assert.deepEqual(holdBucket(key, end, "in_failed"), [1, 289000, 290000]);
      assert.deepEqual(
        refundCycle(key, cycle, "failed-run", 1000),
        [1, 290000, 1000],
      );
      // A lost response retries the same refund and reports the same amount.
      assert.deepEqual(
        refundCycle(key, cycle, "failed-run", 1000),
        [0, 290000, 1000],
      );
      assert.equal(limitHeld(key, end + day), 290000);
      // A later failed invoice keeps the original paid allocation as the cap.
      debitCycle(key, end + day, 5000);
      holdBucket(key, end + 2 * day, "in_failed_again");
      assert.deepEqual(
        refundCycle(key, cycle, "held-run", 5000),
        [1, 290000, 5000],
      );
      assert.deepEqual(refundCycle(key, cycle, "excess", 1000), [1, 290000, 0]);
    },
  );
  await check(
    "a payment hold cannot revive points from an expired month",
    () => {
      const key = "expired-hold-refund";
      const end = start + 30 * day;
      paidPro(key, start, end);
      const cycle = debitCycle(key, start, 1000);
      assert.equal(limit(key, end)[1], 0);
      holdBucket(key, end + 1, "in_failed");
      assert.equal(refundCycle(key, cycle, "expired-run", 1000)[0], 2);
      assert.equal(limit(key, end + day)[1], 0);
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
          4,
          "seat:bucket",
          "seat:debt",
          "seat:flag",
          "seat:removed-seats",
          400000,
          start,
          30 * 86400,
          30 * day,
        );
      assert.equal(apply(), 400000);
      assert.equal(apply(), 0);
      assert.equal(command("GET", "seat:debt"), "0");
      assert.equal(command("HGET", "seat:bucket", "tokens"), "0");
    },
  );
  await check(
    "zero-debit read does not materialize a missing bucket before seat accounting",
    () => {
      const bucket = "unopened-seat:bucket";
      const debt = "unopened-seat:debt";
      const flag = "unopened-seat:flag";
      command("SET", debt, 400000);
      assert.deepEqual(
        evalLua(limitLua, bucket, [400000, 30 * day, start, 0]),
        [1, 400000, start + 30 * day, 400000],
      );
      assert.equal(command("EXISTS", bucket), 0);
      assert.equal(
        command(
          "EVAL",
          seatDebtLua,
          4,
          bucket,
          debt,
          flag,
          "unopened-seat:removed-seats",
          400000,
          start,
          30 * 86400,
          30 * day,
        ),
        400000,
      );
      assert.equal(command("GET", debt), "0");
      assert.equal(command("HGET", bucket, "tokens"), "0");
      assert.deepEqual(
        evalLua(limitLua, bucket, [400000, 30 * day, start, 100]),
        [0, 0, start + 30 * day, 400000],
      );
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
        4,
        "partial-seat:bucket",
        "partial-seat:debt",
        "partial-seat:flag",
        "partial-seat:removed-seats",
        400000,
        start,
        30 * 86400,
        30 * day,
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
  await check(
    "$29 Pro allocation is honored while unallocated and $25 Pro buckets fail closed at $25",
    () => {
      const limitPro = (key, at, debit = 0) =>
        evalLua(limitLua, key, [250000, 30 * day, at, debit, 0, "", 290000]);

      // Legacy/missing Pro bucket without cycleAllocation fails closed at $25 (250k), never $29.
      assert.deepEqual(limitPro("pro-unallocated", start, 10000), [
        1,
        240000,
        start + 30 * day,
        250000,
      ]);

      // Verified $29/mo Pro paid reset receives full 290k and stays 290k across debits & holds.
      evalLua(paidLua, "pro-29", [
        290000,
        290000,
        290000,
        start,
        start,
        35 * 86400,
        start,
        "sub_pro29",
        "in_pro29",
        start + 30 * day,
      ]);
      assert.deepEqual(limitPro("pro-29", start + day, 15000), [
        1,
        275000,
        start + 30 * day,
        290000,
      ]);

      // Delinquency hold preserves remaining $29 balance (> $25) without truncating to $25.
      assert.deepEqual(
        evalLua(holdLua, "pro-29", [
          290000,
          start + 2 * day,
          start + 2 * day,
          35 * 86400,
          "sub_pro29",
          "in_pro29_fail",
          250000,
        ]),
        [1, 275000, 290000],
      );

      // Switching a $29/mo Pro bucket to annual keeps $29 for the paid month, then steps down to $25 on refill.
      evalLua(paidLua, "pro-29-to-annual", [
        290000,
        290000,
        290000,
        start,
        start,
        35 * 86400,
        start,
        "sub_pro29_ann",
        "in_pro29_m1",
        start + 30 * day,
      ]);
      assert.equal(
        evalLua(restoreAnnualLua, "pro-29-to-annual", [
          "sub_pro29_ann",
          "in_pro29_ann",
          start + 5 * day,
          start + 30 * day,
          30 * day,
          250000,
          290000,
          250000,
        ]),
        "applied",
      );
      assert.equal(
        limitPro("pro-29-to-annual", start + 10 * day, 20000)[3],
        290000,
      );
      assert.deepEqual(limitPro("pro-29-to-annual", start + 30 * day, 0), [
        1,
        250000,
        start + 60 * day,
        250000,
      ]);

      // Pre-deploy migrated Pro bucket with cycleTierMax=250k still matches annual restore.
      evalLua(initLua, "pro-legacy-migrated", [
        180000,
        250000,
        250000,
        start,
        start,
        35 * 86400,
        start + 20 * day,
      ]);
      command("HSET", "pro-legacy-migrated", "tierChangeConsumedOffset", 0);
      command("SET", "pro-legacy-migrated:completed", "1");
      assert.equal(
        command(
          "EVAL",
          restoreAnnualLua,
          2,
          "pro-legacy-migrated",
          "pro-legacy-migrated:completed",
          "sub_legacy",
          "in_ann",
          start + 5 * day,
          start + 30 * day,
          30 * day,
          250000,
          290000,
          250000,
        ),
        "applied",
      );

      // Provisional unallocated Pro bucket computes consumed against 250k default, not 290k ceiling.
      limitPro("pro-provisional", start, 10000);
      command("SET", "pro-provisional:stash", "claim-1");
      command("SET", "pro-provisional:claim", "claim-1");
      assert.deepEqual(
        command(
          "EVAL",
          applyTierChangeLua,
          4,
          "pro-provisional",
          "pro-provisional:stash",
          "pro-provisional:claim",
          "pro-provisional:completed",
          "claim-1",
          200000,
          290000,
          290000,
          start,
          start,
          30 * 86400,
          35 * 86400,
          start + 30 * day,
          90000,
          250000,
        ),
        [1, 190000],
      );

      // Legacy $29 Pro bucket WITHOUT cycleAllocation stashes against $25 default (10k consumed, not 50k).
      command(
        "HSET",
        "pro-legacy-29-stash",
        "tokens",
        240000,
        "refilledAt",
        start,
      );
      const legacyStash = JSON.parse(
        command(
          "EVAL",
          stashTierChangeLua,
          3,
          "pro-legacy-29-stash",
          "pro-legacy-29-stash:stash",
          "pro-legacy-29-stash:completed",
          290000,
          start + 30 * day,
          "pro",
          3600,
          "sub_pro29_up",
          "pro-plus",
          "tr_legacy_29",
          250000,
        ),
      );
      assert.equal(legacyStash.cycleAllocation, 250000);
      assert.equal(legacyStash.remaining, 240000);
      assert.equal(legacyStash.consumedCredits, 10000);

      // Explicit $29 Pro bucket WITH cycleAllocation=290k and 280k remaining stashes 10k consumed.
      command(
        "HSET",
        "pro-explicit-29-stash",
        "tokens",
        280000,
        "cycleAllocation",
        290000,
        "refilledAt",
        start,
      );
      const explicitStash = JSON.parse(
        command(
          "EVAL",
          stashTierChangeLua,
          3,
          "pro-explicit-29-stash",
          "pro-explicit-29-stash:stash",
          "pro-explicit-29-stash:completed",
          290000,
          start + 30 * day,
          "pro",
          3600,
          "sub_pro29_up2",
          "pro-plus",
          "tr_explicit_29",
          250000,
        ),
      );
      assert.equal(explicitStash.cycleAllocation, 290000);
      assert.equal(explicitStash.remaining, 280000);
      assert.equal(explicitStash.consumedCredits, 10000);

      // Held $29 cycle after switching to annual (oldCycleMax=250k) still records full 90k consumed on upgrade.
      command(
        "HSET",
        "pro-annual-held-29-stash",
        "tokens",
        200000,
        "cycleAllocation",
        290000,
        "refilledAt",
        start,
      );
      const heldAnnualStash = JSON.parse(
        command(
          "EVAL",
          stashTierChangeLua,
          3,
          "pro-annual-held-29-stash",
          "pro-annual-held-29-stash:stash",
          "pro-annual-held-29-stash:completed",
          250000,
          start + 30 * day,
          "pro",
          3600,
          "sub_pro29_ann_up",
          "pro-plus",
          "tr_annual_held_29",
          250000,
          290000,
        ),
      );
      assert.equal(heldAnnualStash.cycleAllocation, 290000);
      assert.equal(heldAnnualStash.remaining, 200000);
      assert.equal(heldAnnualStash.consumedCredits, 90000);
    },
  );
  await check(
    "org seat debt clear is idempotent across duplicate and stale renewals",
    () => {
      const debtKey = "team:removed_usage:org_credit_test";
      const stateKey = "team:removed_usage_reset:org_credit_test";
      const seatsKey = "team:removed_seats:org_credit_test";
      const clearDebt = (at, sub, inv) =>
        command(
          "EVAL",
          clearOrgDebtLua,
          3,
          debtKey,
          stateKey,
          seatsKey,
          at,
          sub,
          inv,
        );

      // Cycle 1 accumulated seat debt is cleared by renewal invoice in_jan.
      command("SET", debtKey, 250000);
      command("HSET", seatsKey, "user_gone", "{}");
      assert.equal(clearDebt(start + 30 * day, "sub_team", "in_jan"), 1);
      assert.equal(command("EXISTS", debtKey, seatsKey), 0);
      assert.equal(command("TTL", stateKey), -1);

      // A member departs in the new cycle, accumulating fresh debt.
      command("INCRBY", debtKey, 400000);

      // A concurrent or delayed duplicate delivery of in_jan must NOT wipe new debt.
      assert.equal(clearDebt(start + 30 * day, "sub_team", "in_jan"), 2);
      assert.equal(Number(command("GET", debtKey)), 400000);

      // A delayed older invoice (in_dec) must NOT wipe new debt either.
      assert.equal(clearDebt(start, "sub_team", "in_dec"), 0);
      assert.equal(Number(command("GET", debtKey)), 400000);

      // The next cycle renewal (in_feb) clears the new debt cleanly.
      assert.equal(clearDebt(start + 60 * day, "sub_team", "in_feb"), 1);
      assert.equal(command("EXISTS", debtKey), 0);
    },
  );
  const seatUsage = (name) => {
    const keys = [`${name}:debt`, `${name}:seats`];
    const claims = (...list) =>
      JSON.stringify(
        list.map(([userId, usedPoints, settledPoints]) => ({
          userId,
          usedPoints,
          settledPoints,
        })),
      );
    return {
      keys,
      leave: (user, points, refreshesAtMs = 0, recordId = user) =>
        command(
          "EVAL",
          addOrgUsageLua,
          2,
          ...keys,
          user,
          points,
          refreshesAtMs,
          start,
          30 * 86400,
          recordId,
        ),
      claim: (...list) =>
        command("EVAL", claimSeatsLua, 2, ...keys, claims(...list)),
      release: (...list) =>
        command("EVAL", releaseSeatsLua, 2, ...keys, claims(...list), 86400),
      inherit: (user, allowance = 400000) =>
        command(
          "EVAL",
          seatDebtLua,
          4,
          `${name}:${user}`,
          keys[0],
          `${name}:${user}:flag`,
          keys[1],
          allowance,
          start,
          30 * 86400,
          30 * day,
        ),
      debt: () => Number(command("GET", keys[0])),
      open: (user) => {
        const seat = JSON.parse(command("HGET", keys[1], user));
        return [seat.points - seat.cleared, seat.vacant];
      },
    };
  };
  await check("a returning member's usage is recorded once per cycle", () => {
    const usage = seatUsage("return");
    usage.leave("bob", 300000);
    usage.leave("bob", 400000);
    assert.equal(usage.debt(), 400000);
    assert.deepEqual(usage.open("bob"), [400000, true]);

    // A refreshed allowance is new usage.
    usage.leave("eve", 100000, start + 5 * day);
    usage.leave("eve", 50000, start + 35 * day);
    assert.equal(usage.debt(), 550000);
    assert.deepEqual(usage.open("eve"), [50000, true]);
    for (const key of usage.keys) {
      const ttl = command("TTL", key);
      assert.ok(ttl > 0 && ttl <= 30 * 86400, `${key} must expire`);
    }
  });
  await check("a deleted account's earlier usage is not counted again", () => {
    const usage = seatUsage("deleted");
    usage.leave("bob", 300000);
    usage.leave("bob", 400000, 0, "deleted:1");
    assert.equal(usage.debt(), 400000);
    assert.deepEqual(command("HKEYS", usage.keys[1]), ["deleted:1"]);
    assert.deepEqual(usage.open("deleted:1"), [400000, true]);
  });
  await check("a seat reduction settles used seats once", () => {
    const usage = seatUsage("claim");
    usage.leave("bob", 400000);
    usage.leave("eve", 200000);
    assert.equal(usage.claim(["bob", 400000, 360000]), 1);
    assert.equal(usage.debt(), 240000);
    assert.deepEqual(usage.open("bob"), [40000, false]);

    // Neither a repeat nor a stale price may take effect, even in part.
    assert.equal(usage.claim(["bob", 40000, 40000]), 0);
    assert.equal(usage.claim(["eve", 200000, 1], ["nobody", 1, 1]), 0);
    assert.equal(usage.claim(["eve", 199999, 1]), 0);
    assert.equal(usage.debt(), 240000);
    assert.deepEqual(usage.open("eve"), [200000, true]);

    // Back on another seat, Bob owes only what the credit did not cover.
    usage.leave("bob", 400000);
    assert.equal(usage.debt(), 240000);
    assert.deepEqual(usage.open("bob"), [40000, true]);
  });
  await check("a rejected seat reduction restores the claimed usage", () => {
    const usage = seatUsage("release");
    usage.leave("bob", 400000);
    usage.claim(["bob", 400000, 360000]);
    usage.release(["bob", 400000, 360000]);
    usage.release(["bob", 400000, 360000]);
    assert.equal(usage.debt(), 400000);
    assert.deepEqual(usage.open("bob"), [400000, true]);

    // A paid renewal in between already forgave it.
    usage.claim(["bob", 400000, 360000]);
    command("DEL", ...usage.keys);
    usage.release(["bob", 400000, 360000]);
    assert.equal(command("EXISTS", ...usage.keys), 0);
  });
  await check("a new member takes over the most used vacant seats", () => {
    const usage = seatUsage("inherit");
    usage.leave("given_up", 400000);
    usage.claim(["given_up", 400000, 100000]);
    usage.leave("light", 50000);
    usage.leave("heavy", 350000);
    assert.equal(usage.inherit("carol", 380000), 380000);
    assert.equal(usage.debt(), 320000);
    assert.deepEqual(usage.open("heavy"), [0, true]);
    assert.deepEqual(usage.open("light"), [20000, true]);
    assert.deepEqual(usage.open("given_up"), [300000, false]);

    // Pricing done before this inheritance no longer applies.
    assert.equal(usage.claim(["heavy", 350000, 350000]), 0);

    assert.equal(usage.inherit("dave"), 320000);
    assert.equal(usage.debt(), 0);
    assert.deepEqual(usage.open("light"), [0, true]);
    assert.deepEqual(usage.open("given_up"), [0, false]);
  });
  await check("inherited usage keeps the refresh date it already had", () => {
    const usage = seatUsage("refresh");
    usage.leave("bob", 400000, start + 2 * day);
    assert.equal(usage.inherit("carol"), 400000);
    assert.equal(
      Number(command("HGET", "refresh:carol", "refilledAt")),
      start - 28 * day,
    );

    // Usage that has refreshed since is neither inherited nor kept.
    usage.leave("eve", 300000, start);
    usage.leave("frank", 50000, start + day);
    assert.equal(usage.inherit("dave"), 50000);
    assert.equal(usage.debt(), 0);
    assert.equal(command("HEXISTS", usage.keys[1], "eve"), 0);
  });
  console.log(`${cases} real Redis ledger scenarios passed`);
} finally {
  try {
    command("SHUTDOWN", "NOSAVE");
  } catch {}
  if (server.exitCode === null) server.kill("SIGTERM");
  rmSync(directory, { recursive: true, force: true });
}

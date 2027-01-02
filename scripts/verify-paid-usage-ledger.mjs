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
const seatSource = readFileSync(
  join(root, "lib/rate-limit/team-seats.ts"),
  "utf8",
);
const script = (source, name) => {
  const match = source.match(
    new RegExp(`const ${name} = \u0060([\\s\\S]*?)\u0060;`),
  );
  assert.ok(match, `Missing production script ${name}`);
  // Both paid resets share this part.
  return match[1].replace("${PAID_BUCKET_RESET_LUA}", () =>
    script(bucketSource, "PAID_BUCKET_RESET_LUA"),
  );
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
const takeSeatsLua = script(seatSource, "TAKE_TEAM_SEATS_SCRIPT");
const vacateSeatLua = script(seatSource, "VACATE_TEAM_SEAT_SCRIPT");
const addSeatsLua = script(seatSource, "ADD_TEAM_SEATS_SCRIPT");
const removeSeatsLua = script(seatSource, "REMOVE_VACANT_SEATS_SCRIPT");
const renewSeatsLua = script(seatSource, "RENEW_TEAM_SEATS_SCRIPT");
const clearSeatPeriodLua = script(seatSource, "CLEAR_TEAM_PAID_PERIOD_SCRIPT");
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
  const seatPoints = 400000;
  // The production lifetime, so a seat list that expires within a year is caught.
  const seatTtl = seatSource
    .match(/SEAT_STATE_TTL_SECONDS = ([\d* ]+);/)[1]
    .split("*")
    .reduce((product, factor) => product * Number(factor), 1);
  const teamOf = (name) => {
    const seatsKey = `${name}:seats`;
    const cycleKey = `${name}:cycle`;
    const bucket = (user) => `seat-member:${user}`;
    const takeSeats = (users, at, take, paidSeats = 0) =>
      command(
        "EVAL",
        takeSeatsLua,
        2 + users.length,
        seatsKey,
        cycleKey,
        ...users.map(bucket),
        name,
        seatPoints,
        at,
        30 * day,
        take,
        paidSeats,
        seatTtl,
      );
    const open = () => command("HGETALL", seatsKey);
    return {
      bucket,
      next: (user, at) => takeSeats([user], at, 0),
      take: (users, at) => takeSeats([users].flat(), at, 1),
      /** Invite someone to a Team that pays for this many seats. */
      invite: (members, at, paidSeats) => takeSeats(members, at, 1, paidSeats),
      /** Spend from the member's allowance; false when it cannot cover it. */
      use: (user, points, at) =>
        evalLua(limitLua, bucket(user), [
          seatPoints,
          30 * day,
          at,
          points,
          0,
          "",
          seatPoints,
          1,
        ])[0] === 1,
      /** Reserve usage for a run and return the cycle its refund needs. */
      debit: (user, points, at) =>
        evalLua(limitLua, bucket(user), [
          seatPoints,
          30 * day,
          at,
          points,
          0,
          `${user}-cycle`,
        ])[5],
      left: (user, at) =>
        evalLua(limitLua, bucket(user), [seatPoints, 30 * day, at, 0])[1],
      leave: (user, at) =>
        command(
          "EVAL",
          vacateSeatLua,
          2,
          seatsKey,
          bucket(user),
          name,
          seatPoints,
          at,
          30 * day,
          seatTtl,
          `seat:${Math.random()}`,
        ),
      buy: (invoice, seats, allocationPoints, periodEnd, yearly = false) =>
        command(
          "EVAL",
          addSeatsLua,
          3,
          seatsKey,
          cycleKey,
          `${name}:added:${invoice}`,
          seatTtl,
          yearly ? 0 : periodEnd,
          JSON.stringify({
            allocationPoints,
            remainingPoints: allocationPoints,
            refreshesAtMs: yearly ? periodEnd : 0,
            usedUntilMs: start,
          }),
          ...Array.from({ length: seats }, (_, i) => `${invoice}:${i}`),
        ),
      /** Renew for the current members. Returns each one's outcome code. */
      renew: (invoice, at, periodEnd, members = []) =>
        command(
          "EVAL",
          renewSeatsLua,
          2 + members.length,
          seatsKey,
          cycleKey,
          ...members.map(bucket),
          seatPoints,
          seatPoints,
          seatPoints,
          at,
          periodEnd > 0 ? periodEnd - 30 * day : at,
          35 * 86400,
          at,
          "sub_team",
          invoice,
          periodEnd,
        ).map(([outcome]) => outcome),
      /** The subscription ended, or no longer has a paid month. */
      clearPeriod: (subscription) =>
        evalLua(clearSeatPeriodLua, cycleKey, [subscription]),
      remove: (...ids) => command("EVAL", removeSeatsLua, 1, seatsKey, ...ids),
      /** What is left on each listed vacant seat, fullest first. */
      vacant: () =>
        Object.values(open())
          .map((seat) => JSON.parse(seat).remainingPoints)
          .sort((a, b) => b - a),
      vacantIds: () => Object.keys(open()),
    };
  };
  const january = start + 31 * day;
  const february = start + 59 * day;

  await check("a seat bought late starts with what its price paid for", () => {
    const team = teamOf("late-seat");
    team.renew("in_jan", start, january, ["late-admin"]);
    assert.equal(team.buy("in_seat", 2, 40000, january), 1);
    // Another delivery of the paid invoice adds nothing.
    assert.equal(team.buy("in_seat", 2, 40000, january), 0);
    assert.deepEqual(team.vacant(), [40000, 40000]);

    // The usage page shows the same seat before the first request takes it.
    const at = start + 28 * day;
    assert.deepEqual(team.next("late-1", at), [40000, 40000, january]);
    assert.equal(command("EXISTS", team.bucket("late-1")), 0);
    team.take("late-1", at);
    team.take("late-1", at);
    assert.equal(team.next("late-1", at), null);
    assert.deepEqual(team.vacant(), [40000]);
    assert.equal(team.use("late-1", 40000, at), true);
    assert.equal(team.use("late-1", 1, at), false);

    // Nor does a delivery after both seats are taken.
    team.take("late-2", at);
    assert.equal(team.buy("in_seat", 2, 40000, january), 0);
    assert.deepEqual(team.vacant(), []);

    // The renewal pays for a full month.
    assert.equal(team.left("late-1", january), 0);
    team.renew("in_feb", january, february, ["late-1"]);
    assert.equal(team.left("late-1", january + day), seatPoints);
  });
  await check("an upgrade to Team converts the owner's plan once", () => {
    const team = teamOf("upgraded");
    // The paid invoice adds two late seats and seats the owner, who sends a
    // request before their old plan's allowance is converted.
    team.take("up-owner", start);
    team.buy("in_upgrade", 2, 40000, start + 3 * day);
    assert.equal(team.use("up-owner", 10000, start), true);
    command("SET", "up:stash", "claim");
    command("SET", "up:claim", "claim");
    assert.deepEqual(
      command(
        "EVAL",
        applyTierChangeLua,
        4,
        team.bucket("up-owner"),
        "up:stash",
        "up:claim",
        "up:completed",
        "claim",
        60000,
        265000,
        seatPoints,
        start,
        start - 27 * day,
        35 * 86400,
        35 * 86400,
        start + 3 * day,
        205000,
        seatPoints,
      ),
      [1, 50000],
    );
    team.take("up-owner", start);
    assert.equal(team.left("up-owner", start), 50000);
    assert.deepEqual(team.vacant(), [40000, 40000]);
  });
  await check("each new member takes over one vacant seat, best first", () => {
    const team = teamOf("one-seat-each");
    team.renew("in_jan", start, january);
    const spent = Object.entries({
      "each-light": 100000,
      "each-heavy": 400000,
      "each-mid": 200000,
    });
    for (const [user] of spent) team.take(user, start);
    for (const [user, points] of spent) {
      team.use(user, points, start);
      team.leave(user, start);
    }
    assert.deepEqual(team.vacant(), [300000, 200000, 0]);

    team.take(["each-1", "each-2"], start);
    assert.equal(team.left("each-1", start), 300000);
    assert.equal(team.left("each-2", start), 200000);
    assert.deepEqual(team.vacant(), [0]);

    // Their own use adds to what was already used on that seat.
    team.use("each-2", 50000, start);
    team.leave("each-2", start);
    assert.deepEqual(team.vacant(), [150000, 0]);

    // A seat nobody used is not listed, so its next member starts full.
    team.take(["each-3", "each-4", "each-5"], start);
    team.leave("each-5", start);
    assert.deepEqual(team.vacant(), []);
    team.take("each-6", start);
    assert.equal(team.left("each-6", start), seatPoints);
  });
  await check("a full seat goes before a cheaper or used one", () => {
    const team = teamOf("full-first");
    team.renew("in_jan", start, january, ["full-admin", "full-eve"]);
    // Four seats are paid for. Eve uses most of hers and leaves, and a fifth
    // seat is bought late.
    team.use("full-eve", 390000, start);
    team.leave("full-eve", start);
    team.buy("in_late", 1, 40000, january);
    team.invite(["full-admin"], start, 5);
    team.invite(["full-admin"], start + 1, 5);
    assert.deepEqual(team.vacant(), [seatPoints, seatPoints, 40000, 10000]);

    // The usage page shows the seat that the first request takes.
    assert.equal(team.next("full-1", start)[1], seatPoints);
    team.take(["full-1", "full-2", "full-3", "full-4"], start);
    assert.deepEqual(
      ["full-1", "full-2", "full-3", "full-4"].map((user) =>
        team.left(user, start),
      ),
      [seatPoints, seatPoints, 40000, 10000],
    );
    assert.equal(team.left("full-1", january), 0);
    // Every seat is taken, so another invitation finds none to list.
    team.invite(
      ["full-admin", "full-1", "full-2", "full-3", "full-4"],
      start + 2,
      5,
    );
    assert.deepEqual(team.vacant(), []);
  });
  await check("a refund stays with the Team when it does not fit", () => {
    const team = teamOf("refund-overflow");
    team.renew("in_jan", start, january, ["over-admin", "over-ann"]);
    const cycle = team.debit("over-ann", 190000, start);
    team.leave("over-ann", start);
    team.invite(["over-admin"], start, 3);
    // Her run fails after she leaves. The seat she returns to is already full.
    evalLua(refundLua, team.bucket("over-ann"), [
      "usage-refund:overflow",
      40000,
      seatPoints,
      cycle,
    ]);
    team.take("over-ann", start);
    assert.equal(team.left("over-ann", start), seatPoints);
    assert.deepEqual(team.vacant(), [250000]);
  });
  await check("a member who comes back takes a seat again", () => {
    const team = teamOf("returning");
    team.renew("in_jan", start, january, ["back-eve"]);

    // Eve leaves with a full allowance and Bob uses up her seat.
    team.leave("back-eve", start);
    team.take("back-bob", start);
    team.use("back-bob", 400000, start);
    team.leave("back-bob", start);
    team.take("back-eve", start + day);
    assert.equal(team.use("back-eve", 1, start + day), false);
    assert.deepEqual(team.vacant(), []);

    // Removed by mistake and invited again: nothing changes for anyone.
    team.take("back-ann", start);
    team.use("back-ann", 100000, start);
    team.leave("back-ann", start);
    team.take("back-ann", start);
    assert.equal(team.left("back-ann", start), 300000);
    team.take("back-new", start);
    assert.equal(team.left("back-new", start), seatPoints);

    // A run that outlived the removal still counts when they come back, and the
    // usage page says so before their first request.
    team.leave("back-ann", start);
    team.use("back-ann", 50000, start);
    assert.equal(team.next("back-ann", start)[1], 250000);
    team.take("back-ann", start);
    assert.equal(team.left("back-ann", start), 250000);

    // So does the usage given back when such a run fails.
    const cycle = team.debit("back-ann", 40000, start);
    team.leave("back-ann", start);
    evalLua(refundLua, team.bucket("back-ann"), [
      "usage-refund:failed-run",
      40000,
      seatPoints,
      cycle,
    ]);
    assert.equal(team.next("back-ann", start)[1], 250000);
    team.take("back-ann", start);
    assert.equal(team.left("back-ann", start), 250000);
  });
  await check("a repeated renewal gives nobody a second allowance", () => {
    const team = teamOf("renewal-retry");
    team.renew("in_jan", start, january, ["retry-ann", "retry-eve"]);
    team.use("retry-ann", 400000, start);
    team.use("retry-eve", 400000, start);
    assert.deepEqual(
      team.renew("in_feb", january, february, ["retry-ann", "retry-eve"]),
      [1, 1],
    );

    // Eve uses her seat up and leaves. Bob joins but has sent nothing yet when
    // Stripe delivers the invoice again.
    const at = january + day;
    team.use("retry-eve", 400000, at);
    team.leave("retry-eve", at);
    assert.deepEqual(
      team.renew("in_feb", january, february, ["retry-ann", "retry-bob"]),
      [2, 2],
    );
    assert.equal(team.left("retry-ann", at), seatPoints);
    assert.deepEqual(team.vacant(), [0]);
    assert.equal(team.next("retry-bob", at)[1], 0);
    team.take("retry-bob", at);
    assert.equal(team.use("retry-bob", 1, at), false);

    // The failure notice that came before this payment may arrive late too.
    const [late] = evalLua(holdLua, team.bucket("retry-bob"), [
      seatPoints,
      january - 1,
      at,
      35 * 86400,
      "sub_team",
      "in_feb",
      seatPoints,
    ]);
    assert.equal(late, 0);

    // The next renewal still pays for a full month.
    const members = ["retry-ann", "retry-bob"];
    team.renew("in_mar", february, february + 31 * day, members);
    for (const user of members)
      assert.equal(team.left(user, february), seatPoints);
  });
  await check(
    "a repeated yearly renewal refills no seat already in use",
    () => {
      const team = teamOf("yearly-retry");
      team.renew("in_year", start, 0, ["yearly-eve"]);
      team.take("yearly-bob", start);
      team.use("yearly-bob", 100000, start);
      team.renew("in_year", start, 0, ["yearly-eve", "yearly-bob"]);
      assert.equal(team.left("yearly-bob", start), 300000);
    },
  );
  await check("a member who comes back next month can use their seat", () => {
    const team = teamOf("next-month");
    team.renew("in_jan", start, january, ["month-eve", "month-old"]);
    team.use("month-eve", 400000, start);
    team.leave("month-eve", start);
    // "month-old" left before departures were marked on the allowance.
    team.renew("in_feb", january, february);
    const at = january + day;
    team.take(["month-eve", "month-old"], at);
    for (const user of ["month-eve", "month-old"]) {
      assert.equal(team.left(user, at), seatPoints);
      assert.equal(team.left(user, february), 0);
    }
  });
  await check("yearly seats keep their own 30-day refresh", () => {
    const team = teamOf("yearly");
    const yearEnd = start + 365 * day;
    team.renew("in_year", start, 0, ["year-eve"]);
    team.use("year-eve", 400000, start);
    team.leave("year-eve", start + 20 * day);
    team.take("year-new", start + 21 * day);
    assert.equal(team.left("year-new", start + 29 * day), 0);
    assert.equal(team.left("year-new", start + 31 * day), seatPoints);

    // Its last 15 days pay for half an allowance, then the renewal refreshes it.
    const late = yearEnd - 15 * day;
    team.buy("in_late", 1, 200000, yearEnd, true);
    team.take("year-late", late);
    assert.equal(team.left("year-late", yearEnd - day), 200000);
    assert.equal(team.left("year-late", yearEnd), seatPoints);

    // A seat whose usage has refreshed since is as good as new.
    team.use("year-new", 400000, start + 31 * day);
    team.leave("year-new", start + 31 * day);
    team.take("year-next", start + 61 * day);
    assert.equal(team.left("year-next", start + 61 * day), seatPoints);

    // So it goes before a seat that was bought late.
    team.use("year-next", 400000, start + 61 * day);
    team.leave("year-next", start + 62 * day);
    team.buy("in_later", 1, 200000, yearEnd, true);
    team.take(["year-6", "year-7"], start + 92 * day);
    assert.equal(team.left("year-6", start + 92 * day), seatPoints);
    assert.equal(team.left("year-7", start + 92 * day), 200000);
    team.take("year-next", start + 92 * day);
    team.use("year-next", 400000, start + 92 * day);
    assert.equal(team.leave("year-next", start + 123 * day), 0);
  });
  await check("a yearly member keeps their seat while they are away", () => {
    const team = teamOf("yearly-away");
    const expiry = (user) => command("PTTL", team.bucket(user));
    team.renew("in_year", start, 0, ["away-new", "away-eve"]);
    // Neither may expire: a member without an allowance takes a vacant seat,
    // which someone else may have used up.
    assert.equal(expiry("away-new"), -1);
    team.use("away-eve", 100000, start);
    assert.equal(expiry("away-eve"), -1);
    assert.equal(team.left("away-eve", start + 100 * day), seatPoints);

    // Unused seats stay on the list for as long as an invitation may wait.
    team.invite(["away-new", "away-eve"], start, 3);
    assert.ok(command("TTL", "yearly-away:seats") > 365 * 86400);

    // A departed member's allowance still goes away, also after a late run.
    team.leave("away-eve", start + 100 * day);
    team.use("away-eve", 1, start + 100 * day);
    assert.ok(expiry("away-eve") > 0);
  });
  await check(
    "a refill after leaving adds nothing to the seat taken next",
    () => {
      const team = teamOf("refill-away");
      team.renew("in_year", start, 0, ["refill-eve"]);
      // One other seat is open, with 50,000 of its 200,000 points left.
      team.buy("in_late", 1, 200000, start + 365 * day, true);
      team.take("refill-bob", start);
      team.use("refill-bob", 150000, start);
      team.leave("refill-bob", start);

      // Eve's run outlives both her removal and the 30-day refill.
      team.use("refill-eve", 100000, start);
      team.leave("refill-eve", start + 29 * day);
      const at = start + 31 * day;
      team.use("refill-eve", 10000, at);
      // Her old seat has refreshed, so it goes to the next member first.
      team.take("refill-ann", at);
      assert.equal(team.left("refill-ann", at), seatPoints);
      assert.equal(team.next("refill-eve", at)[1], 40000);
      team.take("refill-eve", at);
      assert.equal(team.left("refill-eve", at), 40000);
    },
  );
  await check("leaving one Team keeps the seat held in another", () => {
    const first = teamOf("first-team");
    const second = teamOf("second-team");
    first.renew("in_first", start, january);
    second.renew("in_second", start, january);
    first.take("both", start);
    first.use("both", 400000, start);
    first.leave("both", start);
    assert.deepEqual(first.vacant(), [0]);

    // The second Team paid for its own seat.
    second.take("both", start);
    assert.equal(second.left("both", start), seatPoints);
    second.use("both", 400000, start);
    assert.equal(first.leave("both", start), 0);
    assert.deepEqual(first.vacant(), [0]);
    second.take("both", start);
    assert.equal(second.left("both", start), 0);
  });
  await check("a payment hold survives leaving and coming back", () => {
    const team = teamOf("held-team");
    team.renew("in_jan", start, january, ["held-eve"]);
    team.use("held-eve", 100000, start);
    const at = january + day;
    evalLua(holdLua, team.bucket("held-eve"), [
      seatPoints,
      at,
      at,
      35 * 86400,
      "sub_team",
      "in_feb",
    ]);
    team.leave("held-eve", at);
    assert.deepEqual(team.vacant(), [300000]);
    team.take("held-eve", at);
    assert.equal(team.left("held-eve", at + 40 * day), 0);
    team.renew("in_feb", at + day, february, ["held-eve"]);
    assert.equal(team.left("held-eve", at + 2 * day), seatPoints);
  });
  await check("nobody gets a seat's usage before its month is paid", () => {
    const team = teamOf("unpaid");
    const at = january + 60000;
    team.renew("in_jan", start, january, ["unpaid-admin", "unpaid-gone"]);
    team.use("unpaid-gone", 100000, start);
    team.leave("unpaid-gone", start + day);

    // One is new, and one left with usage on their seat. The usage page and the
    // first request agree.
    for (const user of ["unpaid-new", "unpaid-gone"]) {
      assert.deepEqual(team.next(user, at), [seatPoints, 0, january]);
      team.take(user, at);
      assert.equal(team.next(user, at), null);
      assert.equal(team.use(user, 1, at), false);
      assert.equal(team.left(user, at + 31 * day), 0);
    }

    // The payment gives everyone a full seat, also who joined unnoticed.
    const paid = at + day;
    team.renew("in_feb", paid, february, ["unpaid-admin", "unpaid-new"]);
    team.take("unpaid-late", paid);
    for (const user of ["unpaid-admin", "unpaid-new", "unpaid-late"]) {
      assert.equal(team.left(user, paid), seatPoints);
      assert.equal(team.left(user, february), 0);
    }
  });
  await check(
    "leaving while renewal is pending costs the next member no usage",
    () => {
      const team = teamOf("pending-removal");
      team.renew("in_jan", start, january, ["pending-admin"]);
      team.invite(["pending-admin"], start + day, 2);

      // The invitee first tries to use the seat after the paid month closes.
      const at = january + 60000;
      team.take("pending-guest", at);
      assert.equal(team.use("pending-guest", 1, at), false);
      team.leave("pending-guest", at + 1000);

      // A paid increase supersedes the renewal before its webhook arrives.
      // Both original seats and the new prorated seat must still be usable.
      team.take("pending-admin", at + 2000);
      team.buy("in_extra", 1, 399990, february);
      team.invite(["pending-admin"], at + 3000, 3);
      team.take("pending-first", at + 4000);
      team.invite(["pending-admin", "pending-first"], at + 5000, 3);
      const offered = team.next("pending-last", at + 6000)[1];
      team.take("pending-last", at + 6000);
      const balances = ["pending-admin", "pending-first", "pending-last"].map(
        (id) => team.left(id, at + 7000),
      );
      assert.equal(balances[2], offered);
      assert.deepEqual(
        balances.sort((a, b) => a - b),
        [399990, seatPoints, seatPoints],
      );
      assert.equal(team.use("pending-last", 1, at + 8000), true);
    },
  );
  await check("a seat bought during the renewal records the new month", () => {
    const team = teamOf("seat-renewal");
    const at = january + 60000;
    team.renew("in_jan", start, january, ["busy-admin"]);
    team.take("busy-new", at);

    // The seat's invoice becomes the latest one, so the webhook skips the
    // renewal. Nobody may stay blocked for the month that was paid.
    team.buy("in_seat", 1, 390000, february);
    team.take(["busy-admin", "busy-new"], at);
    assert.equal(team.left("busy-admin", at), 390000);
    assert.equal(team.left("busy-new", at), seatPoints);
  });
  await check(
    "an ended subscription does not block the Team's next one",
    () => {
      const team = teamOf("rejoined");
      team.renew("in_jan", start, january, []);
      // A late notice about an older subscription changes nothing.
      team.clearPeriod("sub_older");
      assert.equal(team.next("again-owner", january)[1], 0);

      team.clearPeriod("sub_team");
      assert.equal(team.next("again-owner", january)[1], seatPoints);
      // The renewal itself stays known, so a repeated delivery adds nothing.
      assert.deepEqual(team.renew("in_jan", start, january, ["again"]), [2]);
    },
  );
  await check("a seat reduction gives up each vacant seat once", () => {
    const team = teamOf("reduction");
    team.buy("in_seats", 3, 100000, january);
    const [first, second, third] = team.vacantIds();
    assert.equal(team.remove(first), 1);

    // If one seat was taken meanwhile, none of the others may go.
    assert.equal(team.remove(second, first), 0);
    assert.equal(team.vacantIds().length, 2);
    assert.equal(team.remove(second, third), 1);
    assert.deepEqual(team.vacant(), []);
  });
  await check("a renewal empties the vacant seats once", () => {
    const team = teamOf("cycle");
    const members = ["cycle-eve"];
    team.buy("in_1", 1, 100000, january);
    assert.deepEqual(team.renew("in_feb", january, february, members), [1]);
    assert.deepEqual(team.vacant(), []);

    // Duplicate and older deliveries leave the new period's seats alone.
    team.buy("in_2", 1, 200000, february);
    assert.deepEqual(team.renew("in_feb", january, february, members), [2]);
    assert.deepEqual(team.renew("in_jan", start, january, members), [0]);
    assert.deepEqual(team.vacant(), [200000]);
    assert.deepEqual(
      team.renew("in_mar", february, february + 31 * day, members),
      [1],
    );
    assert.deepEqual(team.vacant(), []);
  });
  await check(
    "annual tier upgrades restore full target-tier monthly allowance on the next timer refill",
    () => {
      const key = "annual-tier-upgrade";
      const ultraMax = 2000000;
      const proratedAllocation = 425000;
      command("SET", `${key}:stash`, "claim-annual");
      command("SET", `${key}:claim`, "claim-annual");
      assert.deepEqual(
        command(
          "EVAL",
          applyTierChangeLua,
          4,
          key,
          `${key}:stash`,
          `${key}:claim`,
          `${key}:completed`,
          "claim-annual",
          225000,
          proratedAllocation,
          ultraMax,
          start,
          start - 27 * day,
          35 * 86400,
          35 * 86400,
          0,
          200000,
          ultraMax,
          ultraMax,
        ),
        [1, 225000],
      );
      assert.equal(command("HGET", key, "cycleAllocation"), "425000");
      assert.equal(command("HGET", key, "nextCycleAllocation"), "2000000");

      // During the remaining 3 days of the current cycle, cap stays prorated.
      assert.deepEqual(
        evalLua(limitLua, key, [ultraMax, 30 * day, start + day, 25000]),
        [1, 200000, start + 3 * day, proratedAllocation],
      );

      // Once the 30-day timer ticks, allocation and tokens restore to full Ultra.
      assert.deepEqual(
        evalLua(limitLua, key, [ultraMax, 30 * day, start + 3 * day, 50000]),
        [1, ultraMax - 50000, start + 33 * day, ultraMax],
      );
      assert.equal(command("HGET", key, "cycleAllocation"), "2000000");
      assert.equal(command("HGET", key, "nextCycleAllocation"), null);
      assert.equal(command("HGET", key, "tierChangeConsumedOffset"), "0");

      // Direct prorated timer-refill init also restores full allowance on next refill.
      const initKey = "annual-prorated-init";
      evalLua(initLua, initKey, [
        100000,
        200000,
        ultraMax,
        start,
        start - 27 * day,
        35 * 86400,
        0,
        ultraMax,
      ]);
      assert.equal(command("HGET", initKey, "nextCycleAllocation"), "2000000");
      assert.deepEqual(
        evalLua(limitLua, initKey, [ultraMax, 30 * day, start + 3 * day, 0]),
        [1, ultraMax, start + 33 * day, ultraMax],
      );
      assert.equal(command("HGET", initKey, "cycleAllocation"), "2000000");
      assert.equal(command("HGET", initKey, "nextCycleAllocation"), null);
    },
  );
  await check(
    "annual-to-monthly tier upgrades keep the new monthly period deadline past the old annual timer",
    () => {
      const oldKey = "annual-to-monthly-old";
      const newKey = "annual-to-monthly-new";
      const stashKey = `${newKey}:stash`;
      const claimKey = `${newKey}:claim`;
      const completedKey = `${newKey}:completed`;
      const proMax = 250000;
      const proPlusMax = 600000;
      const newMonthlyPeriodEndMs = start + 30 * day;

      // Seed an annual Pro bucket on day 28 (2 days left on old timer, $15 used).
      evalLua(initLua, oldKey, [
        100000,
        proMax,
        290000,
        start - 28 * day,
        start - 28 * day,
        35 * 86400,
        0,
      ]);

      // Stash carries old consumed credits ($15) with the new monthly period end (start + 30d).
      const stashedRaw = command(
        "EVAL",
        stashTierChangeLua,
        3,
        oldKey,
        stashKey,
        completedKey,
        proMax,
        newMonthlyPeriodEndMs,
        "pro",
        86400,
        "sub_annual_to_monthly",
        "pro-plus",
        "in_annual_to_monthly",
        proMax,
        290000,
      );
      assert.ok(stashedRaw);
      const stashed = JSON.parse(stashedRaw);
      assert.equal(stashed.resetAtMs, newMonthlyPeriodEndMs);
      assert.equal(stashed.consumedCredits, 150000);

      command("SET", claimKey, stashedRaw);
      assert.deepEqual(
        command(
          "EVAL",
          applyTierChangeLua,
          4,
          newKey,
          stashKey,
          claimKey,
          completedKey,
          stashedRaw,
          450000,
          proPlusMax,
          proPlusMax,
          start,
          start,
          35 * 86400,
          86400,
          newMonthlyPeriodEndMs,
          150000,
          proPlusMax,
          proPlusMax,
        ),
        [1, 450000],
      );
      assert.equal(
        command("HGET", newKey, "billingPeriodEndMs"),
        String(newMonthlyPeriodEndMs),
      );

      // Day 3 (past the old 2-day annual timer): monthly bucket stays active.
      assert.deepEqual(
        evalLua(limitLua, newKey, [
          proPlusMax,
          30 * day,
          start + 3 * day,
          50000,
        ]),
        [1, 400000, newMonthlyPeriodEndMs, proPlusMax],
      );

      // Day 30 (at the real monthly period end): bucket hard-zeroes awaiting renewal.
      assert.deepEqual(
        evalLua(limitLua, newKey, [
          proPlusMax,
          30 * day,
          newMonthlyPeriodEndMs,
          1000,
        ]),
        [0, 0, newMonthlyPeriodEndMs, proPlusMax],
      );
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

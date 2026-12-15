/** @jest-environment node */
jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: (key: string) => {
    if (key !== "synthetic") throw new Error("Unauthorized");
  },
}));
import { database } from "../../__mocks__/abuse-database";
import {
  register,
  bindRun,
  prepareEvidence,
  expireEvidence,
} from "../newPayerEnforcement";
import { record } from "../newPayerReviews";
import { reviewMessages } from "../newPayerRisk";
import { settleReviewCopies, purgeExpiredArchive } from "../evidenceHolds";
import { guardContentDeletes } from "../lib/contentDeletionGuard";
import { getEvidenceHold, preserveBeforeOverwrite } from "../lib/evidenceHolds";

const DAY = 86400000;
const paidAt = Date.UTC(2026, 11, 1);
const userId = "user_synthetic";
const identity = {
  userId,
  paidAt,
  stripeInvoiceId: "in_synthetic",
  serviceKey: "synthetic",
};
const bound = { ...identity, runId: "run_synthetic" };
const preparation = { ...bound, amountCents: 3000, paymentPoints: 0.5 };
const read = {
  userId,
  paidAt,
  serviceKey: "synthetic",
  scheduledRunId: bound.runId,
};
const run = (fn: unknown, ctx: unknown, args: unknown) =>
  (fn as any).handler(ctx, args);
const env = { ...process.env };
let clock: jest.SpyInstance;
beforeEach(() => {
  clock = jest.spyOn(Date, "now").mockReturnValue(paidAt + 1000);
  process.env.NEW_PAYER_ENFORCEMENT_TARGET = "preview";
  process.env.NEW_PAYER_EVIDENCE_PERCENT = "100";
  process.env.NEW_PAYER_ENFORCEMENT_ADMISSION_PERCENT = "100";
});
afterEach(() => {
  clock.mockRestore();
  process.env = { ...env };
});
const store = () => database() as any;
async function setup(ctx = store(), overrides = {}) {
  const registration = await run(register, ctx, {
    ...identity,
    target: "preview",
    livemode: false,
    stripeCustomerId: "cus_synthetic",
  });
  expect(registration.prepareEvidence).toBe(true);
  if (registration.status === "enrolled") await run(bindRun, ctx, bound);
  expect(
    await run(prepareEvidence, ctx, { ...preparation, ...overrides }),
  ).toBe(true);
  return ctx;
}
const guarded = (ctx: any) =>
  guardContentDeletes(ctx.db, {
    visibility: "internal",
    functionName: async () => "test",
  });
const add = (ctx: any, id: string, overrides = {}) =>
  ctx.db.insert("messages", {
    user_id: userId,
    id,
    chat_id: "chat",
    _creationTime: paidAt + 100,
    update_time: paidAt + 100,
    role: "user",
    parts: [
      { type: "text", text: id },
      { type: "tool-output", text: "hidden synthetic" },
    ],
    ...overrides,
  });
async function remove(ctx: any, id: string, overrides = {}) {
  await guarded(ctx).delete(await add(ctx, id, overrides));
}
const receipt = (ctx: any, verdict: string) =>
  run(record, ctx, {
    ...bound,
    version: "new-payer-review-v10",
    status: "labeled",
    coverage: "partial",
    categories: [],
    verdict,
  });
const settle = (ctx: any) =>
  run(settleReviewCopies, ctx, ctx.scheduler.runAfter.mock.calls.at(-1)[2]);
const windowOf = (ctx: any) =>
  ctx.tables.new_payer_enforcements[0].evidence_window;

it("recovers the deleted request for scoring and the flagged explanation with no suspension", async () => {
  const ctx = await setup();
  await remove(ctx, "question");
  expect(await getEvidenceHold(ctx.db, userId)).toBeNull();
  expect(ctx.tables.data_hold_archive).toHaveLength(1);
  expect(
    new TextDecoder().decode(ctx.tables.data_hold_archive[0].data),
  ).not.toContain("hidden synthetic");
  expect((await run(reviewMessages, ctx, read)).messages).toEqual([]);
  clock.mockReturnValue(paidAt + DAY);
  const recovered = {
    messages: [{ role: "user", text: "question" }],
    truncated: true,
    recoveredCount: 1,
  };
  for (const args of [
    { scheduledRunId: undefined },
    { scheduledRunId: "run_wrong" },
    { read: "explanation" },
  ]) {
    expect(
      (await run(reviewMessages, ctx, { ...read, ...args })).messages,
    ).toEqual([]);
  }
  expect(await run(reviewMessages, ctx, read)).toEqual(recovered);
  expect(await receipt(ctx, "suspicious")).toEqual({ status: "recorded" });
  expect(windowOf(ctx)).toBeUndefined();
  expect(await getEvidenceHold(ctx.db, userId)).not.toBeNull();
  expect((await run(reviewMessages, ctx, read)).messages).toEqual([]);
  await settle(ctx);
  clock.mockReturnValue(paidAt + 3 * DAY);
  const detailed = { ...read, read: "explanation" };
  expect(await run(reviewMessages, ctx, detailed)).toEqual(recovered);
  expect(
    (await run(reviewMessages, ctx, { ...detailed, paidAt: paidAt - 1 }))
      .messages,
  ).toEqual([]);
  expect(ctx.tables.user_suspensions ?? []).toHaveLength(0);
  await ctx.db.insert("data_hold_releases", {
    user_id: userId,
    released_at: Date.now(),
  });
  expect((await run(reviewMessages, ctx, detailed)).messages).toEqual([]);
});

it("honors free usage, then protects only qualifying later losses across ten distinct chats", async () => {
  const ctx = store();
  await add(ctx, "before", {
    _creationTime: paidAt - 10,
    update_time: paidAt - 10,
  });
  await setup(ctx);
  for (let i = 0; i < 10; i++)
    await ctx.db.insert("usage_logs", {
      user_id: userId,
      _creationTime: paidAt + i,
      chat_id: String(i % 9),
      cost_dollars: 0.1,
    });
  await remove(ctx, "too early");
  expect(ctx.tables.data_hold_archive ?? []).toHaveLength(0);
  await ctx.db.insert("usage_logs", {
    user_id: userId,
    _creationTime: paidAt + 500,
    chat_id: "ten",
    cost_dollars: 0.1,
  });
  await remove(ctx, "eligible");
  for (const fields of [
    { is_hidden: true },
    { is_browser_handoff: true },
    { source_message_id: "fork" },
    { user_id: "user_other" },
    { _creationTime: paidAt + DAY },
    { _creationTime: paidAt - 7 * DAY - 1 },
  ]) {
    await remove(ctx, "excluded", fields);
  }
  const edited = await add(ctx, "edited");
  await preserveBeforeOverwrite(
    ctx.db,
    "messages",
    await ctx.db.get(edited),
    "test",
  );
  expect(ctx.tables.data_hold_archive.map((row: any) => row.change)).toEqual([
    "deleted",
    "overwritten",
  ]);
});

it("never extends or rebinds the window, and expires even if the worker never answers", async () => {
  const ctx = await setup();
  clock.mockReturnValue(paidAt + 12345);
  expect(await run(prepareEvidence, ctx, preparation)).toBe(true);
  expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(1);
  expect(windowOf(ctx).started_at).toBe(paidAt + 1000);
  for (const mismatch of [
    { userId: "user_other" },
    { runId: "run_other" },
    { paidAt: paidAt + 1 },
    { stripeInvoiceId: "in_other" },
  ])
    expect(
      await run(prepareEvidence, ctx, { ...preparation, ...mismatch }),
    ).toBe(false);
  await expect(
    run(prepareEvidence, ctx, { ...preparation, serviceKey: "wrong" }),
  ).rejects.toThrow("Unauthorized");
  await remove(ctx, "temporary");
  clock.mockReturnValue(paidAt + 2 * DAY);
  await remove(ctx, "expired");
  expect(ctx.tables.data_hold_archive).toHaveLength(1);
  expect((await run(reviewMessages, ctx, read)).messages).toEqual([]);
  await run(expireEvidence, ctx, {
    id: ctx.tables.new_payer_enforcements[0]._id,
  });
  expect(windowOf(ctx)).toBeUndefined();
  clock.mockReturnValue(paidAt + 2 * DAY + 1);
  await run(purgeExpiredArchive, ctx, { limit: 10 });
  expect(ctx.tables.data_hold_archive).toHaveLength(0);
});

it("releases only this window on a legitimate review, with cleanup respecting an operator hold", async () => {
  const ctx = await setup();
  await remove(ctx, "question");
  clock.mockReturnValue(paidAt + DAY);
  expect(await receipt(ctx, "legitimate")).toEqual({ status: "recorded" });
  expect(windowOf(ctx)).toBeUndefined();
  await remove(ctx, "after");
  expect(ctx.tables.data_hold_archive).toHaveLength(1);
  expect(
    (await run(reviewMessages, ctx, { ...read, read: "explanation" })).messages,
  ).toEqual([]);
  expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(0, expect.anything(), {
    userId,
    startedAt: paidAt + 1000,
    deadline: paidAt + 2 * DAY,
  });
  await ctx.db.insert("data_holds", {
    user_id: userId,
    started_at: Date.now(),
    expires_at: paidAt + 10 * DAY,
  });
  await settle(ctx);
  expect(await getEvidenceHold(ctx.db, userId)).toEqual({
    preserveUntil: paidAt + 10 * DAY,
  });
  expect(ctx.tables.data_hold_releases).toHaveLength(0);
  expect(ctx.tables.data_hold_archive[0].preserve_until).toBe(
    paidAt + 10 * DAY,
  );
});

it("keeps an unanswered review bounded, without admitting an excluded user to enforcement", async () => {
  process.env.NEW_PAYER_ENFORCEMENT_ADMISSION_PERCENT = "0";
  const ctx = await setup();
  await remove(ctx, "temporary");
  clock.mockReturnValue(paidAt + DAY);
  await receipt(ctx, "insufficient_evidence");
  expect(windowOf(ctx)).toBeDefined();
  expect(ctx.tables.new_payer_enforcements[0].state).toBe("not_admitted");
  expect(
    (await run(reviewMessages, ctx, { ...read, read: "explanation" }))
      .recoveredCount,
  ).toBe(1);
});

it.each(["disabled", "released", "deleting", "wrong target"])(
  "stops collecting and reading immediately when %s",
  async (reason) => {
    const ctx = await setup();
    await remove(ctx, "temporary");
    if (reason === "disabled") delete process.env.NEW_PAYER_EVIDENCE_PERCENT;
    if (reason === "released")
      await ctx.db.insert("data_hold_releases", {
        user_id: userId,
        released_at: Date.now(),
      });
    if (reason === "deleting")
      await ctx.db.insert("user_deletion_fences", { user_id: userId });
    if (reason === "wrong target")
      process.env.NEW_PAYER_ENFORCEMENT_TARGET = "production";
    await remove(ctx, "excluded");
    clock.mockReturnValue(paidAt + DAY);
    expect((await run(reviewMessages, ctx, read)).messages).toEqual([]);
    expect(ctx.tables.data_hold_archive).toHaveLength(1);
  },
);

it("removes cleared copies without touching unrelated evidence or files", async () => {
  const ctx = await setup();
  await remove(ctx, "question");
  await ctx.db.insert("data_hold_archive", {
    user_id: userId,
    archived_at: Date.now(),
    preserve_until: paidAt + 2 * DAY,
    table: "notes",
  });
  await ctx.db.insert("pendingFileDeletions", {
    user_id: userId,
    held_until: paidAt + 2 * DAY,
  });
  clock.mockReturnValue(paidAt + DAY);
  await receipt(ctx, "legitimate");
  await settle(ctx);
  expect(ctx.tables.data_hold_archive.map((row: any) => row.table)).toEqual([
    "notes",
  ]);
  expect(ctx.tables.pendingFileDeletions[0].held_until).toBe(paidAt + 2 * DAY);
});

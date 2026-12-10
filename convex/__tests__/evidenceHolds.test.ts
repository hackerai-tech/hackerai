/** @jest-environment node */
jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
  internalAction: (config: unknown) => config,
  query: (config: unknown) => config,
  internalQuery: (config: unknown) => config,
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
// Function references become "module.function" strings.
jest.mock("../_generated/api", () => {
  const references = new Proxy(
    {},
    {
      get: (_, module) =>
        new Proxy(
          {},
          { get: (__, name) => `${String(module)}.${String(name)}` },
        ),
    },
  );
  return { internal: references, api: references, components: references };
});
jest.mock("convex/server", () => ({
  ...jest.requireActual("convex/server"),
  cronJobs: () => ({ interval: jest.fn(), cron: jest.fn() }),
}));
jest.mock("../fileAggregate", () => ({
  fileCountAggregate: { deleteIfExists: jest.fn() },
}));
import * as crons from "../crons";
import { purgeExpired } from "../newPayerReviews";
import { purgeExpiredUnattachedFiles } from "../fileStorage";
import { database } from "../../__mocks__/abuse-database";

// Synthetic identifiers only.
const NOW = Date.parse("2026-12-01T18:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const JUST_UNDER_THREE_YEARS_AGO = Date.parse("2023-12-02T18:00:00Z");
const OVER_THREE_YEARS_AGO = Date.parse("2023-11-30T18:00:00Z");

type Fake = ReturnType<typeof database>;
const run = (fn: unknown, ctx: unknown, args: unknown) =>
  (fn as any).handler(ctx, args);

/** Runs a cron action's mutations against the fake database. */
function cronContext(fake: Fake) {
  const mutations: Record<string, unknown> = {
    "newPayerReviews.purgeExpired": purgeExpired,
    "fileStorage.purgeExpiredUnattachedFiles": purgeExpiredUnattachedFiles,
  };
  return {
    runMutation: (reference: string, args: unknown) =>
      run(mutations[reference], fake, args),
    scheduler: { runAfter: jest.fn() },
  };
}

const suspend = (fake: Fake, userId: string, fields: object) =>
  fake.db.insert("user_suspensions", {
    user_id: userId,
    category: "security_abuse",
    created_at: OVER_THREE_YEARS_AGO,
    updated_at: OVER_THREE_YEARS_AGO,
    ...fields,
  });
const review = (
  fake: Fake,
  userId: string,
  invoice: string,
  verdict: string,
  reviewedAt: number,
) =>
  fake.db.insert("new_payer_reviews", {
    user_id: userId,
    stripe_invoice_id: invoice,
    verdict,
    reviewed_at: reviewedAt,
  });
const invoices = (fake: Fake) =>
  (fake.tables.new_payer_reviews ?? []).map((row) => row.stripe_invoice_id);

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe("evidence holds in scheduled cleanups", () => {
  it("keeps expired review receipts of banned and flagged accounts for three years", async () => {
    const fake = database();
    const expired = NOW - 100 * DAY;
    await suspend(fake, "banned", { status: "active" });
    await suspend(fake, "lifted", {
      status: "resolved",
      resolved_at: JUST_UNDER_THREE_YEARS_AGO,
    });
    await suspend(fake, "lifted_long_ago", {
      status: "resolved",
      resolved_at: OVER_THREE_YEARS_AGO,
    });
    await review(fake, "banned", "in_banned", "legitimate", expired);
    await review(fake, "lifted", "in_lifted", "legitimate", expired);
    await review(
      fake,
      "lifted_long_ago",
      "in_lifted_old",
      "legitimate",
      expired,
    );
    await review(fake, "flagged", "in_flag", "suspicious", expired);
    await review(fake, "flagged", "in_flag_other", "legitimate", expired);
    await review(
      fake,
      "abuse",
      "in_abuse",
      "abuse",
      JUST_UNDER_THREE_YEARS_AGO,
    );
    await review(
      fake,
      "flagged_old",
      "in_flag_old",
      "abuse",
      OVER_THREE_YEARS_AGO,
    );
    await review(fake, "clean", "in_clean", "legitimate", expired);
    await review(fake, "clean", "in_clean_recent", "legitimate", NOW - DAY);

    await run(crons.runNewPayerReviewPurge, cronContext(fake), {});

    expect(invoices(fake)).toEqual([
      "in_banned",
      "in_lifted",
      "in_flag",
      "in_flag_other",
      "in_abuse",
      "in_clean_recent",
    ]);
  });

  it("resumes the review purge past held receipts instead of stalling", async () => {
    const fake = database();
    await suspend(fake, "banned", { status: "active" });
    const firstHeld = NOW - 200 * DAY;
    for (let i = 0; i < 1000; i++)
      await review(fake, "banned", `in_held${i}`, "legitimate", firstHeld + i);
    await review(fake, "clean", "in_clean", "legitimate", NOW - 100 * DAY);
    const ctx = cronContext(fake);

    await run(crons.runNewPayerReviewPurge, ctx, {});
    // Ten full batches of held receipts end the run; a follow-up resumes.
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "crons.runNewPayerReviewPurge",
      { after: firstHeld + 999 },
    );
    await run(
      crons.runNewPayerReviewPurge,
      ctx,
      ctx.scheduler.runAfter.mock.calls[0][2],
    );

    expect(invoices(fake)).toHaveLength(1000);
    expect(invoices(fake)).not.toContain("in_clean");
    expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(1);
  });

  it("keeps held accounts' unsent uploads and their stored objects", async () => {
    const fake = database();
    await suspend(fake, "banned", { status: "active" });
    const firstHeld = NOW - 3 * DAY;
    const upload = (userId: string, key: string, createdAt: number) =>
      fake.db.insert("files", {
        user_id: userId,
        is_attached: false,
        s3_key: key,
        _creationTime: createdAt,
      });
    for (let i = 0; i < 1000; i++)
      await upload("banned", `held${i}`, firstHeld + i);
    await upload("clean", "clean", NOW - 2 * DAY);
    const ctx = cronContext(fake);

    await run(crons.runPurge, ctx, {});
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(0, "crons.runPurge", {
      after: firstHeld + 999,
    });
    await run(crons.runPurge, ctx, ctx.scheduler.runAfter.mock.calls[0][2]);

    const keys = fake.tables.files.map((file) => file.s3_key);
    expect(keys).toHaveLength(1000);
    expect(keys).not.toContain("clean");
    expect(fake.scheduler.runAfter).toHaveBeenCalledTimes(1);
    expect(fake.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "s3Cleanup.deleteS3ObjectAction",
      { s3Key: "clean" },
    );
  });
});

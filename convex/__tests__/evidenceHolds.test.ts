/** @jest-environment node */
jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
  internalAction: (config: unknown) => config,
  query: (config: unknown) => config,
  internalQuery: (config: unknown) => config,
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: (key: string) => {
    if (key !== "service") throw new Error("Unauthorized");
  },
}));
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
import * as holds from "../evidenceHolds";
import { resolveBySource } from "../userSuspensions";
import { getStatusForUser } from "../deletions";
import { purgeExpired } from "../newPayerReviews";
import { purgeExpiredUnattachedFiles } from "../fileStorage";
import { deleteFinding } from "../findings";
import {
  archiveDocument,
  getEvidenceHold,
  isEvidenceHoldError,
  preserveBeforeOverwrite,
  yearsAfter,
} from "../lib/evidenceHolds";
import { guardContentDeletes } from "../lib/contentDeletionGuard";
import {
  scheduleFileDeletion,
  scheduleUntrackedFileObjectDeletion,
} from "../lib/fileDeletion";
import { database } from "../../__mocks__/abuse-database";

// Synthetic identifiers only.
const NOW = Date.parse("2026-12-01T18:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const JUST_UNDER_THREE_YEARS_AGO = Date.parse("2023-12-02T18:00:00Z");
const OVER_THREE_YEARS_AGO = Date.parse("2023-11-30T18:00:00Z");
const ELEVEN_MONTHS_AGO = Date.parse("2026-01-01T18:00:00Z");
const THIRTEEN_MONTHS_AGO = Date.parse("2025-11-01T18:00:00Z");

type Fake = ReturnType<typeof database>;
const run = (fn: unknown, ctx: unknown, args: unknown) =>
  (fn as any).handler(ctx, args);
const operator = { serviceKey: "service", actor: "operator_1" };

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

const suspend = (
  fake: Fake,
  userId: string,
  category: string,
  fields: object,
) =>
  fake.db.insert("user_suspensions", {
    user_id: userId,
    category,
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
const holdOf = (fake: Fake, userId: string) =>
  getEvidenceHold(fake.db as any, userId);

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(NOW);
  process.env.ABUSE_OPERATOR_USER_IDS = "operator_1";
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ABUSE_OPERATOR_USER_IDS;
});

describe("which accounts are held", () => {
  it("holds a banned account while banned and for three years after the ban is lifted", async () => {
    const fake = database();
    await suspend(fake, "banned", "security_abuse", { status: "active" });
    await suspend(fake, "lifted", "support_confirmed_fraud", {
      status: "resolved",
      resolved_at: JUST_UNDER_THREE_YEARS_AGO,
    });
    await suspend(fake, "lifted_long_ago", "dispute_fraudulent", {
      status: "resolved",
      resolved_at: OVER_THREE_YEARS_AGO,
    });

    // An active ban is rechecked monthly, however old it is.
    expect((await holdOf(fake, "banned"))!.preserveUntil).toBeGreaterThan(
      NOW + 29 * DAY,
    );
    await expect(holdOf(fake, "lifted")).resolves.toEqual({
      preserveUntil: yearsAfter(JUST_UNDER_THREE_YEARS_AGO, 3),
    });
    await expect(holdOf(fake, "lifted_long_ago")).resolves.toBeNull();
    await expect(holdOf(fake, "nobody")).resolves.toBeNull();
  });

  it("holds fraud warnings and flagged reviews for one year, and billing disputes not at all", async () => {
    const fake = database();
    await suspend(fake, "warned", "early_fraud_warning", {
      status: "resolved",
      resolved_at: ELEVEN_MONTHS_AGO,
    });
    await suspend(fake, "warned_long_ago", "early_fraud_warning", {
      status: "resolved",
      resolved_at: THIRTEEN_MONTHS_AGO,
    });
    await suspend(fake, "disputed", "dispute_billing_hold", {
      status: "active",
      created_at: NOW - DAY,
    });
    await suspend(fake, "disputed", "dispute_billing_hold", {
      status: "resolved",
      resolved_at: NOW - DAY,
    });
    await review(fake, "flagged", "in_1", "suspicious", ELEVEN_MONTHS_AGO);
    await review(
      fake,
      "flagged_long_ago",
      "in_2",
      "abuse",
      THIRTEEN_MONTHS_AGO,
    );
    await review(fake, "legitimate", "in_3", "legitimate", NOW - DAY);

    await expect(holdOf(fake, "warned")).resolves.toEqual({
      preserveUntil: yearsAfter(ELEVEN_MONTHS_AGO, 1),
    });
    await expect(holdOf(fake, "flagged")).resolves.toEqual({
      preserveUntil: yearsAfter(ELEVEN_MONTHS_AGO, 1),
    });
    await expect(holdOf(fake, "warned_long_ago")).resolves.toBeNull();
    await expect(holdOf(fake, "disputed")).resolves.toBeNull();
    await expect(holdOf(fake, "flagged_long_ago")).resolves.toBeNull();
    await expect(holdOf(fake, "legitimate")).resolves.toBeNull();
  });

  it("ends earlier holds on release, while an active suspension keeps holding", async () => {
    const fake = database();
    await suspend(fake, "mistake", "security_abuse", {
      status: "resolved",
      resolved_at: NOW - 2 * DAY,
    });
    await review(fake, "mistake", "in_1", "abuse", NOW - 3 * DAY);
    await run(holds.place, fake, {
      ...operator,
      userId: "mistake",
      reference: "case-1",
      reason: "Under review",
    });
    jest.spyOn(Date, "now").mockReturnValue(NOW + DAY);
    await expect(
      run(holds.release, fake, {
        ...operator,
        userId: "mistake",
        reason: "Banned by mistake",
      }),
    ).resolves.toBeNull();
    // A later incident starts a new hold.
    await review(fake, "mistake", "in_2", "suspicious", NOW + 2 * DAY);
    await expect(holdOf(fake, "mistake")).resolves.not.toBeNull();

    await suspend(fake, "banned", "security_abuse", { status: "active" });
    await run(holds.release, fake, {
      ...operator,
      userId: "banned",
      reason: "Appeal",
    });
    await expect(holdOf(fake, "banned")).resolves.not.toBeNull();
  });

  it.each(["resolved_at", "updated_at"])(
    "preserves an older incident resolved recently by %s behind expired warnings",
    async (timestamp) => {
      const fake = database();
      await suspend(fake, "warned", "early_fraud_warning", {
        status: "resolved",
        source_created_at: OVER_THREE_YEARS_AGO,
        [timestamp]: NOW - DAY,
      });
      for (let i = 0; i < 6; i++)
        await suspend(fake, "warned", "early_fraud_warning", {
          status: "resolved",
          source_created_at: THIRTEEN_MONTHS_AGO - DAY + i,
          [timestamp]: THIRTEEN_MONTHS_AGO + i,
        });
      await expect(holdOf(fake, "warned")).resolves.toEqual({
        preserveUntil: yearsAfter(NOW - DAY, 1),
      });
    },
  );

  it.each(["resolved_at", "updated_at"])(
    "keeps the longer leap-day deadline even after the newer March resolution expires (%s)",
    async (timestamp) => {
      const fake = database();
      for (const when of ["2024-02-29T12:00Z", "2024-03-01T00:00Z"])
        await suspend(fake, "banned", "security_abuse", {
          status: "resolved",
          [timestamp]: Date.parse(when),
        });
      const end = Date.parse("2027-03-01T12:00Z");
      for (const indexed of [false, true]) {
        if (indexed) await run(holds.indexResolvedHolds, fake, {});
        for (const when of ["2027-02-28T23:00Z", "2027-03-01T06:00Z"])
          await expect(
            getEvidenceHold(fake.db as any, "banned", Date.parse(when)),
          ).resolves.toEqual({ preserveUntil: end });
        await expect(
          getEvidenceHold(fake.db as any, "banned", end),
        ).resolves.toBeNull();
      }
    },
  );

  it("records new resolutions immediately and keeps earlier incidents released", async () => {
    const fake = database();
    await fake.db.insert("data_hold_releases", {
      user_id: "warned",
      released_at: NOW - DAY,
    });
    for (const [sourceId, startedAt] of [
      ["old", NOW - DAY],
      ["new", NOW - 1],
    ] as const) {
      await suspend(fake, "warned", "early_fraud_warning", {
        source: "support",
        source_id: sourceId,
        status: "active",
        source_created_at: startedAt,
      });
      await run(resolveBySource, fake, {
        serviceKey: "service",
        userId: "warned",
        sourceId,
      });
      await expect(holdOf(fake, "warned")).resolves.toEqual(
        sourceId === "old" ? null : { preserveUntil: yearsAfter(NOW, 1) },
      );
    }
    expect(fake.tables.user_suspensions.map((row) => row.hold_until)).toEqual([
      0,
      yearsAfter(NOW, 1),
    ]);
  });

  it("keeps evidence through a partial migration and clears expired history once indexed", async () => {
    const fake = database();
    for (let i = 0; i < 104; i++)
      await suspend(fake, "warned", "early_fraud_warning", {
        status: "resolved",
        resolved_at: THIRTEEN_MONTHS_AGO,
      });
    const recent = await suspend(fake, "warned", "early_fraud_warning", {
      status: "resolved",
      resolved_at: NOW - DAY,
    });
    await expect(holdOf(fake, "warned")).resolves.not.toBeNull();
    await run(holds.indexResolvedHolds, fake, {});
    expect(fake.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "evidenceHolds.indexResolvedHolds",
      {},
    );
    await expect(holdOf(fake, "warned")).resolves.not.toBeNull();
    await run(holds.indexResolvedHolds, fake, {});
    await run(holds.indexResolvedHolds, fake, {});
    await expect(holdOf(fake, "warned")).resolves.toEqual({
      preserveUntil: yearsAfter(NOW - DAY, 1),
    });
    await fake.db.delete(recent);
    await expect(holdOf(fake, "warned")).resolves.toBeNull();
  });

  it("skips released incidents when finding the latest eligible resolution", async () => {
    const fake = database();
    await fake.db.insert("data_hold_releases", {
      user_id: "warned",
      released_at: NOW - 5 * DAY,
    });
    await suspend(fake, "warned", "early_fraud_warning", {
      status: "resolved",
      source_created_at: NOW - 4 * DAY,
      resolved_at: NOW - 2 * DAY,
    });
    for (let i = 0; i < 120; i++)
      await suspend(fake, "warned", "early_fraud_warning", {
        status: "resolved",
        source_created_at: NOW - 6 * DAY,
        resolved_at: NOW - DAY + i,
      });
    let reads = 0;
    await expect(
      getEvidenceHold(fake.db as any, "warned", NOW, (count) => {
        reads += count;
      }),
    ).resolves.toEqual({
      preserveUntil: yearsAfter(NOW - 2 * DAY, 1),
    });
    expect(reads).toBeLessThan(10);
    for (let i = 0; i < 3; i++) await run(holds.indexResolvedHolds, fake, {});
    await expect(holdOf(fake, "warned")).resolves.toEqual({
      preserveUntil: yearsAfter(NOW - 2 * DAY, 1),
    });
    await expect(
      run(holds.release, fake, {
        ...operator,
        userId: "warned",
        reason: "Reviewed",
      }),
    ).resolves.toBeNull();
  });

  it("finds a ban or fraud warning behind many newer billing disputes", async () => {
    const fake = database();
    await suspend(fake, "banned", "security_abuse", { status: "active" });
    await suspend(fake, "warned", "early_fraud_warning", {
      status: "resolved",
      resolved_at: ELEVEN_MONTHS_AGO,
    });
    for (const userId of ["banned", "warned", "disputes_only"])
      for (let i = 0; i < 25; i++)
        await suspend(fake, userId, "dispute_billing_hold", {
          status: i % 2 ? "active" : "resolved",
          resolved_at: NOW - DAY,
        });

    expect((await holdOf(fake, "banned"))!.preserveUntil).toBeGreaterThan(
      NOW + 29 * DAY,
    );
    await expect(holdOf(fake, "warned")).resolves.toEqual({
      preserveUntil: yearsAfter(ELEVEN_MONTHS_AGO, 1),
    });
    await expect(holdOf(fake, "disputes_only")).resolves.toBeNull();
  });
});

describe("scheduled cleanups", () => {
  it("keeps expired review receipts of held accounts", async () => {
    const fake = database();
    const expired = NOW - 100 * DAY;
    await suspend(fake, "banned", "security_abuse", { status: "active" });
    await suspend(fake, "lifted", "security_abuse", {
      status: "resolved",
      resolved_at: JUST_UNDER_THREE_YEARS_AGO,
    });
    await suspend(fake, "lifted_long_ago", "security_abuse", {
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
      "flagged_old",
      "in_flag_old",
      "abuse",
      THIRTEEN_MONTHS_AGO,
    );
    await review(fake, "clean", "in_clean", "legitimate", expired);
    await review(fake, "clean", "in_clean_recent", "legitimate", NOW - DAY);

    await run(crons.runNewPayerReviewPurge, cronContext(fake), {});

    expect(invoices(fake)).toEqual([
      "in_banned",
      "in_lifted",
      "in_flag",
      "in_flag_other",
      "in_clean_recent",
    ]);
  });

  it("resumes the review purge past held receipts instead of stalling", async () => {
    const fake = database();
    await suspend(fake, "banned", "security_abuse", { status: "active" });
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

  it("moves held accounts' expired uploads out of the purge until the hold ends", async () => {
    const fake = database();
    await review(fake, "flagged", "in_1", "suspicious", NOW - DAY);
    const heldUntil = yearsAfter(NOW - DAY, 1);
    const upload = async (userId: string, key: string, createdAt: number) =>
      fake.db.insert("files", {
        user_id: userId,
        upload_reservation_id: await fake.db.insert(
          "file_upload_reservations",
          { user_id: userId },
        ),
        is_attached: false,
        s3_key: key,
        _creationTime: createdAt,
      });
    for (let i = 0; i < 150; i++)
      await upload("flagged", `held${i}`, NOW - 3 * DAY + i);
    await upload("clean", "clean", NOW - 2 * DAY);
    // Production mutations run with this guard; it copies a held row.
    const db = guardContentDeletes(fake.db as any, {
      visibility: "internal",
      functionName: async () => "fileStorage:purgeExpiredUnattachedFiles",
    });
    const ctx = cronContext({ ...fake, db } as Fake);

    await run(crons.runPurge, ctx, {});

    // Nothing is left for later runs to read again.
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    expect(fake.tables.files).toEqual([]);
    expect(fake.tables.file_upload_reservations).toEqual([]);
    expect(fake.scheduler.runAfter).toHaveBeenCalledTimes(1);
    expect(fake.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "s3Cleanup.deleteS3ObjectAction",
      { s3Key: "clean" },
    );
    // The held rows and objects are kept until the hold ends.
    expect(fake.tables.data_hold_archive).toHaveLength(150);
    expect(fake.tables.pendingFileDeletions).toHaveLength(150);
    for (const kept of [
      ...fake.tables.data_hold_archive.map((row) => row.preserve_until),
      ...fake.tables.pendingFileDeletions.map((row) => row.held_until),
    ])
      expect(kept).toBe(heldUntil);

    // The daily maintenance then deletes both.
    jest.spyOn(Date, "now").mockReturnValue(heldUntil + 1);
    fake.scheduler.runAfter.mockClear();
    while (
      (await run(holds.releaseHeldFileDeletions, fake, { limit: 100 })).released
    );
    while ((await run(holds.purgeExpiredArchive, fake, { limit: 16 })).deleted);
    expect(fake.scheduler.runAfter).toHaveBeenCalledTimes(150);
    expect(fake.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "s3Cleanup.deleteTrackedS3Object",
      { deletionId: fake.tables.pendingFileDeletions[0]._id },
    );
    expect(fake.tables.data_hold_archive).toEqual([]);
  });

  it("stops a purge batch once it has copied enough held bytes", async () => {
    const fake = database();
    await review(fake, "flagged", "in_1", "suspicious", NOW - DAY);
    for (let i = 0; i < 6; i++)
      await fake.db.insert("files", {
        user_id: "flagged",
        is_attached: false,
        content: "x".repeat(900_000),
        _creationTime: NOW - 3 * DAY + i,
      });
    const batch = (after?: number) =>
      run(purgeExpiredUnattachedFiles, fake, {
        cutoffTimeMs: NOW - DAY,
        after,
      });

    const first = await batch();
    expect(first).toEqual({
      deletedCount: 5,
      resumeAfter: NOW - 3 * DAY + 4,
    });
    await expect(batch(first.resumeAfter)).resolves.toEqual({
      deletedCount: 1,
      resumeAfter: null,
    });
  });
});

describe("kept files", () => {
  const file = (userId: string) =>
    ({
      _id: `files-${userId}`,
      user_id: userId,
      s3_key: `key-${userId}`,
    }) as any;

  it("keeps a held account's stored file and reports its deletion complete", async () => {
    const fake = database();
    fake.scheduler.runAfter.mockResolvedValue("job-1");
    await review(fake, "flagged", "in_1", "suspicious", NOW - DAY);
    const ctx = { db: fake.db, scheduler: fake.scheduler } as any;

    await scheduleFileDeletion(ctx, file("flagged"), "chat-1");
    await scheduleUntrackedFileObjectDeletion(ctx, file("flagged"));
    expect(fake.scheduler.runAfter).not.toHaveBeenCalled();
    expect(fake.tables.pendingFileDeletions).toEqual([
      expect.objectContaining({
        chat_id: "chat-1",
        s3_key: "key-flagged",
        held_until: yearsAfter(NOW - DAY, 1),
      }),
      expect.objectContaining({ held_until: yearsAfter(NOW - DAY, 1) }),
    ]);
    // The user's deletion looks finished, so the hold is not revealed.
    const auth = { getUserIdentity: async () => ({ subject: "flagged" }) };
    for (const scope of [{}, { chatId: "chat-1" }, { fileId: "files-flagged" }])
      await expect(
        run(getStatusForUser, { db: fake.db, auth }, scope),
      ).resolves.toBe("complete");

    await scheduleFileDeletion(ctx, file("clean"));
    expect(fake.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "s3Cleanup.deleteTrackedS3Object",
      { deletionId: expect.any(String) },
    );
  });

  it("deletes kept files once the hold ends and waits while the account is held again", async () => {
    const fake = database();
    fake.scheduler.runAfter.mockResolvedValue("job-1");
    await suspend(fake, "rebanned", "security_abuse", { status: "active" });
    const receipt = (userId: string, heldUntil: number) =>
      fake.db.insert("pendingFileDeletions", {
        user_id: userId,
        s3_key: `key-${userId}`,
        held_until: heldUntil,
      });
    const ended = await receipt("ended", NOW - 1);
    const heldAgain = await receipt("rebanned", NOW - 1);
    const notDue = await receipt("flagged", NOW + DAY);

    await expect(
      run(holds.releaseHeldFileDeletions, fake, { limit: 100 }),
    ).resolves.toEqual({ released: 1, extended: 1 });

    expect(fake.scheduler.runAfter).toHaveBeenCalledTimes(1);
    expect(fake.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "s3Cleanup.deleteTrackedS3Object",
      { deletionId: ended },
    );
    const released = await fake.db.get(ended);
    expect(released).toMatchObject({ scheduled_function_id: "job-1" });
    expect(released).not.toHaveProperty("held_until");
    expect((await fake.db.get(heldAgain)).held_until).toBeGreaterThan(NOW);
    expect((await fake.db.get(notDue)).held_until).toBe(NOW + DAY);
  });
});

describe("kept copies", () => {
  it("copies the previous version before a held account's edit", async () => {
    const fake = database();
    await review(fake, "flagged", "in_1", "suspicious", NOW - DAY);
    const db = fake.db as any;
    const note = async (userId: string) =>
      db.get(await db.insert("notes", { user_id: userId, content: "v1" }));

    const flaggedNote = await note("flagged");
    await preserveBeforeOverwrite(db, "notes", flaggedNote, "notes:edit");
    await preserveBeforeOverwrite(db, "notes", await note("clean"), "x");

    expect(fake.tables.data_hold_archive).toEqual([
      expect.objectContaining({
        user_id: "flagged",
        table: "notes",
        document_id: flaggedNote._id,
        change: "overwritten",
        archived_by: "notes:edit",
        preserve_until: yearsAfter(NOW - DAY, 1),
      }),
    ]);
  });

  it("copies a held account's chat message before removing a deleted finding's card", async () => {
    const fake = database();
    await review(fake, "flagged", "in_1", "suspicious", NOW - DAY);
    const card = {
      type: "tool-create_vulnerability_report",
      toolCallId: "card",
      input: { title: "IDOR" },
    };
    const otherCard = { ...card, toolCallId: "other-card" };
    const text = { type: "text", text: "Summary" };
    for (const userId of ["flagged", "clean"]) {
      await fake.db.insert("messages", {
        id: `message-${userId}`,
        chat_id: `chat-${userId}`,
        user_id: userId,
        role: "assistant",
        update_time: 1,
        parts: [text, card, otherCard],
      });
      await fake.db.insert("findings", {
        finding_id: `finding-${userId}`,
        user_id: userId,
        chat_id: `chat-${userId}`,
        message_id: `message-${userId}`,
        tool_call_id: "card",
      });
      await run(
        deleteFinding,
        {
          ...fake,
          auth: { getUserIdentity: async () => ({ subject: userId }) },
        },
        { findingId: `finding-${userId}` },
      );
    }

    expect(fake.tables.messages.map((row) => row.parts)).toEqual([
      [text, otherCard],
      [text, otherCard],
    ]);
    const copies = fake.tables.data_hold_archive;
    expect(copies).toEqual([
      expect.objectContaining({
        user_id: "flagged",
        table: "messages",
        document_id: fake.tables.messages[0]._id,
        change: "overwritten",
        preserve_until: yearsAfter(NOW - DAY, 1),
      }),
    ]);
    expect(JSON.parse(new TextDecoder().decode(copies[0].data)).parts).toEqual([
      text,
      card,
      otherCard,
    ]);
  });

  it("splits a large copy into parts that read back whole", async () => {
    const fake = database();
    const content = "é".repeat(700_000); // 1.4 MB as UTF-8
    const note = { _id: "notes-1", user_id: "flagged", content };
    await archiveDocument(fake.db as any, {
      userId: "flagged",
      table: "notes",
      doc: note,
      change: "deleted",
      archivedBy: "notes:delete",
      preserveUntil: NOW + DAY,
    });
    const rows = fake.tables.data_hold_archive;
    expect(rows.map((row) => row.part)).toEqual([0, 1, 2]);
    for (const row of rows) expect(row.data.byteLength).toBeLessThan(600_000);

    const page = await run(holds.listArchiveForUser, fake, {
      ...operator,
      userId: "flagged",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(page.page).toEqual([
      expect.objectContaining({
        table: "notes",
        documentId: "notes-1",
        parts: 3,
      }),
    ]);
    const json = await run(holds.readArchivedCopy, fake, {
      ...operator,
      id: page.page[0].id,
    });
    expect(JSON.parse(json)).toEqual(note);
  });

  it("purges copies whose hold ended and keeps copies of an account held again", async () => {
    const fake = database();
    await suspend(fake, "rebanned", "security_abuse", { status: "active" });
    const copy = (userId: string, preserveUntil: number) =>
      fake.db.insert("data_hold_archive", {
        user_id: userId,
        preserve_until: preserveUntil,
      });
    const expired = await copy("ended", NOW - 1);
    const heldAgain = await copy("rebanned", NOW - 1);
    const current = await copy("flagged", NOW + DAY);

    await expect(
      run(holds.purgeExpiredArchive, fake, { limit: 200 }),
    ).resolves.toEqual({ deleted: 1, extended: 1 });

    await expect(fake.db.get(expired)).resolves.toBeNull();
    expect((await fake.db.get(heldAgain)).preserve_until).toBeGreaterThan(NOW);
    await expect(fake.db.get(current)).resolves.not.toBeNull();
  });
});

describe("operator holds", () => {
  const place = (fake: Fake, args: Record<string, unknown> = {}) =>
    run(holds.place, fake, {
      ...operator,
      userId: "flagged",
      reference: "case-1",
      reason: "Preservation request",
      ...args,
    });

  it("places one hold per reference, for a year unless told otherwise", async () => {
    const fake = database();
    const first = await place(fake);
    await expect(place(fake)).resolves.toBe(first);
    await expect(place(fake, { userId: "other" })).rejects.toThrow(
      "Reference already holds another account",
    );
    await expect(
      place(fake, { reference: "case-2", actor: "user_1" }),
    ).rejects.toThrow("Abuse operator access denied");
    await expect(
      place(fake, { reference: "case-3", days: 3 * 366 }),
    ).rejects.toThrow("A hold lasts 1 day to 3 years");
    await place(fake, { userId: "short", reference: "case-4", days: 90 });

    await expect(
      run(holds.getForUser, fake, { ...operator, userId: "flagged" }),
    ).resolves.toEqual({ preserveUntil: yearsAfter(NOW, 1) });
    await expect(holdOf(fake, "short")).resolves.toEqual({
      preserveUntil: NOW + 90 * DAY,
    });

    // Placing a released hold again starts it over.
    await run(holds.release, fake, {
      ...operator,
      userId: "flagged",
      reason: "Resolved",
    });
    await expect(holdOf(fake, "flagged")).resolves.toBeNull();
    jest.spyOn(Date, "now").mockReturnValue(NOW + DAY);
    await expect(place(fake)).resolves.toBe(first);
    await expect(holdOf(fake, "flagged")).resolves.toEqual({
      preserveUntil: yearsAfter(NOW + DAY, 1),
    });
  });

  it("serializes a new hold with a deletion that has passed its hold check", async () => {
    const fake = database();
    const claim = (userId = "flagged") =>
      run(holds.claimDeletionForBackend, fake, {
        serviceKey: "service",
        userId,
      });
    const releaseClaim = (claimId: string, userId = "flagged") =>
      run(holds.releaseDeletionClaimForBackend, fake, {
        serviceKey: "service",
        userId,
        claimId,
      });

    const deleting = await claim();
    await expect(place(fake)).rejects.toThrow("being deleted");
    expect(fake.tables.data_holds ?? []).toEqual([]);
    // Only the request that claimed the account can end its claim.
    await releaseClaim(deleting, "other");
    await expect(place(fake)).rejects.toThrow("being deleted");
    // Another account's deletion does not block this hold.
    await place(fake, { userId: "other", reference: "case-2" });

    // Once the deletion step has ended, the hold is placed and refuses the
    // next deletion, such as a retry, before anything else is destroyed.
    await releaseClaim(deleting);
    await place(fake);
    expect(isEvidenceHoldError(await claim().catch((error) => error))).toBe(
      true,
    );
  });

  it("lets a hold be placed after a failed request's claim expires", async () => {
    const fake = database();
    await run(holds.claimDeletionForBackend, fake, {
      serviceKey: "service",
      userId: "flagged",
    });
    jest.spyOn(Date, "now").mockReturnValue(NOW + holds.DELETION_CLAIM_MS);

    await expect(place(fake)).resolves.toEqual(expect.any(String));
    // A later claim also removes the abandoned one.
    await run(holds.release, fake, {
      ...operator,
      userId: "flagged",
      reason: "Resolved",
    });
    await run(holds.claimDeletionForBackend, fake, {
      serviceKey: "service",
      userId: "flagged",
    });
    expect(fake.tables.evidence_deletion_claims).toEqual([
      expect.objectContaining({
        expires_at: NOW + 2 * holds.DELETION_CLAIM_MS,
      }),
    ]);
  });

  it("frees kept copies and files on release, keeping what a ban still holds", async () => {
    const fake = database();
    await review(fake, "flagged", "in_1", "suspicious", NOW - DAY);
    await suspend(fake, "banned", "security_abuse", {
      status: "active",
      created_at: NOW - DAY,
    });
    const stampedUntil = yearsAfter(NOW, 3);
    for (const userId of ["flagged", "banned"])
      // More than one batch of each, so the release continues where it left off.
      for (let i = 0; i < 101; i++) {
        if (i < 17)
          await archiveDocument(fake.db as any, {
            userId,
            table: "notes",
            doc: { _id: `note-${userId}-${i}`, user_id: userId },
            change: "deleted",
            archivedBy: "notes:deleteUserNote",
            preserveUntil: stampedUntil,
          });
        await fake.db.insert("pendingFileDeletions", {
          user_id: userId,
          s3_key: `users/${userId}/${i}`,
          held_until: stampedUntil,
        });
      }

    for (const userId of ["flagged", "banned"]) {
      fake.scheduler.runAfter.mockClear();
      await run(holds.release, fake, {
        ...operator,
        userId,
        reason: "Mistake",
      });
      for (let next; (next = fake.scheduler.runAfter.mock.calls.shift());) {
        expect(next[1]).toBe("evidenceHolds.shortenAfterRelease");
        await run(holds.shortenAfterRelease, fake, next[2]);
      }
    }

    const keptUntil = (userId: string) =>
      new Set([
        ...fake.tables.data_hold_archive
          .filter((row) => row.user_id === userId)
          .map((row) => row.preserve_until),
        ...fake.tables.pendingFileDeletions
          .filter((row) => row.user_id === userId)
          .map((row) => row.held_until),
      ]);
    expect(keptUntil("flagged")).toEqual(new Set([NOW]));
    expect(keptUntil("banned")).toEqual(new Set([yearsAfter(NOW - DAY, 3)]));

    // The next daily run deletes the released account's copies.
    jest.spyOn(Date, "now").mockReturnValue(NOW + 1);
    while ((await run(holds.purgeExpiredArchive, fake, { limit: 16 })).deleted);
    expect(
      fake.tables.data_hold_archive.map((row) => row.user_id),
    ).not.toContain("flagged");
    expect(fake.tables.data_hold_archive).toHaveLength(17);
  });
});

/** @jest-environment node */
jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
  query: (config: unknown) => config,
  internalQuery: (config: unknown) => config,
}));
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
jest.mock("../fileAggregate", () => ({
  fileCountAggregate: {
    sum: async () => 0,
    insertIfDoesNotExist: async () => undefined,
  },
}));
import {
  createPendingS3File,
  MAX_PENDING_UPLOAD_RESERVATIONS,
  saveFileToDb,
} from "../fileStorage";
import { database } from "../../__mocks__/abuse-database";

// Synthetic identifiers only.
const run = (fn: unknown, ctx: unknown, args: unknown) =>
  (fn as any).handler(ctx, args);
const reserve = (
  fake: ReturnType<typeof database>,
  userId: string,
  n: number,
) =>
  run(createPendingS3File, fake, {
    s3Key: `users/${userId}/${n}`,
    userId,
    name: `${n}.pdf`,
    mediaType: "application/pdf",
    size: 1024,
  });

describe("upload reservations", () => {
  it("refuses a banned account in the reserving transaction", async () => {
    const fake = database();
    await fake.db.insert("user_suspensions", {
      user_id: "banned",
      status: "active",
      category: "security_abuse",
      source: "support",
      source_id: "case-1",
      created_at: 1,
    });

    await expect(reserve(fake, "banned", 0)).rejects.toMatchObject({
      data: { code: "CHAT_ACCESS_SUSPENDED" },
    });
    expect(fake.tables.files ?? []).toEqual([]);
  });

  it("caps each account's unconfirmed reservations", async () => {
    const fake = database();
    for (let n = 0; n < MAX_PENDING_UPLOAD_RESERVATIONS; n++)
      await reserve(fake, "uploader", n);

    await expect(
      reserve(fake, "uploader", MAX_PENDING_UPLOAD_RESERVATIONS),
    ).rejects.toMatchObject({ data: { code: "TOO_MANY_PENDING_UPLOADS" } });
    expect(fake.tables.files).toHaveLength(MAX_PENDING_UPLOAD_RESERVATIONS);
    await expect(reserve(fake, "other", 0)).resolves.toEqual(
      expect.any(String),
    );

    // A confirmed upload no longer counts against the cap.
    await run(saveFileToDb, fake, {
      s3Key: "users/uploader/0",
      userId: "uploader",
      name: "0.pdf",
      mediaType: "application/pdf",
      size: 1024,
      fileTokenSize: 10,
    });
    await expect(
      reserve(fake, "uploader", MAX_PENDING_UPLOAD_RESERVATIONS),
    ).resolves.toEqual(expect.any(String));
  });
});

/** @jest-environment node */
// Confirming an upload runs the real action and storage handlers on the shared
// in-memory database. Only object storage and the network are replaced.
jest.mock("../lib/serviceFunctions", () => {
  const passthrough = (config: unknown) => config;
  return {
    action: passthrough,
    mutation: passthrough,
    query: passthrough,
    internalAction: passthrough,
    internalMutation: passthrough,
    internalQuery: passthrough,
  };
});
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
jest.mock("../fileAggregate", () => ({
  fileCountAggregate: {
    sum: async () => 0,
    insertIfDoesNotExist: async () => undefined,
    deleteIfExists: async () => undefined,
  },
}));
jest.mock("../s3Utils", () => ({
  generateS3DownloadUrl: async () => "https://s3.example/download",
  getS3ObjectSizeBytes: jest.fn(async () => 1024),
  getStoredS3Location: () => undefined,
}));
jest.mock("pdfjs-serverless", () => ({ getDocument: jest.fn() }));
jest.mock("isbinaryfile", () => ({ isBinaryFile: async () => false }));
import { saveFile } from "../fileActions";
import * as fileStorage from "../fileStorage";
import { getS3ObjectSizeBytes } from "../s3Utils";
import { database } from "../../__mocks__/abuse-database";

// Synthetic identifiers only.
const USER = "uploader";
const KEY = `users/${USER}/1.txt`;
const run = (fn: unknown, ctx: unknown, args: unknown) =>
  (fn as any).handler(ctx, args);

async function reservedUpload() {
  const fake = database();
  const call = (reference: string, args: unknown) =>
    run(
      (fileStorage as Record<string, unknown>)[
        reference.replace("fileStorage.", "")
      ],
      fake,
      args,
    );
  const ctx = {
    auth: {
      getUserIdentity: async () => ({
        subject: USER,
        entitlements: ["pro-plan"],
      }),
    },
    scheduler: fake.scheduler,
    runQuery: call,
    runMutation: call,
  };
  await call("fileStorage.createPendingS3File", {
    s3Key: KEY,
    userId: USER,
    name: "evidence.txt",
    mediaType: "text/plain",
    size: 1024,
  });
  const file = () => fake.tables.files[0];
  return {
    db: fake.db,
    file,
    confirm: (overrides: Record<string, unknown> = {}) =>
      run(saveFile, ctx, {
        s3Key: KEY,
        name: "evidence.txt",
        mediaType: "text/plain",
        size: 1024,
        mode: "agent",
        ...overrides,
      }),
    attach: () => fake.db.patch(file()._id, { is_attached: true }),
    suspend: (category: string) =>
      fake.db.insert("user_suspensions", {
        user_id: USER,
        status: "active",
        category,
        source: "support",
        source_id: "case-1",
        created_at: 1,
      }),
    deletedObjects: () =>
      fake.scheduler.runAfter.mock.calls
        .filter(([, reference]) => reference.startsWith("s3Cleanup."))
        .map(([, , args]) => args.s3Key),
  };
}

// The stored bytes are text, so confirming them as an image is rejected.
const asImage = { mediaType: "image/png", mode: "ask" };

beforeEach(() => {
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  global.fetch = jest.fn(async () => ({
    ok: true,
    blob: async () => new Blob(["plain text"]),
  })) as never;
});

it("discards an upload whose content is rejected", async () => {
  const upload = await reservedUpload();
  await expect(upload.confirm(asImage)).rejects.toMatchObject({
    data: { code: "INVALID_IMAGE_BYTES" },
  });
  expect(upload.deletedObjects()).toEqual([KEY]);
  await expect(upload.confirm(asImage)).rejects.toMatchObject({
    data: { code: "UNAUTHORIZED_UPLOAD_RESERVATION" },
  });
  expect(upload.deletedObjects()).toEqual([KEY]);
});

it.each([
  ["rejected content", asImage],
  ["accepted content", { name: "renamed.txt" }],
])(
  "leaves a sent file unchanged when confirmed again with %s",
  async (_, again) => {
    const upload = await reservedUpload();
    await upload.confirm();
    await upload.attach();
    const saved = { ...upload.file() };

    const outcome = await upload.confirm(again).catch((error) => error);

    expect(upload.deletedObjects()).toEqual([]);
    expect(upload.file()).toEqual(saved);
    expect(outcome).toMatchObject({
      data: { code: "UNAUTHORIZED_UPLOAD_RESERVATION" },
    });
  },
);

it("keeps a file that another request confirmed while this one was checked", async () => {
  const upload = await reservedUpload();
  jest.mocked(getS3ObjectSizeBytes).mockImplementationOnce(async () => {
    await upload.confirm();
    await upload.attach();
    return 1024;
  });

  await expect(upload.confirm(asImage)).rejects.toMatchObject({
    data: { code: "INVALID_IMAGE_BYTES" },
  });

  expect(upload.file().is_attached).toBe(true);
  expect(upload.deletedObjects()).toEqual([]);
});

it("does not save an upload that was discarded while it was checked", async () => {
  const upload = await reservedUpload();
  jest.mocked(getS3ObjectSizeBytes).mockImplementationOnce(async () => {
    await upload.confirm(asImage).catch(() => undefined);
    return 1024;
  });

  await expect(upload.confirm()).rejects.toMatchObject({
    data: { code: "MISSING_UPLOAD_RESERVATION" },
  });

  expect(upload.deletedObjects()).toEqual([KEY]);
});

it("keeps a delivered generated file attached when its save is repeated", async () => {
  const fake = database();
  const save = () =>
    run(fileStorage.saveFileToDb, fake, {
      s3Key: `users/${USER}/report.zip`,
      userId: USER,
      name: "report.zip",
      mediaType: "application/zip",
      size: 1024,
      fileTokenSize: 0,
      trustedServiceGenerated: true,
    });
  const fileId = await save();
  await fake.db.patch(fileId, { is_attached: true });

  await expect(save()).resolves.toBe(fileId);
  expect(fake.tables.files).toEqual([
    expect.objectContaining({ _id: fileId, is_attached: true }),
  ]);
});

it("refuses a suspended account before touching its upload", async () => {
  const upload = await reservedUpload();
  await upload.suspend("security_abuse");
  const outcome = await upload.confirm(asImage).catch((error) => error);
  expect(upload.deletedObjects()).toEqual([]);
  expect(outcome).toMatchObject({ data: { code: "CHAT_ACCESS_SUSPENDED" } });
});

it("keeps a held account's rejected upload without showing the hold", async () => {
  const upload = await reservedUpload();
  await upload.suspend("early_fraud_warning");
  await expect(upload.confirm(asImage)).rejects.toMatchObject({
    data: { code: "INVALID_IMAGE_BYTES" },
  });
  expect(upload.deletedObjects()).toEqual([]);
  // Trying again gets the same answer as for any other account.
  await expect(upload.confirm(asImage)).rejects.toMatchObject({
    data: { code: "UNAUTHORIZED_UPLOAD_RESERVATION" },
  });
  expect(upload.deletedObjects()).toEqual([]);
});

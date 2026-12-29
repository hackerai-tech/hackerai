/** @jest-environment node */
// Deleting a saved file is permanent: its row goes, then its stored object.
// These run the real handlers on the shared in-memory database, so a wrong
// index range or a missed ownership check removes the wrong file here too.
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
import { deleteChat } from "../chats";
import { runPurge } from "../crons";
import { purgeExpiredUnattachedFiles } from "../fileStorage";
import { createChatHistoryAccess } from "../lib/chatHistoryAccess";
import {
  branchChat,
  deleteLastAssistantMessage,
  getSavedFilesByChatId,
  regenerateWithNewContent,
  saveMessage,
} from "../messages";
import { database } from "../../__mocks__/abuse-database";

const OWNER = "user-1";
const HOUR = 60 * 60 * 1000;
const run = (fn: unknown, ctx: unknown, args: unknown) =>
  (fn as any).handler(ctx, args);

async function savedChat() {
  const fake = database();
  const ctx = {
    ...fake,
    auth: { getUserIdentity: async () => ({ subject: OWNER }) },
  };
  await fake.db.insert("chats", {
    id: "original",
    title: "Task",
    user_id: OWNER,
    update_time: 1,
  });
  await createChatHistoryAccess(ctx as any, "original", OWNER);
  const save = (role: "user" | "assistant", fileIds: string[]) =>
    run(saveMessage, ctx, {
      serviceKey: "service",
      id: role,
      chatId: "original",
      userId: OWNER,
      role,
      parts: [
        { type: "text", text: `${role} text` },
        ...(role === "user"
          ? fileIds.map((fileId) => ({ type: "file", fileId }))
          : []),
      ],
      fileIds,
    });
  return {
    ctx,
    tables: fake.tables,
    save,
    upload: (name: string, createdAt?: number) =>
      fake.db.insert("files", {
        user_id: OWNER,
        name,
        s3_key: name,
        is_attached: false,
        file_token_size: 1,
        ...(createdAt === undefined ? {} : { _creationTime: createdAt }),
      }),
    fileNames: () => (fake.tables.files ?? []).map((file) => file.name),
    /** What the Files panel lists after reopening a chat. */
    downloads: async (chatId: string) => {
      const { page } = await run(getSavedFilesByChatId, ctx, {
        chatId,
        paginationOpts: { cursor: null, numItems: 14 },
      });
      return page.flatMap((message: any) =>
        message.fileDetails.map((file: any) => file.name),
      );
    },
    /** Stored objects scheduled for deletion, by tracked receipt or by key. */
    deletedObjects: () =>
      fake.scheduler.runAfter.mock.calls
        .filter(([, reference]) => reference.startsWith("s3Cleanup."))
        .map(
          ([, , { deletionId, s3Key }]) =>
            s3Key ??
            fake.tables.pendingFileDeletions.find(
              (receipt) => receipt._id === deletionId,
            ).s3_key,
        ),
  };
}

it("purges only uploads left out of every message for a day", async () => {
  const chat = await savedChat();
  const now = Date.now();
  const sent = await chat.upload("sent", now - 72 * HOUR);
  const delivered = await chat.upload("delivered", now - 72 * HOUR);
  await chat.upload("abandoned", now - 25 * HOUR);
  await chat.upload("still-composing", now - 23 * HOUR);
  await chat.save("user", [sent]);
  await chat.save("assistant", [delivered]);

  await run(
    runPurge,
    {
      scheduler: chat.ctx.scheduler,
      runMutation: (reference: unknown, args: unknown) => {
        expect(reference).toBe("fileStorage.purgeExpiredUnattachedFiles");
        return run(purgeExpiredUnattachedFiles, chat.ctx, args);
      },
    },
    {},
  );

  expect(chat.fileNames()).toEqual(["sent", "delivered", "still-composing"]);
  expect(chat.deletedObjects()).toEqual(["abandoned"]);
});

it("keeps the attachments an edit keeps and deletes the ones it drops", async () => {
  const chat = await savedChat();
  const kept = await chat.upload("kept");
  const dropped = await chat.upload("dropped");
  await chat.save("user", [kept, dropped]);
  await chat.save("assistant", [await chat.upload("replaced-report")]);

  await run(regenerateWithNewContent, chat.ctx, {
    messageId: "user",
    newContent: "Edited",
    fileIds: [kept],
  });

  expect(chat.fileNames()).toEqual(["kept"]);
  expect(chat.deletedObjects()).toEqual(["dropped", "replaced-report"]);
  // The rerun and the next reload both read the saved question.
  expect(chat.tables.messages).toEqual([
    expect.objectContaining({
      id: "user",
      file_ids: [kept],
      parts: [
        { type: "text", text: "Edited" },
        { type: "file", fileId: kept },
      ],
    }),
  ]);
});

it("deletes a chat's files with that chat, not with a branch of it", async () => {
  const chat = await savedChat();
  await chat.save("user", [await chat.upload("question-file")]);
  await chat.save("assistant", [await chat.upload("report")]);
  const branchId = await run(branchChat, chat.ctx, { messageId: "assistant" });
  await expect(chat.downloads(branchId)).resolves.toEqual(["report"]);

  await run(deleteChat, chat.ctx, { chatId: branchId });
  expect(chat.tables.chats.map((row) => row.id)).toEqual(["original"]);
  expect(chat.fileNames()).toEqual(["question-file", "report"]);
  expect(chat.deletedObjects()).toEqual([]);
  await expect(chat.downloads("original")).resolves.toEqual(["report"]);

  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.tables.chats).toEqual([]);
  expect(chat.fileNames()).toEqual([]);
  expect(chat.deletedObjects()).toEqual(["question-file", "report"]);
});

it.each([
  {
    action: "regenerating the answer",
    attachmentsLeft: 1,
    act: (ctx: unknown, chatId: string) =>
      run(deleteLastAssistantMessage, ctx, { chatId }),
  },
  {
    action: "editing the question and dropping its attachment",
    attachmentsLeft: 0,
    act: (ctx: unknown, _: string, messageId: string) =>
      run(regenerateWithNewContent, ctx, {
        messageId,
        newContent: "Edited",
        fileIds: [],
      }),
  },
])(
  "keeps the original chat's files when $action in a branch",
  async ({ act, attachmentsLeft }) => {
    const chat = await savedChat();
    await chat.save("user", [await chat.upload("question-file")]);
    await chat.save("assistant", [await chat.upload("report")]);
    const branchId = await run(branchChat, chat.ctx, {
      messageId: "assistant",
    });
    const inBranch = () =>
      chat.tables.messages.filter((message) => message.chat_id === branchId);

    await act(chat.ctx, branchId, inBranch()[0].id);

    // The branch itself did change: its answer and any dropped attachment went.
    expect(
      inBranch().map(({ role, file_ids, parts }) => ({
        role,
        fileIds: file_ids?.length ?? 0,
        fileParts: parts.filter((part: any) => part.type === "file").length,
      })),
    ).toEqual([
      { role: "user", fileIds: attachmentsLeft, fileParts: attachmentsLeft },
    ]);
    expect(chat.fileNames()).toEqual(["question-file", "report"]);
    expect(chat.deletedObjects()).toEqual([]);
    await expect(chat.downloads("original")).resolves.toEqual(["report"]);
  },
);

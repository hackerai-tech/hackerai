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

it("preserves shared files when the original chat is deleted first and cleans them up when the last branch is deleted", async () => {
  const chat = await savedChat();
  await chat.save("user", [await chat.upload("question-file")]);
  await chat.save("assistant", [await chat.upload("report")]);
  const branchId = await run(branchChat, chat.ctx, { messageId: "assistant" });

  // Delete the original chat while the branch still references both files.
  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.tables.chats.map((row) => row.id)).toEqual([branchId]);
  expect(chat.fileNames()).toEqual(["question-file", "report"]);
  expect(chat.deletedObjects()).toEqual([]);
  await expect(chat.downloads(branchId)).resolves.toEqual(["report"]);

  // Deleting the last surviving branch now deletes the file rows and S3 objects.
  await run(deleteChat, chat.ctx, { chatId: branchId });
  expect(chat.tables.chats).toEqual([]);
  expect(chat.fileNames()).toEqual([]);
  expect(chat.deletedObjects()).toEqual(["question-file", "report"]);
});

it("preserves files dropped by an edit in the original chat while a branch still references them", async () => {
  const chat = await savedChat();
  const questionFile = await chat.upload("question-file");
  await chat.save("user", [questionFile]);
  await chat.save("assistant", [await chat.upload("report")]);
  const branchId = await run(branchChat, chat.ctx, { messageId: "assistant" });

  // Editing the original message removes its attachment and deletes the assistant reply.
  await run(regenerateWithNewContent, chat.ctx, {
    messageId: "user",
    newContent: "Edited original",
    fileIds: [],
  });
  expect(chat.fileNames()).toEqual(["question-file", "report"]);
  expect(chat.deletedObjects()).toEqual([]);
  await expect(chat.downloads(branchId)).resolves.toEqual(["report"]);

  // Once the branch is deleted, neither message references the files anymore.
  await run(deleteChat, chat.ctx, { chatId: branchId });
  expect(chat.fileNames()).toEqual([]);
  expect(chat.deletedObjects()).toEqual(["question-file", "report"]);
});

it("preserves files across multi-hop branches and legacy chained branches until the last copy is deleted", async () => {
  const chat = await savedChat();
  await chat.save("user", [await chat.upload("question-file")]);
  await chat.save("assistant", [await chat.upload("report")]);

  const branch1 = await run(branchChat, chat.ctx, { messageId: "assistant" });
  const branch1Assistant = chat.tables.messages.find(
    (msg) => msg.chat_id === branch1 && msg.role === "assistant",
  )!;
  const branch2 = await run(branchChat, chat.ctx, {
    messageId: branch1Assistant.id,
  });

  // Also simulate a legacy branch-of-a-branch row pointing directly to branch1's message id.
  const branch2Assistant = chat.tables.messages.find(
    (msg) => msg.chat_id === branch2 && msg.role === "assistant",
  )!;
  branch2Assistant.source_message_id = branch1Assistant.id;

  // Deleting intermediate branch1 reparents legacy branch2 to the root before removing branch1.
  await run(deleteChat, chat.ctx, { chatId: branch1 });
  expect(branch2Assistant.source_message_id).toBe("assistant");
  expect(chat.fileNames()).toEqual(["question-file", "report"]);
  expect(chat.deletedObjects()).toEqual([]);

  // Deleting the original still preserves files because branch2 survives.
  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.fileNames()).toEqual(["question-file", "report"]);
  expect(chat.deletedObjects()).toEqual([]);
  await expect(chat.downloads(branch2)).resolves.toEqual(["report"]);

  // Deleting the final surviving branch cleans up every file and schedules S3 deletion.
  await run(deleteChat, chat.ctx, { chatId: branch2 });
  expect(chat.fileNames()).toEqual([]);
  expect(chat.deletedObjects()).toEqual(["question-file", "report"]);
});

it("fails safe and keeps shared files when surviving copies exceed the reference scan cap", async () => {
  const chat = await savedChat();
  const reportId = await chat.upload("report");
  await chat.save("user", []);
  await chat.save("assistant", [reportId]);

  // Seed 26 copies pointing to the root assistant message where only the 26th
  // still references the file (first 25 dropped their files).
  for (let i = 0; i < 26; i++) {
    await chat.ctx.db.insert("messages", {
      id: `branch-msg-${i}`,
      chat_id: `branch-chat-${i}`,
      user_id: OWNER,
      role: "assistant",
      parts: [{ type: "text", text: "copy" }],
      source_message_id: "assistant",
      ...(i === 25 ? { file_ids: [reportId] } : {}),
      update_time: i + 10,
    });
  }

  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.fileNames()).toEqual(["report"]);
  expect(chat.deletedObjects()).toEqual([]);
});

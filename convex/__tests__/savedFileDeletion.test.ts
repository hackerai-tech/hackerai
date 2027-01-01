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
import {
  deleteAllChats,
  deleteAllChatsBatch,
  deleteChat,
  deleteChatForBackendBatch,
} from "../chats";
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
    upload: (
      name: string,
      createdAt?: number,
      options?: { legacy?: boolean },
    ) =>
      fake.db.insert("files", {
        user_id: OWNER,
        name,
        s3_key: name,
        is_attached: false,
        ...(options?.legacy ? {} : { ref_tracked: true }),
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

it("preserves files across multi-hop tracked branches in any edit or delete order until the last copy is deleted", async () => {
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

  // Delete intermediate branch1 first: original and branch2 still hold refs.
  await run(deleteChat, chat.ctx, { chatId: branch1 });
  expect(chat.fileNames()).toEqual(["question-file", "report"]);
  expect(chat.deletedObjects()).toEqual([]);

  // Delete original chat: branch2 still holds refs.
  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.fileNames()).toEqual(["question-file", "report"]);
  expect(chat.deletedObjects()).toEqual([]);
  await expect(chat.downloads(branch2)).resolves.toEqual(["report"]);

  // Deleting the final surviving branch cleans up every file and schedules S3 deletion.
  await run(deleteChat, chat.ctx, { chatId: branch2 });
  expect(chat.fileNames()).toEqual([]);
  expect(chat.deletedObjects()).toEqual(["question-file", "report"]);
});

it("preserves legacy chained-branch files when the middle branch drops a file and either the deepest branch or root is deleted", async () => {
  // Case A: deepest legacy branch M2 deleted first after middle branch M1 dropped F; M0 still uses F.
  const chatA = await savedChat();
  const fileA = await chatA.upload("legacy-report-a", undefined, {
    legacy: true,
  });
  await chatA.ctx.db.patch(fileA, { is_attached: true }); // Legacy untracked file (ref_tracked unset)
  await chatA.ctx.db.insert("messages", {
    id: "m0",
    chat_id: "original",
    user_id: OWNER,
    role: "user",
    parts: [{ type: "file", fileId: fileA }],
    file_ids: [fileA],
    update_time: 1,
  });
  await chatA.ctx.db.insert("chats", {
    id: "branch-1",
    title: "B1",
    user_id: OWNER,
    update_time: 2,
  });
  await chatA.ctx.db.insert("messages", {
    id: "m1",
    chat_id: "branch-1",
    user_id: OWNER,
    role: "user",
    parts: [{ type: "text", text: "edited without attachment" }],
    source_message_id: "m0",
    update_time: 2,
  });
  await chatA.ctx.db.insert("chats", {
    id: "branch-2",
    title: "B2",
    user_id: OWNER,
    update_time: 3,
  });
  await chatA.ctx.db.insert("messages", {
    id: "m2",
    chat_id: "branch-2",
    user_id: OWNER,
    role: "user",
    parts: [{ type: "file", fileId: fileA }],
    file_ids: [fileA],
    source_message_id: "m1",
    update_time: 3,
  });

  await run(deleteChat, chatA.ctx, { chatId: "branch-2" });
  expect(chatA.fileNames()).toEqual(["legacy-report-a"]);
  expect(chatA.deletedObjects()).toEqual([]);

  // Case B: middle legacy branch M1 dropped F, then root M0 is deleted while grandchild M2 still uses F.
  const chatB = await savedChat();
  const fileB = await chatB.upload("legacy-report-b", undefined, {
    legacy: true,
  });
  await chatB.ctx.db.patch(fileB, { is_attached: true }); // Legacy untracked file
  await chatB.ctx.db.insert("messages", {
    id: "m0",
    chat_id: "original",
    user_id: OWNER,
    role: "user",
    parts: [{ type: "file", fileId: fileB }],
    file_ids: [fileB],
    update_time: 1,
  });
  await chatB.ctx.db.insert("chats", {
    id: "branch-1",
    title: "B1",
    user_id: OWNER,
    update_time: 2,
  });
  await chatB.ctx.db.insert("messages", {
    id: "m1",
    chat_id: "branch-1",
    user_id: OWNER,
    role: "user",
    parts: [{ type: "text", text: "edited without attachment" }],
    source_message_id: "m0",
    update_time: 2,
  });
  await chatB.ctx.db.insert("chats", {
    id: "branch-2",
    title: "B2",
    user_id: OWNER,
    update_time: 3,
  });
  await chatB.ctx.db.insert("messages", {
    id: "m2",
    chat_id: "branch-2",
    user_id: OWNER,
    role: "user",
    parts: [{ type: "file", fileId: fileB }],
    file_ids: [fileB],
    source_message_id: "m1",
    update_time: 3,
  });

  await run(deleteChat, chatB.ctx, { chatId: "original" });
  expect(chatB.fileNames()).toEqual(["legacy-report-b"]);
  expect(chatB.deletedObjects()).toEqual([]);
});

it("fails safe within the legacy byte budget on large branched messages without reading the full set", async () => {
  const chat = await savedChat();
  const reportId = await chat.upload("large-legacy-report", undefined, {
    legacy: true,
  });
  await chat.ctx.db.patch(reportId, { is_attached: true }); // Legacy untracked file
  await chat.ctx.db.insert("messages", {
    id: "root-msg",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "root" }],
    file_ids: [reportId],
    update_time: 1,
  });

  // Seed 6 legacy copies of ~750 KiB each (~4.5 MiB total > 2 MiB legacy scan budget)
  // where only the 6th copy still references the file.
  const largeText = "x".repeat(750 * 1024);
  for (let i = 0; i < 6; i++) {
    await chat.ctx.db.insert("messages", {
      id: `large-branch-msg-${i}`,
      chat_id: `large-branch-chat-${i}`,
      user_id: OWNER,
      role: "assistant",
      parts: [{ type: "text", text: largeText }],
      source_message_id: "root-msg",
      ...(i === 5 ? { file_ids: [reportId] } : {}),
      update_time: i + 10,
    });
  }

  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.fileNames()).toEqual(["large-legacy-report"]);
  expect(chat.deletedObjects()).toEqual([]);
});

it("keeps unattached legacy previews on the conservative path across saveMessage and branch deletion", async () => {
  const chat = await savedChat();
  const legacyFileId = await chat.upload(
    "legacy-unattached-preview",
    undefined,
    {
      legacy: true,
    },
  );
  // Legacy assistant already references the unattached preview without a ref row.
  await chat.ctx.db.insert("messages", {
    id: "legacy-orig-assistant",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "legacy preview" }],
    file_ids: [legacyFileId],
    update_time: 1,
  });
  await chat.ctx.db.insert("chats", {
    id: "branch-legacy",
    title: "Branch",
    user_id: OWNER,
    update_time: 2,
  });
  await chat.ctx.db.insert("messages", {
    id: "branch-copy-msg",
    chat_id: "branch-legacy",
    user_id: OWNER,
    role: "user",
    parts: [{ type: "text", text: "copied" }],
    source_message_id: "legacy-orig-assistant",
    update_time: 2,
  });

  // Saving the legacy unattached file onto the copied message must NOT set ref_tracked: true.
  await run(saveMessage, chat.ctx, {
    serviceKey: "service",
    id: "branch-copy-msg",
    chatId: "branch-legacy",
    userId: OWNER,
    role: "user",
    parts: [{ type: "file", fileId: legacyFileId }],
    fileIds: [legacyFileId],
  });

  const patched = await chat.ctx.db.get(legacyFileId);
  expect(patched.is_attached).toBe(true);
  expect(patched.ref_tracked).toBeUndefined();

  await run(deleteChat, chat.ctx, { chatId: "branch-legacy" });
  expect(chat.fileNames()).toEqual(["legacy-unattached-preview"]);
  expect(chat.deletedObjects()).toEqual([]);
});

it("drops a deleted message's reference rows even for files protected from physical deletion", async () => {
  const { filterUnreferencedMessageFileIds } =
    await import("../lib/messageFileReferences");
  const chat = await savedChat();
  const sharedFileId = await chat.upload("shared-answer-report");
  await run(saveMessage, chat.ctx, {
    serviceKey: "service",
    id: "old-answer",
    chatId: "original",
    userId: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "old" }],
    fileIds: [sharedFileId],
  });
  await run(saveMessage, chat.ctx, {
    serviceKey: "service",
    id: "new-answer",
    chatId: "original",
    userId: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "new" }],
    fileIds: [sharedFileId],
  });

  const oldMsg = chat.tables.messages.find((m: any) => m.id === "old-answer");
  // Simulate deleteTrailingResponseChain excluding sharedFileId as protected (empty candidates).
  const unreferencedOld = await filterUnreferencedMessageFileIds(
    chat.ctx,
    oldMsg,
    [],
  );
  expect(unreferencedOld).toEqual([]);
  // Old answer's reference row is removed immediately; only new-answer's row remains.
  expect(chat.tables.message_file_refs.map((r: any) => r.message_id)).toEqual([
    "new-answer",
  ]);

  // Now deleting the chat deletes the file because no stale ref row remains.
  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.fileNames()).toEqual([]);
  expect(chat.deletedObjects()).toEqual(["shared-answer-report"]);
});

it("preserves reference rows for kept attachments when editing a surviving message", async () => {
  const { filterUnreferencedMessageFileIds } =
    await import("../lib/messageFileReferences");
  const chat = await savedChat();
  const keptFile = await chat.upload("kept-file");
  const removedFile = await chat.upload("removed-file");
  await run(saveMessage, chat.ctx, {
    serviceKey: "service",
    id: "edited-user-msg",
    chatId: "original",
    userId: OWNER,
    role: "user",
    parts: [
      { type: "file", fileId: keptFile },
      { type: "file", fileId: removedFile },
    ],
    fileIds: [keptFile, removedFile],
  });

  const editedMsg = chat.tables.messages.find(
    (m: any) => m.id === "edited-user-msg",
  );
  const unreferenced = await filterUnreferencedMessageFileIds(
    chat.ctx,
    editedMsg,
    [removedFile],
    undefined,
    { deletingMessage: false },
  );
  expect(unreferenced).toEqual([removedFile]);
  // Kept attachment still has its message_file_refs row intact.
  expect(chat.tables.message_file_refs.map((r: any) => r.file_id)).toEqual([
    keptFile,
  ]);
});

/** Drain all scheduled `chats.deleteAllChatsBatch` jobs in order. */
async function runDeleteAllChatsToCompletion(
  chat: Awaited<ReturnType<typeof savedChat>>,
) {
  let processedCalls = chat.ctx.scheduler.runAfter.mock.calls.length;
  await run(deleteAllChats, chat.ctx, {});
  for (let guard = 0; guard < 500; guard += 1) {
    const calls = chat.ctx.scheduler.runAfter.mock.calls;
    const pending = calls.slice(processedCalls);
    processedCalls = calls.length;
    const batchCalls = pending.filter(
      ([, ref]) => ref === "chats.deleteAllChatsBatch",
    );
    if (batchCalls.length === 0) break;
    for (const [, , args] of batchCalls) {
      await run(deleteAllChatsBatch, chat.ctx, args);
    }
  }
}

it("removes a legacy pre-change file after deleting original then branch, and via Delete all chats", async () => {
  // 1. Delete original, then delete the surviving legacy branch -> file is deleted.
  const chat = await savedChat();
  const legacyFile = await chat.upload("legacy-single-branch", undefined, {
    legacy: true,
  });
  await chat.ctx.db.patch(legacyFile, { is_attached: true });
  await chat.ctx.db.insert("messages", {
    id: "m0",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "orig" }],
    file_ids: [legacyFile],
    update_time: 1,
  });
  await chat.ctx.db.insert("chats", {
    id: "branch-1",
    title: "Branch 1",
    user_id: OWNER,
    update_time: 2,
  });
  await chat.ctx.db.insert("messages", {
    id: "m1",
    chat_id: "branch-1",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "copy" }],
    file_ids: [legacyFile],
    source_message_id: "m0",
    update_time: 2,
  });

  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.fileNames()).toEqual(["legacy-single-branch"]);
  expect(chat.deletedObjects()).toEqual([]);

  await run(deleteChat, chat.ctx, { chatId: "branch-1" });
  expect(chat.tables.chats).toEqual([]);
  expect(chat.tables.messages).toEqual([]);
  expect(chat.fileNames()).toEqual([]);
  expect(chat.deletedObjects()).toEqual(["legacy-single-branch"]);

  // 2. Delete all chats deletes the legacy branched file while keeping unattached draft uploads.
  const bulk = await savedChat();
  const bulkLegacyFile = await bulk.upload("legacy-delete-all", undefined, {
    legacy: true,
  });
  await bulk.ctx.db.patch(bulkLegacyFile, { is_attached: true });
  await bulk.upload("draft-unattached");
  await bulk.ctx.db.insert("messages", {
    id: "bulk-m0",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "orig" }],
    file_ids: [bulkLegacyFile],
    update_time: 1,
  });
  await bulk.ctx.db.insert("chats", {
    id: "bulk-branch",
    title: "Bulk Branch",
    user_id: OWNER,
    update_time: 2,
  });
  await bulk.ctx.db.insert("messages", {
    id: "bulk-m1",
    chat_id: "bulk-branch",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "copy" }],
    file_ids: [bulkLegacyFile],
    source_message_id: "bulk-m0",
    update_time: 2,
  });

  await runDeleteAllChatsToCompletion(bulk);
  expect(bulk.tables.chats).toEqual([]);
  expect(bulk.tables.messages).toEqual([]);
  expect(bulk.fileNames()).toEqual(["draft-unattached"]);
  expect(bulk.deletedObjects()).toEqual(["legacy-delete-all"]);
});

it("cleans up a legacy file across 30 branches (past the old 25-row cap) on per-chat delete and Delete all chats", async () => {
  // 1. Delete original first, then delete all 30 branches one by one.
  const chat = await savedChat();
  const legacyFile = await chat.upload("legacy-30-branches", undefined, {
    legacy: true,
  });
  await chat.ctx.db.patch(legacyFile, { is_attached: true });
  await chat.ctx.db.insert("messages", {
    id: "orig-30",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "orig" }],
    file_ids: [legacyFile],
    update_time: 1,
  });
  for (let i = 1; i <= 30; i += 1) {
    await chat.ctx.db.insert("chats", {
      id: `b-${i}`,
      title: `Branch ${i}`,
      user_id: OWNER,
      update_time: i + 1,
    });
    await chat.ctx.db.insert("messages", {
      id: `m-${i}`,
      chat_id: `b-${i}`,
      user_id: OWNER,
      role: "assistant",
      parts: [{ type: "text", text: `branch ${i}` }],
      file_ids: [legacyFile],
      source_message_id: "orig-30",
      update_time: i + 1,
    });
  }

  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.fileNames()).toEqual(["legacy-30-branches"]);

  for (let i = 1; i <= 29; i += 1) {
    await run(deleteChat, chat.ctx, { chatId: `b-${i}` });
  }
  // 30th branch still needs the file.
  expect(chat.fileNames()).toEqual(["legacy-30-branches"]);
  expect(chat.deletedObjects()).toEqual([]);

  // Deleting the 30th and final branch cleans up the file and S3 object.
  await run(deleteChat, chat.ctx, { chatId: "b-30" });
  expect(chat.tables.chats).toEqual([]);
  expect(chat.fileNames()).toEqual([]);
  expect(chat.deletedObjects()).toEqual(["legacy-30-branches"]);

  // 2. 30 legacy branches that dropped the file: deleting original still scans all 30 and deletes the file.
  const edited = await savedChat();
  const editedLegacy = await edited.upload("legacy-30-edited", undefined, {
    legacy: true,
  });
  await edited.ctx.db.patch(editedLegacy, { is_attached: true });
  await edited.ctx.db.insert("messages", {
    id: "orig-ed",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "orig" }],
    file_ids: [editedLegacy],
    update_time: 1,
  });
  for (let i = 1; i <= 30; i += 1) {
    await edited.ctx.db.insert("messages", {
      id: `ed-${i}`,
      chat_id: `ed-chat-${i}`,
      user_id: OWNER,
      role: "assistant",
      parts: [{ type: "text", text: `edited without file ${i}` }],
      source_message_id: "orig-ed",
      update_time: i + 1,
    });
  }

  await run(deleteChat, edited.ctx, { chatId: "original" });
  expect(edited.fileNames()).toEqual([]);
  expect(edited.deletedObjects()).toEqual(["legacy-30-edited"]);

  // 3. Delete all chats removes legacy files even when 30+ branches exist.
  const bulk = await savedChat();
  const bulkLegacy = await bulk.upload("legacy-30-bulk", undefined, {
    legacy: true,
  });
  await bulk.ctx.db.patch(bulkLegacy, { is_attached: true });
  await bulk.ctx.db.insert("messages", {
    id: "bulk-orig-30",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "orig" }],
    file_ids: [bulkLegacy],
    update_time: 1,
  });
  for (let i = 1; i <= 30; i += 1) {
    await bulk.ctx.db.insert("chats", {
      id: `bulk-b-${i}`,
      title: `Bulk ${i}`,
      user_id: OWNER,
      update_time: i + 1,
    });
    await bulk.ctx.db.insert("messages", {
      id: `bulk-m-${i}`,
      chat_id: `bulk-b-${i}`,
      user_id: OWNER,
      role: "assistant",
      parts: [{ type: "text", text: `bulk ${i}` }],
      file_ids: [bulkLegacy],
      source_message_id: "bulk-orig-30",
      update_time: i + 1,
    });
  }

  await runDeleteAllChatsToCompletion(bulk);
  expect(bulk.tables.chats).toEqual([]);
  expect(bulk.tables.messages).toEqual([]);
  expect(bulk.fileNames()).toEqual([]);
  expect(bulk.deletedObjects()).toEqual(["legacy-30-bulk"]);
});

it("reparents legacy branch-of-a-branch children when deleting middle branch then original, and cleans up on final branch delete", async () => {
  const chat = await savedChat();
  const legacyFile = await chat.upload("legacy-chain-reparent", undefined, {
    legacy: true,
  });
  await chat.ctx.db.patch(legacyFile, { is_attached: true });
  await chat.ctx.db.insert("messages", {
    id: "chain-m0",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "orig" }],
    file_ids: [legacyFile],
    update_time: 1,
  });
  await chat.ctx.db.insert("chats", {
    id: "chain-b1",
    title: "Branch 1",
    user_id: OWNER,
    update_time: 2,
  });
  await chat.ctx.db.insert("messages", {
    id: "chain-m1",
    chat_id: "chain-b1",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "branch 1" }],
    file_ids: [legacyFile],
    source_message_id: "chain-m0",
    update_time: 2,
  });
  await chat.ctx.db.insert("chats", {
    id: "chain-b2",
    title: "Branch 2",
    user_id: OWNER,
    update_time: 3,
  });
  await chat.ctx.db.insert("messages", {
    id: "chain-m2",
    chat_id: "chain-b2",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "branch 2" }],
    file_ids: [legacyFile],
    source_message_id: "chain-m1",
    update_time: 3,
  });

  // Delete middle branch 1: branch 2 is reparented to chain-m0, file stays alive.
  await run(deleteChat, chat.ctx, { chatId: "chain-b1" });
  expect(chat.fileNames()).toEqual(["legacy-chain-reparent"]);
  expect(chat.deletedObjects()).toEqual([]);
  const reparentedM2 = chat.tables.messages.find(
    (m: any) => m.id === "chain-m2",
  );
  expect(reparentedM2?.source_message_id).toBe("chain-m0");

  // Delete original: scan from chain-m0 finds reparented branch 2 and preserves the file.
  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.fileNames()).toEqual(["legacy-chain-reparent"]);
  expect(chat.deletedObjects()).toEqual([]);

  // Delete final branch 2: no surviving message references the file -> deleted cleanly.
  await run(deleteChat, chat.ctx, { chatId: "chain-b2" });
  expect(chat.tables.chats).toEqual([]);
  expect(chat.fileNames()).toEqual([]);
  expect(chat.deletedObjects()).toEqual(["legacy-chain-reparent"]);

  // Also verify reparenting when middle branch 1 had dropped the file (empty file_ids) before deletion.
  const chatDroppedMid = await savedChat();
  const droppedMidFile = await chatDroppedMid.upload(
    "legacy-chain-dropped-mid",
    undefined,
    { legacy: true },
  );
  await chatDroppedMid.ctx.db.patch(droppedMidFile, { is_attached: true });
  await chatDroppedMid.ctx.db.insert("messages", {
    id: "dm-m0",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "orig" }],
    file_ids: [droppedMidFile],
    update_time: 1,
  });
  await chatDroppedMid.ctx.db.insert("chats", {
    id: "dm-b1",
    title: "B1",
    user_id: OWNER,
    update_time: 2,
  });
  await chatDroppedMid.ctx.db.insert("messages", {
    id: "dm-m1",
    chat_id: "dm-b1",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "edited without file" }],
    source_message_id: "dm-m0",
    update_time: 2,
  });
  await chatDroppedMid.ctx.db.insert("chats", {
    id: "dm-b2",
    title: "B2",
    user_id: OWNER,
    update_time: 3,
  });
  await chatDroppedMid.ctx.db.insert("messages", {
    id: "dm-m2",
    chat_id: "dm-b2",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "b2 still has file" }],
    file_ids: [droppedMidFile],
    source_message_id: "dm-m1",
    update_time: 3,
  });

  await run(deleteChat, chatDroppedMid.ctx, { chatId: "dm-b1" });
  await run(deleteChat, chatDroppedMid.ctx, { chatId: "original" });
  expect(chatDroppedMid.fileNames()).toEqual(["legacy-chain-dropped-mid"]);
  expect(chatDroppedMid.deletedObjects()).toEqual([]);

  await run(deleteChat, chatDroppedMid.ctx, { chatId: "dm-b2" });
  expect(chatDroppedMid.fileNames()).toEqual([]);
  expect(chatDroppedMid.deletedObjects()).toEqual(["legacy-chain-dropped-mid"]);
});

it("sweeps orphaned attached files and stale refs after Delete all chats, including when a chat was deferred for an active subagent", async () => {
  // 1. Direct orphan sweep: attached legacy file + stale ref row with no message referencing them.
  const orphan = await savedChat();
  const orphanFile = await orphan.upload("budget-retained-orphan", undefined, {
    legacy: true,
  });
  await orphan.ctx.db.patch(orphanFile, { is_attached: true });
  await orphan.ctx.db.insert("message_file_refs", {
    user_id: OWNER,
    file_id: orphanFile,
    message_id: "deleted-msg-id",
    chat_id: "deleted-chat-id",
  });
  await orphan.upload("draft-unattached-keep");

  await runDeleteAllChatsToCompletion(orphan);
  expect(orphan.tables.chats).toEqual([]);
  expect(orphan.tables.messages).toEqual([]);
  expect(orphan.tables.message_file_refs).toEqual([]);
  expect(orphan.fileNames()).toEqual(["draft-unattached-keep"]);
  expect(orphan.deletedObjects()).toEqual(["budget-retained-orphan"]);

  // 2. Deferred Delete all: a chat with an active subagent is handed off to
  // deleteChatForBackendBatch; once the subagent finishes and that final chat is
  // deleted, the resumed sweep removes the orphaned attached file.
  const deferred = await savedChat();
  const deferredOrphan = await deferred.upload(
    "deferred-delete-all-orphan",
    undefined,
    { legacy: true },
  );
  await deferred.ctx.db.patch(deferredOrphan, { is_attached: true });
  await deferred.upload("deferred-draft-keep");
  const subagentDocId = await deferred.ctx.db.insert("subagent_runs", {
    subagent_id: "sa-active-1",
    chat_id: "original",
    user_id: OWNER,
    status: "running",
  });

  // Start Delete all: defers `original` to deleteChatForBackendBatch with resumeDeleteAllSweep: true.
  await runDeleteAllChatsToCompletion(deferred);
  // While the deferred chat still exists, the orphan sweep has not removed its files yet.
  expect(deferred.tables.chats.map((c: any) => c.id)).toEqual(["original"]);
  expect(deferred.fileNames()).toEqual([
    "deferred-delete-all-orphan",
    "deferred-draft-keep",
  ]);

  // Subagent settles, then drain the deferred deleteChatForBackendBatch + resumed deleteAllChatsBatch.
  await deferred.ctx.db.patch(subagentDocId, { status: "completed" });
  const deferredCall = deferred.ctx.scheduler.runAfter.mock.calls.find(
    ([, ref]) => ref === "chats.deleteChatForBackendBatch",
  );
  expect(deferredCall).toBeDefined();
  let processed = deferred.ctx.scheduler.runAfter.mock.calls.length;
  await run(deleteChatForBackendBatch, deferred.ctx, deferredCall![2]);
  for (let guard = 0; guard < 20; guard += 1) {
    const calls = deferred.ctx.scheduler.runAfter.mock.calls;
    const pending = calls.slice(processed);
    processed = calls.length;
    const nextBatch = pending.filter(
      ([, ref]) =>
        ref === "chats.deleteChatForBackendBatch" ||
        ref === "chats.deleteAllChatsBatch",
    );
    if (nextBatch.length === 0) break;
    for (const [, ref, args] of nextBatch) {
      await run(
        ref === "chats.deleteChatForBackendBatch"
          ? deleteChatForBackendBatch
          : deleteAllChatsBatch,
        deferred.ctx,
        args,
      );
    }
  }

  expect(deferred.tables.chats).toEqual([]);
  expect(deferred.tables.messages).toEqual([]);
  expect(deferred.fileNames()).toEqual(["deferred-draft-keep"]);
  expect(deferred.deletedObjects()).toEqual(["deferred-delete-all-orphan"]);
});

/** Run every Delete all job queued since `processed`, one wave at a time. */
async function drainDeleteAll(
  chat: Awaited<ReturnType<typeof savedChat>>,
  processed: number,
  waves = 30,
) {
  const jobs: Record<string, unknown> = {
    "chats.deleteChatForBackendBatch": deleteChatForBackendBatch,
    "chats.deleteAllChatsBatch": deleteAllChatsBatch,
  };
  for (let wave = 0; wave < waves; wave += 1) {
    const calls = chat.ctx.scheduler.runAfter.mock.calls;
    const pending = calls.slice(processed).filter(([, ref]) => ref in jobs);
    processed = calls.length;
    if (pending.length === 0) return;
    for (const [, ref, args] of pending) await run(jobs[ref], chat.ctx, args);
  }
}

it("still sweeps leftover files when the chat that waited on a subagent finishes before the others", async () => {
  const chat = await savedChat();
  const leftover = await chat.upload("leftover", undefined, { legacy: true });
  await chat.ctx.db.patch(leftover, { is_attached: true });
  await chat.upload("draft");
  // "original" is picked first and waits on its subagent; "slower" is deleted
  // after "original" has already finished on its own.
  const subagent = await chat.ctx.db.insert("subagent_runs", {
    subagent_id: "sa-1",
    chat_id: "original",
    user_id: OWNER,
    status: "running",
  });
  await chat.ctx.db.insert("chats", {
    id: "slower",
    title: "Slower",
    user_id: OWNER,
    update_time: 2,
  });

  await run(deleteAllChats, chat.ctx, {});
  const calls = chat.ctx.scheduler.runAfter.mock.calls;
  let deferred: any;
  let resume: any;
  for (let i = 0; i < calls.length && !(deferred && resume); i += 1) {
    const [, ref, args] = calls[i];
    if (ref === "chats.deleteChatForBackendBatch") deferred = args;
    else if (ref === "chats.deleteAllChatsBatch") {
      if (args.skipChatIds) resume = args;
      else await run(deleteAllChatsBatch, chat.ctx, args);
    }
  }
  expect(resume.skipChatIds).toEqual(["original"]);

  await chat.ctx.db.patch(subagent, { status: "completed" });
  await run(deleteChatForBackendBatch, chat.ctx, deferred);
  expect(chat.tables.chats.map((c: any) => c.id)).toEqual(["slower"]);

  const processed = calls.length;
  await run(deleteAllChatsBatch, chat.ctx, resume);
  await drainDeleteAll(chat, processed);

  expect(chat.tables.chats).toEqual([]);
  expect(chat.fileNames()).toEqual(["draft"]);
  expect(chat.deletedObjects()).toEqual(["leftover"]);
});

it.each([
  ["resumes after a chat that waited on a subagent", 1],
  ["continues over more files than one batch reads", 20],
])(
  "keeps a chat started while the Delete all file sweep %s",
  async (_, drafts) => {
    const chat = await savedChat();
    for (let i = 0; i < drafts; i += 1) await chat.upload(`draft-${i}`);
    const startNewChat = () =>
      chat.ctx.db.insert("chats", {
        id: "new",
        title: "New",
        user_id: OWNER,
        update_time: Date.now(),
      });
    if (drafts === 1) {
      await run(deleteChatForBackendBatch, chat.ctx, {
        chatId: "original",
        userId: OWNER,
        resumeDeleteAllSweep: true,
      });
    } else {
      await chat.ctx.db.delete(chat.tables.chats[0]._id);
      await run(deleteAllChatsBatch, chat.ctx, { userId: OWNER });
    }
    expect(chat.tables.chats).toEqual([]);
    await startNewChat();

    await drainDeleteAll(chat, 0);
    expect(chat.tables.chats.map((c: any) => c.id)).toEqual(["new"]);
    expect(chat.fileNames()).toHaveLength(drafts);
  },
);

it("keeps a legacy file when deleting a branch whose copied-from message was deleted before release", async () => {
  // 1. Pre-release broken chain: original M0 -> [M1 deleted before release] -> M2.
  // Deleting M2 must NOT delete the file because M0 still uses it.
  const chat = await savedChat();
  const legacyFile = await chat.upload("pre-release-broken-chain", undefined, {
    legacy: true,
  });
  await chat.ctx.db.patch(legacyFile, { is_attached: true });
  await chat.ctx.db.insert("messages", {
    id: "orig-m0",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "original still uses file" }],
    file_ids: [legacyFile],
    update_time: 1,
  });
  await chat.ctx.db.insert("chats", {
    id: "branch-2",
    title: "Branch 2",
    user_id: OWNER,
    update_time: 3,
  });
  await chat.ctx.db.insert("messages", {
    id: "branch-m2",
    chat_id: "branch-2",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "copied from pre-release deleted M1" }],
    file_ids: [legacyFile],
    source_message_id: "missing-pre-release-m1",
    update_time: 3,
  });

  await run(deleteChat, chat.ctx, { chatId: "branch-2" });
  expect(chat.fileNames()).toEqual(["pre-release-broken-chain"]);
  expect(chat.deletedObjects()).toEqual([]);
  await expect(chat.downloads("original")).resolves.toEqual([
    "pre-release-broken-chain",
  ]);

  // Deleting original afterward removes the file cleanly.
  await run(deleteChat, chat.ctx, { chatId: "original" });
  expect(chat.fileNames()).toEqual([]);
  expect(chat.deletedObjects()).toEqual(["pre-release-broken-chain"]);

  // 2. Compound case: M0 -> [M1 deleted pre-release] -> M2 AND M0 -> M3.
  // Even after M0 is deleted post-release (recording legacy_deleted_root_message_id = M0),
  // deleting M2 (pointing to missing M1 !== M0) still preserves the file for M3.
  const compound = await savedChat();
  const compoundFile = await compound.upload(
    "pre-release-broken-with-sibling",
    undefined,
    { legacy: true },
  );
  await compound.ctx.db.patch(compoundFile, { is_attached: true });
  await compound.ctx.db.insert("messages", {
    id: "cmp-m0",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "orig" }],
    file_ids: [compoundFile],
    update_time: 1,
  });
  await compound.ctx.db.insert("chats", {
    id: "cmp-b2",
    title: "Branch 2",
    user_id: OWNER,
    update_time: 2,
  });
  await compound.ctx.db.insert("messages", {
    id: "cmp-m2",
    chat_id: "cmp-b2",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "detached pre-release grandchild" }],
    file_ids: [compoundFile],
    source_message_id: "cmp-missing-m1",
    update_time: 2,
  });
  await compound.ctx.db.insert("chats", {
    id: "cmp-b3",
    title: "Branch 3",
    user_id: OWNER,
    update_time: 3,
  });
  await compound.ctx.db.insert("messages", {
    id: "cmp-m3",
    chat_id: "cmp-b3",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "sibling under M0" }],
    file_ids: [compoundFile],
    source_message_id: "cmp-m0",
    update_time: 3,
  });

  await run(deleteChat, compound.ctx, { chatId: "original" });
  expect(
    (await compound.ctx.db.get(compoundFile))?.legacy_deleted_root_message_id,
  ).toBe("cmp-m0");
  await run(deleteChat, compound.ctx, { chatId: "cmp-b2" });
  expect(compound.fileNames()).toEqual(["pre-release-broken-with-sibling"]);
  expect(compound.deletedObjects()).toEqual([]);

  // Deleting the final linked sibling M3 (pointing to cmp-m0) now cleans up the file.
  await run(deleteChat, compound.ctx, { chatId: "cmp-b3" });
  expect(compound.fileNames()).toEqual([]);
  expect(compound.deletedObjects()).toEqual([
    "pre-release-broken-with-sibling",
  ]);

  // 3. Legacy file branched AFTER release (has message_file_refs): deleting original
  // first records legacy_deleted_root_message_id, so deleting the branch cleans it up.
  const postBranch = await savedChat();
  const postBranchFile = await postBranch.upload(
    "legacy-branched-after-release",
    undefined,
    { legacy: true },
  );
  await postBranch.ctx.db.patch(postBranchFile, { is_attached: true });
  await postBranch.ctx.db.insert("messages", {
    id: "pb-m0",
    chat_id: "original",
    user_id: OWNER,
    role: "assistant",
    parts: [{ type: "text", text: "orig" }],
    file_ids: [postBranchFile],
    update_time: 1,
  });
  const pbBranchId = await run(branchChat, postBranch.ctx, {
    messageId: "pb-m0",
  });
  await run(deleteChat, postBranch.ctx, { chatId: "original" });
  expect(postBranch.fileNames()).toEqual(["legacy-branched-after-release"]);
  await run(deleteChat, postBranch.ctx, { chatId: pbBranchId });
  expect(postBranch.fileNames()).toEqual([]);
  expect(postBranch.deletedObjects()).toEqual([
    "legacy-branched-after-release",
  ]);
});

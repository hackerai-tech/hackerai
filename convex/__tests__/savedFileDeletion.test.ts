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

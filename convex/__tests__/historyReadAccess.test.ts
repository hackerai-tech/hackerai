// Saved content reads for a signed-in user all stop when chat history access
// is blocked. The guard and the reads run for real against stored rows.
jest.mock("../lib/serviceFunctions", () => {
  const passthrough = (config: unknown) => config;
  return {
    action: passthrough,
    internalAction: passthrough,
    internalMutation: passthrough,
    internalQuery: passthrough,
    mutation: passthrough,
    query: passthrough,
  };
});
jest.mock("../lib/utils", () => ({ validateServiceKey: () => undefined }));
jest.mock("../fileAggregate", () => ({ fileCountAggregate: {} }));
jest.mock("../fileActions", () => ({}));
jest.mock("@upstash/redis", () => ({ Redis: jest.fn() }));
jest.mock("../s3Utils", () => ({
  getStoredS3Location: () => undefined,
  generateS3DownloadUrl: async (key: string) => `https://files.test/${key}`,
}));
jest.mock("../_generated/api", () => ({
  internal: {
    fileStorage: { getFileById: "getFileById", getFilesByIds: "getFilesByIds" },
  },
}));

import { database } from "../../__mocks__/abuse-database";
import * as browserHandoffs from "../browserHandoffs";
import * as fileStorage from "../fileStorage";
import * as notes from "../notes";
import * as s3Actions from "../s3Actions";
import * as subagents from "../subagents";

const USER = "user-1";
const SESSION = "a".repeat(32);
const page = { numItems: 10, cursor: null };
const call = (fn: unknown, ctx: unknown, args: unknown) =>
  (
    fn as { handler: (ctx: unknown, args: unknown) => Promise<unknown> }
  ).handler(ctx, args);

async function seed() {
  const { db } = database();
  const ctx = {
    db,
    auth: { getUserIdentity: async () => ({ subject: USER }) },
    runQuery: (name: "getFileById" | "getFilesByIds", args: unknown) =>
      call(fileStorage[name], ctx, args),
  };
  const fileId = await db.insert("files", {
    user_id: USER,
    name: "notes.txt",
    media_type: "text/plain",
    content: "saved text",
    s3_key: "notes.txt",
    file_token_size: 2,
  });
  await db.insert("notes", {
    user_id: USER,
    note_id: "note-1",
    title: "Saved note",
  });
  await db.insert("chats", {
    id: "chat-1",
    user_id: USER,
    active_trigger_run_id: "run-1",
  });
  await db.insert("subagent_runs", {
    subagent_id: "child-1",
    user_id: USER,
    parent_message_id: "message-1",
    name: "Saved child",
    status: "completed",
  });
  await db.insert("subagent_messages", {
    subagent_id: "child-1",
    parts: [],
  });
  await db.insert("browser_handoffs", {
    session_id: SESSION,
    user_id: USER,
    chat_id: "chat-1",
    run_id: "run-1",
    agent_id: "parent",
    state: "agent",
    expires_at: Date.now() + 60_000,
  });
  const suspend = (category: string) =>
    db.insert("user_suspensions", {
      user_id: USER,
      status: "active",
      category,
      created_at: 1,
    });
  return { ctx, fileId, suspend };
}

let seeded: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => {
  seeded = await seed();
});

const session = { serviceKey: "key", userId: USER, sessionId: SESSION };
const child = { subagentId: "child-1" };
const reads: [
  name: string,
  read: () => Promise<unknown>,
  allowed: unknown,
  blocked: unknown,
][] = [
  [
    "draft attachment text",
    () =>
      call(fileStorage.getTextFileContentForCurrentUser, seeded.ctx, {
        fileIds: [seeded.fileId],
      }),
    [expect.objectContaining({ content: "saved text" })],
    [null],
  ],
  [
    "one file link",
    () =>
      call(s3Actions.getFileUrlAction, seeded.ctx, { fileId: seeded.fileId }),
    "https://files.test/notes.txt",
    null,
  ],
  [
    "a batch of file links",
    () =>
      call(s3Actions.getFileUrlsBatchAction, seeded.ctx, {
        fileIds: [seeded.fileId],
      }),
    { "files-1": "https://files.test/notes.txt" },
    {},
  ],
  [
    "notes",
    () =>
      call(notes.getUserNotesPaginated, seeded.ctx, { paginationOpts: page }),
    expect.objectContaining({
      page: [expect.objectContaining({ title: "Saved note" })],
    }),
    { page: [], isDone: true, continueCursor: "" },
  ],
  [
    "subagents of a message",
    () =>
      call(subagents.listForParentMessage, seeded.ctx, {
        parentMessageId: "message-1",
      }),
    [expect.objectContaining({ subagent_id: "child-1" })],
    [],
  ],
  [
    "a subagent",
    () => call(subagents.getOwned, seeded.ctx, child),
    expect.objectContaining({ subagent_id: "child-1" }),
    null,
  ],
  [
    "a subagent tab",
    () => call(subagents.getTabSummaryOwned, seeded.ctx, child),
    expect.objectContaining({ title: "Saved child" }),
    null,
  ],
  [
    "subagent messages",
    () => call(subagents.getMessagesOwned, seeded.ctx, child),
    [expect.objectContaining({ parts: [] })],
    [],
  ],
  [
    "paginated subagent messages",
    () =>
      call(subagents.getMessagesOwnedPaginated, seeded.ctx, {
        ...child,
        paginationOpts: page,
      }),
    expect.objectContaining({ page: [expect.anything()] }),
    expect.objectContaining({ page: [], isDone: true }),
  ],
  [
    "the browser session of a chat",
    () =>
      call(browserHandoffs.getForUser, seeded.ctx, {
        chatId: "chat-1",
        agentId: "parent",
      }),
    expect.objectContaining({ sessionId: SESSION }),
    null,
  ],
  [
    "the browser session behind the viewer",
    () =>
      call(browserHandoffs.getForBackend, seeded.ctx, {
        ...session,
        forViewer: true,
      }),
    expect.objectContaining({ sessionId: SESSION }),
    null,
  ],
];

it.each(reads)(
  "returns %s until history access is blocked",
  async (_name, read, allowed, blocked) => {
    expect(await read()).toEqual(allowed);
    // A billing hold leaves history readable.
    await seeded.suspend("dispute_billing_hold");
    expect(await read()).toEqual(allowed);

    await seeded.suspend("security_abuse");
    expect(await read()).toEqual(blocked);
  },
);

it("keeps worker and service reads working while access is blocked", async () => {
  await seeded.suspend("security_abuse");

  expect(
    await call(browserHandoffs.getForBackend, seeded.ctx, session),
  ).toMatchObject({ sessionId: SESSION });
  expect(
    await call(s3Actions.getFileUrlsByFileIdsAction, seeded.ctx, {
      serviceKey: "key",
      userId: USER,
      fileIds: [seeded.fileId],
    }),
  ).toEqual(["https://files.test/notes.txt"]);
});

import { describe, expect, it } from "@jest/globals";
import { ConvexError } from "convex/values";
import {
  projectChatEditSaveRejected,
  readChatEditSaveRequestId,
  projectChatPersistenceCheckRejected,
  readChatPersistenceCheckRequestId,
} from "@/lib/analytics/chat-persistence-check";

const ID = "0123456789abcdef";
/** What ConvexReactClient.query throws for a redacted production failure. */
const REDACTED = `[CONVEX Q(messages:isUserMessagePersisted)] [Request ID: ${ID}] Server Error\n  Called by client`;

describe("readChatPersistenceCheckRequestId", () => {
  it.each([
    ["the redacted SDK failure", REDACTED],
    [
      "an unredacted guard message",
      `[CONVEX Q(messages:isUserMessagePersisted)] [Request ID: ${ID}] Server Error\nUncaught Error: Unauthorized: User not authenticated\n  Called by client`,
    ],
  ])("returns only the request ID of %s", (_, message) => {
    expect(readChatPersistenceCheckRequestId(new Error(message))).toBe(ID);
  });

  it.each<[string, () => unknown]>([
    [
      "another query",
      () =>
        new Error(
          REDACTED.replace("isUserMessagePersisted", "getMessagesByChatId"),
        ),
    ],
    [
      "a mutation of the same name",
      () => new Error(REDACTED.replace("CONVEX Q(", "CONVEX M(")),
    ],
    ["the prefix later in a message", () => new Error(`wrapped: ${REDACTED}`)],
    [
      "an uppercase request ID",
      () => new Error(REDACTED.replace(ID, ID.toUpperCase())),
    ],
    ["a short request ID", () => new Error(REDACTED.replace(ID, ID.slice(1)))],
    [
      "a different failure word",
      () => new Error(REDACTED.replace("Server Error", "Server Errors")),
    ],
    ["an unrelated Error subclass", () => new TypeError(REDACTED)],
    ["a typed ConvexError", () => new ConvexError(REDACTED)],
    [
      "an Error with forwarded data",
      () => Object.assign(new Error(REDACTED), { data: { code: "X" } }),
    ],
    ["a non-Error with the message", () => ({ message: REDACTED })],
    [
      "a message getter",
      () =>
        Object.defineProperty(new Error(), "message", { get: () => REDACTED }),
    ],
    [
      "a throwing proxy",
      () =>
        new Proxy(new Error(REDACTED), {
          getOwnPropertyDescriptor: () => {
            throw new Error("trap");
          },
        }),
    ],
  ])("ignores %s", (_, make) => {
    expect(readChatPersistenceCheckRequestId(make())).toBeNull();
  });
});

describe("projectChatPersistenceCheckRejected", () => {
  const valid = {
    chat_persistence_check_rejected_version: 1,
    caller: "failed_admission",
    convex_request_id: ID,
    request_convex_auth_state: "authenticated",
    convex_auth_state: "loading",
    request_provider_state: "ready",
    provider_state: "token_recovery",
  };
  const project = (properties: Record<string, unknown>) =>
    projectChatPersistenceCheckRejected((key) => properties[key]);

  it("rebuilds only the closed fields", () => {
    expect(
      project({ ...valid, chat_id: "chat-private", message_id: "msg-private" }),
    ).toEqual(valid);
  });

  it.each<[string, Record<string, unknown>]>([
    ["an unknown caller", { caller: "edit" }],
    ["a missing request ID", { convex_request_id: undefined }],
    ["a non-hex request ID", { convex_request_id: "msg-private-12345" }],
    ["an unknown auth state", { convex_auth_state: "signed_in" }],
    ["an unknown provider state", { provider_state: "private" }],
    ["another version", { chat_persistence_check_rejected_version: 2 }],
    ["a malformed build commit", { hackerai_frontend_build_commit: "main" }],
  ])("rejects %s", (_, override) => {
    expect(project({ ...valid, ...override })).toBeNull();
  });
});

describe("edit save diagnostic", () => {
  const failure = REDACTED.replace(
    "Q(messages:isUserMessagePersisted)",
    "M(messages:regenerateWithNewContent)",
  );
  it("binds only a plain mutation failure to the edit, never the admission query", () => {
    const error = new Error(failure);
    expect(readChatEditSaveRequestId(error)).toBe(ID);
    expect(readChatPersistenceCheckRequestId(error)).toBeNull();
    expect(readChatEditSaveRequestId(new Error(REDACTED))).toBeNull();
    expect(readChatEditSaveRequestId(new ConvexError(failure))).toBeNull();
    expect(
      readChatEditSaveRequestId(
        Object.assign(error, { data: { code: "MESSAGE_NOT_EDITABLE" } }),
      ),
    ).toBeNull();
  });

  it("strips draft and query fields and requires its own version and valid states", () => {
    const fields = {
      chat_edit_save_rejected_version: 1,
      convex_request_id: ID,
      request_convex_auth_state: "loading",
      convex_auth_state: "unauthenticated",
      request_provider_state: "token_recovery",
      provider_state: "ready",
    };
    const project = (input: Record<string, unknown>) =>
      projectChatEditSaveRejected((key) => input[key]);
    expect(
      project({
        ...fields,
        caller: "retry",
        chat_id: "private",
        newContent: "private",
      }),
    ).toEqual(fields);
    expect(
      project({
        ...fields,
        chat_edit_save_rejected_version: undefined,
        chat_persistence_check_rejected_version: 1,
      }),
    ).toBeNull();
    expect(project({ ...fields, provider_state: "private" })).toBeNull();
    expect(
      project({ ...fields, convex_request_id: ID.toUpperCase() }),
    ).toBeNull();
  });
});

import { describe, it, expect, beforeEach } from "@jest/globals";
import {
  CONVERSATION_DRAFTS_STORAGE_KEY,
  EMPTY_DRAFT_SNAPSHOT,
  createDraftSnapshot,
  replaceDraftIfCurrent,
  writeConversationDraft,
  clearAllDrafts,
  getDraftAttachmentsById,
  getDraftContentById,
  isDraftGoalModeById,
  setDraftGoalMode,
  removeDraft,
  readOpenSidebarProjectIds,
  readDraftStore,
  readSelectedModel,
  removeDraftAttachments,
  writeSelectedModel,
  clearSelectedModelFromStorage,
  clearSidebarTaskLastVisitedAt,
  hasAuthenticatedBefore,
  hasDraftAttachmentsById,
  markHasAuthenticatedBefore,
  upsertDraft,
  upsertDraftAttachments,
  writeOpenSidebarProjectIds,
  readAgentPermissionMode,
  writeAgentPermissionMode,
  SIDEBAR_OPEN_PROJECT_IDS_STORAGE_KEY,
  SIDEBAR_TASK_LAST_VISITED_AT_STORAGE_PREFIX,
  SIDEBAR_TASK_MANUAL_UNREAD_STORAGE_PREFIX,
  getSidebarTaskLastVisitedAtStorageKey,
  markSidebarTaskVisited,
  markSidebarTaskUnread,
  readSidebarTaskManualUnread,
  parseSidebarTaskLastVisitedAt,
  readSidebarTaskLastVisitedAt,
  subscribeSidebarTaskLastVisitedAt,
  AGENT_PERMISSION_MODE_STORAGE_KEY,
  CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY,
  clearAllChatComputerSidebarStates,
  hasOpenChatComputerSidebarState,
  readChatComputerSidebarState,
  removeChatComputerSidebarState,
  writeChatComputerSidebarState,
} from "../client-storage";

const STORAGE_KEY = "selected_model";
const LEGACY_ASK_KEY = `${STORAGE_KEY}_ask`;
const LEGACY_AGENT_KEY = `${STORAGE_KEY}_agent`;

describe("client-storage selected model", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  describe("readSelectedModel", () => {
    it("returns null when nothing is stored", () => {
      expect(readSelectedModel()).toBeNull();
    });

    it("returns the value stored under the unified key", () => {
      window.localStorage.setItem(STORAGE_KEY, "hackerai-pro");
      expect(readSelectedModel()).toBe("hackerai-pro");
    });

    it("rejects invalid stored values", () => {
      window.localStorage.setItem(STORAGE_KEY, "not-a-real-model");
      expect(readSelectedModel()).toBeNull();
    });

    it("migrates legacy underlying-model ids to HackerAI tiers", () => {
      window.localStorage.setItem(STORAGE_KEY, "opus-4.6");
      expect(readSelectedModel()).toBe("hackerai-max");
      // The migration rewrites the unified key to the tier id.
      expect(window.localStorage.getItem(STORAGE_KEY)).toBe("hackerai-max");
    });

    it("maps legacy gemini-3-flash and kimi-k2.6 both to hackerai-fast", () => {
      window.localStorage.setItem(STORAGE_KEY, "gemini-3-flash");
      expect(readSelectedModel()).toBe("hackerai-fast");

      window.localStorage.setItem(STORAGE_KEY, "kimi-k2.6");
      expect(readSelectedModel()).toBe("hackerai-fast");
    });

    it.each(["hackerai-lite", "hackerai-standard"])(
      "migrates the retired entry tier id %s to hackerai-fast",
      (retiredId) => {
        window.localStorage.setItem(STORAGE_KEY, retiredId);
        expect(readSelectedModel()).toBe("hackerai-fast");
        expect(window.localStorage.getItem(STORAGE_KEY)).toBe("hackerai-fast");
      },
    );

    it("keeps the migrated tier when the store rejects the rewrite", () => {
      window.localStorage.setItem(STORAGE_KEY, "hackerai-standard");
      // A full or blocked store used to turn the saved choice into Auto.
      const setItem = jest
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(() => {
          throw new Error("QuotaExceededError");
        });
      try {
        expect(readSelectedModel()).toBe("hackerai-fast");
      } finally {
        setItem.mockRestore();
      }
    });

    it("migrates removed Grok ids to hackerai-fast", () => {
      window.localStorage.setItem(STORAGE_KEY, "grok-4.1");
      expect(readSelectedModel()).toBe("hackerai-fast");

      window.localStorage.setItem(STORAGE_KEY, "grok-4.3");
      expect(readSelectedModel()).toBe("hackerai-fast");

      window.localStorage.setItem(STORAGE_KEY, "grok-4.5");
      expect(readSelectedModel()).toBe("hackerai-fast");
    });

    it("does not match inherited Object.prototype keys via the legacy map", () => {
      // Without Object.hasOwn, "toString" / "constructor" would resolve to
      // inherited functions, not SelectedModel values.
      window.localStorage.setItem(STORAGE_KEY, "toString");
      expect(readSelectedModel()).toBeNull();

      window.localStorage.setItem(STORAGE_KEY, "constructor");
      expect(readSelectedModel()).toBeNull();

      window.localStorage.setItem(STORAGE_KEY, "hasOwnProperty");
      expect(readSelectedModel()).toBeNull();
    });

    it("migrates from legacy selected_model_ask key when unified key is empty", () => {
      window.localStorage.setItem(LEGACY_ASK_KEY, "opus-4.6");
      window.localStorage.setItem(LEGACY_AGENT_KEY, "sonnet-4.6");

      expect(readSelectedModel()).toBe("hackerai-max");
      expect(window.localStorage.getItem(STORAGE_KEY)).toBe("hackerai-max");
      expect(window.localStorage.getItem(LEGACY_ASK_KEY)).toBeNull();
      expect(window.localStorage.getItem(LEGACY_AGENT_KEY)).toBeNull();
    });

    it("falls back to legacy selected_model_agent key when ask is missing", () => {
      window.localStorage.setItem(LEGACY_AGENT_KEY, "kimi-k2.6");

      expect(readSelectedModel()).toBe("hackerai-fast");
      expect(window.localStorage.getItem(STORAGE_KEY)).toBe("hackerai-fast");
      expect(window.localStorage.getItem(LEGACY_AGENT_KEY)).toBeNull();
    });

    it("ignores legacy keys with unrecognized values and returns null", () => {
      window.localStorage.setItem(LEGACY_ASK_KEY, "totally-fake-model");
      window.localStorage.setItem(LEGACY_AGENT_KEY, "another-bogus-id");

      expect(readSelectedModel()).toBeNull();
      expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    });

    it("does not migrate from legacy keys when unified key is already a tier id", () => {
      window.localStorage.setItem(STORAGE_KEY, "hackerai-pro");
      window.localStorage.setItem(LEGACY_ASK_KEY, "opus-4.6");

      expect(readSelectedModel()).toBe("hackerai-pro");
      // Legacy key is left alone when unified key is valid.
      expect(window.localStorage.getItem(LEGACY_ASK_KEY)).toBe("opus-4.6");
    });
  });

  describe("writeSelectedModel", () => {
    it("persists under the unified key", () => {
      writeSelectedModel("hackerai-max");
      expect(window.localStorage.getItem(STORAGE_KEY)).toBe("hackerai-max");
    });
  });

  describe("clearSelectedModelFromStorage", () => {
    it("removes the unified key and legacy per-mode keys", () => {
      window.localStorage.setItem(STORAGE_KEY, "hackerai-pro");
      window.localStorage.setItem(LEGACY_ASK_KEY, "opus-4.6");
      window.localStorage.setItem(LEGACY_AGENT_KEY, "kimi-k2.6");

      clearSelectedModelFromStorage();

      expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
      expect(window.localStorage.getItem(LEGACY_ASK_KEY)).toBeNull();
      expect(window.localStorage.getItem(LEGACY_AGENT_KEY)).toBeNull();
    });
  });
});

describe("client-storage Agent permission mode", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it.each(["ask_approval", "auto_review", "full_access"] as const)(
    "round trips %s",
    (mode) => {
      writeAgentPermissionMode(mode);
      expect(readAgentPermissionMode()).toBe(mode);
    },
  );

  it("keeps Full access as the fallback for unknown stored values", () => {
    window.localStorage.setItem(
      AGENT_PERMISSION_MODE_STORAGE_KEY,
      "approve_for_me",
    );
    expect(readAgentPermissionMode()).toBe("full_access");
  });
});

describe("client-storage auth marker", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("returns false before the browser has authenticated", () => {
    expect(hasAuthenticatedBefore()).toBe(false);
  });

  it("persists that this browser has authenticated before", () => {
    markHasAuthenticatedBefore();
    expect(hasAuthenticatedBefore()).toBe(true);
  });
});

describe("client-storage sidebar open projects", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("stores only unique, non-empty project ids", () => {
    writeOpenSidebarProjectIds(["project-1", "", "project-2", "project-1"]);

    expect(readOpenSidebarProjectIds()).toEqual(["project-1", "project-2"]);
  });

  it("ignores malformed saved values", () => {
    window.localStorage.setItem(
      SIDEBAR_OPEN_PROJECT_IDS_STORAGE_KEY,
      JSON.stringify(["project-1", null, 2, {}, "project-1"]),
    );

    expect(readOpenSidebarProjectIds()).toEqual(["project-1"]);

    window.localStorage.setItem(
      SIDEBAR_OPEN_PROJECT_IDS_STORAGE_KEY,
      "not-json",
    );
    expect(readOpenSidebarProjectIds()).toEqual([]);
  });

  it("removes storage when every project is closed", () => {
    writeOpenSidebarProjectIds(["project-1"]);
    writeOpenSidebarProjectIds([]);

    expect(
      window.localStorage.getItem(SIDEBAR_OPEN_PROJECT_IDS_STORAGE_KEY),
    ).toBeNull();
  });
});

describe("client-storage sidebar task last-visited times", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearSidebarTaskLastVisitedAt();
  });

  it("persists the latest visit time for a task", () => {
    markSidebarTaskVisited("chat-1", 100);
    markSidebarTaskVisited("chat-1", 90);

    expect(readSidebarTaskLastVisitedAt("chat-1")).toBe(100);
    expect(
      window.localStorage.getItem(
        getSidebarTaskLastVisitedAtStorageKey("chat-1"),
      ),
    ).toBe("100");
  });

  it("rejects malformed, non-finite, and negative saved values", () => {
    expect(parseSidebarTaskLastVisitedAt("100")).toBe(100);
    expect(parseSidebarTaskLastVisitedAt("-1")).toBeUndefined();
    expect(parseSidebarTaskLastVisitedAt("Infinity")).toBeUndefined();
    expect(parseSidebarTaskLastVisitedAt("not-a-number")).toBeUndefined();
    expect(parseSidebarTaskLastVisitedAt(null)).toBeUndefined();
  });

  it("preserves another tab's task record before its storage event arrives", () => {
    const otherTaskKey = getSidebarTaskLastVisitedAtStorageKey("chat-2");
    window.localStorage.setItem(otherTaskKey, "200");

    markSidebarTaskVisited("chat-1", 100);

    expect(window.localStorage.getItem(otherTaskKey)).toBe("200");
    expect(
      window.localStorage.getItem(
        getSidebarTaskLastVisitedAtStorageKey("chat-1"),
      ),
    ).toBe("100");
  });

  it("restores the maximum timestamp when a stale same-task write appears", () => {
    const taskKey = getSidebarTaskLastVisitedAtStorageKey("chat-1");
    markSidebarTaskVisited("chat-1", 200);
    window.localStorage.setItem(taskKey, "100");

    expect(readSidebarTaskLastVisitedAt("chat-1")).toBe(200);
    expect(window.localStorage.getItem(taskKey)).toBe("200");
  });

  it("ignores sessionStorage clear events", () => {
    markSidebarTaskVisited("chat-1", 100);
    const listener = jest.fn();
    const unsubscribe = subscribeSidebarTaskLastVisitedAt("chat-1", listener);

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: null,
        storageArea: window.sessionStorage,
      }),
    );

    const getItemSpy = jest
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("storage unavailable");
      });
    try {
      expect(readSidebarTaskLastVisitedAt("chat-1")).toBe(100);
    } finally {
      getItemSpy.mockRestore();
      unsubscribe();
    }
    expect(listener).not.toHaveBeenCalled();
  });

  it("keeps only the 100 most recently visited task keys", () => {
    for (let index = 0; index <= 100; index += 1) {
      markSidebarTaskVisited(`chat-${index}`, index);
    }

    const taskKeys = Array.from(
      { length: window.localStorage.length },
      (_, index) => window.localStorage.key(index),
    ).filter((key) =>
      key?.startsWith(SIDEBAR_TASK_LAST_VISITED_AT_STORAGE_PREFIX),
    );
    expect(taskKeys).toHaveLength(100);
    expect(
      window.localStorage.getItem(
        getSidebarTaskLastVisitedAtStorageKey("chat-0"),
      ),
    ).toBeNull();
    expect(
      window.localStorage.getItem(
        getSidebarTaskLastVisitedAtStorageKey("chat-100"),
      ),
    ).toBe("100");
  });

  it("clears all persisted visit times", () => {
    markSidebarTaskVisited("chat-1", 100);
    clearSidebarTaskLastVisitedAt();

    expect(readSidebarTaskLastVisitedAt("chat-1")).toBeUndefined();
    expect(
      window.localStorage.getItem(
        getSidebarTaskLastVisitedAtStorageKey("chat-1"),
      ),
    ).toBeNull();
  });

  it("does not restore a manual unread marker from a stale storage event", () => {
    const taskId = "chat-manual";
    const key = `${SIDEBAR_TASK_MANUAL_UNREAD_STORAGE_PREFIX}${encodeURIComponent(taskId)}`;
    markSidebarTaskUnread(taskId);
    const unsubscribe = subscribeSidebarTaskLastVisitedAt(taskId, jest.fn());
    window.localStorage.removeItem(key);

    window.dispatchEvent(
      new StorageEvent("storage", {
        key,
        newValue: String(Date.now()),
        storageArea: window.localStorage,
      }),
    );

    expect(readSidebarTaskManualUnread(taskId)).toBe(false);
    unsubscribe();
  });

  it("notifies a subscribed task when all sidebar storage is cleared", () => {
    const listener = jest.fn();
    const unsubscribe = subscribeSidebarTaskLastVisitedAt(
      "chat-subscribed",
      listener,
    );

    clearSidebarTaskLastVisitedAt();

    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});

describe("client-storage draft attachments", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("persists generated pasted-text attachments without draft text", () => {
    const timestamp = Date.now();
    const pastedContent = "Original pasted source material";
    upsertDraftAttachments("chat-1", [
      {
        kind: "pasted-text",
        fileId: "file_123",
        name: "pasted-text.txt",
        mediaType: "text/plain",
        size: 512,
        generatedSource: "pasted-text",
        generatedTextAttachmentId: "generated_123",
        tokens: 120,
        timestamp,
        generatedTextContent: pastedContent,
      } as any,
    ]);

    expect(hasDraftAttachmentsById("chat-1")).toBe(true);
    expect(getDraftAttachmentsById("chat-1")).toEqual([
      {
        kind: "pasted-text",
        fileId: "file_123",
        name: "pasted-text.txt",
        mediaType: "text/plain",
        size: 512,
        generatedSource: "pasted-text",
        generatedTextAttachmentId: "generated_123",
        tokens: 120,
        timestamp,
      },
    ]);
    expect(
      window.localStorage.getItem(CONVERSATION_DRAFTS_STORAGE_KEY),
    ).not.toContain(pastedContent);
  });

  it("persists regular S3 draft attachments without draft text", () => {
    const timestamp = Date.now();
    upsertDraftAttachments("chat-1", [
      {
        kind: "file",
        fileId: "file_regular",
        name: "report.pdf",
        mediaType: "application/pdf",
        size: 1024,
        tokens: 42,
        timestamp,
      },
    ]);

    expect(hasDraftAttachmentsById("chat-1")).toBe(true);
    expect(getDraftAttachmentsById("chat-1")).toEqual([
      {
        kind: "file",
        fileId: "file_regular",
        name: "report.pdf",
        mediaType: "application/pdf",
        size: 1024,
        tokens: 42,
        timestamp,
      },
    ]);
  });

  it("persists local generated pasted-text draft metadata without content or source path", () => {
    const timestamp = Date.now();
    const pastedContent = "Sensitive pasted source material";
    const localPath = "/Users/alice/pasted_content.txt";

    upsertDraftAttachments("chat-1", [
      {
        kind: "pasted-text",
        storage: "local-desktop",
        name: "pasted_content.txt",
        mediaType: "text/plain",
        size: 512,
        generatedSource: "pasted-text",
        generatedTextAttachmentId: "generated_123",
        tokens: 0,
        timestamp,
        generatedTextContent: pastedContent,
        localPath,
      } as any,
    ]);

    expect(hasDraftAttachmentsById("chat-1")).toBe(true);
    expect(getDraftAttachmentsById("chat-1")).toEqual([
      {
        kind: "pasted-text",
        storage: "local-desktop",
        name: "pasted_content.txt",
        mediaType: "text/plain",
        size: 512,
        generatedSource: "pasted-text",
        generatedTextAttachmentId: "generated_123",
        tokens: 0,
        timestamp,
      },
    ]);
    const storedDraft = window.localStorage.getItem(
      CONVERSATION_DRAFTS_STORAGE_KEY,
    );
    expect(storedDraft).not.toContain(pastedContent);
    expect(storedDraft).not.toContain(localPath);
  });

  it("preserves draft attachments when text autosave updates content", () => {
    upsertDraftAttachments("chat-1", [
      {
        kind: "pasted-text",
        fileId: "file_123",
        name: "pasted-text.txt",
        mediaType: "text/plain",
        size: 512,
        timestamp: Date.now(),
      },
    ]);

    upsertDraft("chat-1", "follow-up question", 234567);

    expect(getDraftAttachmentsById("chat-1")).toHaveLength(1);
  });

  it("removes an attachment-only draft when attachments are cleared", () => {
    upsertDraftAttachments("chat-1", [
      {
        kind: "pasted-text",
        fileId: "file_123",
        name: "pasted-text.txt",
        mediaType: "text/plain",
        size: 512,
        timestamp: Date.now(),
      },
    ]);

    removeDraftAttachments("chat-1");

    expect(hasDraftAttachmentsById("chat-1")).toBe(false);
  });

  it("does not restore pasted-text attachments older than the orphan file purge window", () => {
    upsertDraftAttachments("chat-1", [
      {
        kind: "pasted-text",
        fileId: "file_123",
        name: "pasted-text.txt",
        mediaType: "text/plain",
        size: 512,
        timestamp: Date.now() - 25 * 60 * 60 * 1000,
      },
    ]);

    expect(getDraftAttachmentsById("chat-1")).toEqual([]);
    expect(hasDraftAttachmentsById("chat-1")).toBe(false);
  });
});

describe("client-storage draft cache", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("reuses the parsed draft store while localStorage is unchanged", () => {
    window.localStorage.setItem(
      CONVERSATION_DRAFTS_STORAGE_KEY,
      JSON.stringify({
        drafts: [{ id: "chat-1", content: "cached", timestamp: 123 }],
      }),
    );

    const parseSpy = jest.spyOn(JSON, "parse");
    const firstRead = readDraftStore();
    const parseCountAfterFirstRead = parseSpy.mock.calls.length;

    expect(readDraftStore()).toBe(firstRead);
    expect(parseSpy).toHaveBeenCalledTimes(parseCountAfterFirstRead);

    window.localStorage.setItem(
      CONVERSATION_DRAFTS_STORAGE_KEY,
      JSON.stringify({
        drafts: [{ id: "chat-2", content: "new value", timestamp: 456 }],
      }),
    );

    expect(readDraftStore()).not.toBe(firstRead);
    expect(parseSpy).toHaveBeenCalledTimes(parseCountAfterFirstRead + 1);
    parseSpy.mockRestore();
  });

  it("keeps the cached snapshot synchronized with writes and clears", () => {
    upsertDraft("chat-1", "saved draft", 123);

    const writtenStore = readDraftStore();
    expect(readDraftStore()).toBe(writtenStore);
    expect(writtenStore.drafts).toEqual([
      { id: "chat-1", content: "saved draft", timestamp: 123 },
    ]);

    window.localStorage.clear();

    expect(readDraftStore()).toEqual({ drafts: [] });
    expect(readDraftStore()).not.toBe(writtenStore);
  });

  it("resets the cached snapshot when all drafts are cleared", () => {
    upsertDraft("chat-1", "saved draft", 123);
    const writtenStore = readDraftStore();

    clearAllDrafts();

    expect(readDraftStore()).toEqual({ drafts: [] });
    expect(readDraftStore()).not.toBe(writtenStore);
    expect(
      window.localStorage.getItem(CONVERSATION_DRAFTS_STORAGE_KEY),
    ).toBeNull();
  });
});

describe("goal intent saved with a conversation draft", () => {
  beforeEach(() => window.localStorage.clear());

  it("preserves goal intent across text edits, attachment edits, and empty drafts", () => {
    setDraftGoalMode("chat", true);
    expect(isDraftGoalModeById("chat")).toBe(true);
    upsertDraft("chat", "Original goal");
    upsertDraftAttachments("chat", [
      {
        kind: "file",
        fileId: "file-1",
        name: "notes.txt",
        mediaType: "text/plain",
        size: 4,
        timestamp: Date.now(),
      },
    ]);
    upsertDraft("chat", "Updated goal");
    expect(isDraftGoalModeById("chat")).toBe(true);
    expect(getDraftAttachmentsById("chat")).toHaveLength(1);
    removeDraftAttachments("chat");
    expect(isDraftGoalModeById("chat")).toBe(true);
    expect(getDraftContentById("chat")).toBe("Updated goal");
    upsertDraft("chat", "");
    removeDraftAttachments("chat");
    expect(isDraftGoalModeById("chat")).toBe(true);
    setDraftGoalMode("chat", false);
    expect(readDraftStore().drafts).toEqual([]);
  });

  it("exiting keeps text and attachments; removing or clearing the draft removes its goal intent", () => {
    upsertDraft("chat", "Keep this text");
    upsertDraftAttachments("chat", [
      {
        kind: "file",
        fileId: "file-1",
        name: "notes.txt",
        mediaType: "text/plain",
        size: 4,
        timestamp: Date.now(),
      },
    ]);
    setDraftGoalMode("chat", true);
    setDraftGoalMode("chat", false);
    expect(getDraftContentById("chat")).toBe("Keep this text");
    expect(getDraftAttachmentsById("chat")).toHaveLength(1);
    expect(isDraftGoalModeById("chat")).toBe(false);
    setDraftGoalMode("chat", true);
    removeDraft("chat");
    expect(isDraftGoalModeById("chat")).toBe(false);
    setDraftGoalMode("chat", true);
    clearAllDrafts();
    expect(isDraftGoalModeById("chat")).toBe(false);
  });
});

describe("whole-draft saves shared by tabs", () => {
  beforeEach(() => window.localStorage.clear());

  it("saves every field together and clears only the record a composer saved", () => {
    const file = {
      kind: "file" as const,
      fileId: "file-a",
      name: "a.txt",
      mediaType: "text/plain",
      size: 1,
      timestamp: Date.now(),
    };
    const tabA = writeConversationDraft(
      "chat",
      createDraftSnapshot("Tab A goal", [file], true),
    );
    // Another tab saves its own draft: none of tab A's fields survive.
    const tabB = writeConversationDraft(
      "chat",
      createDraftSnapshot("Tab B text", [], false),
    );
    expect(readDraftStore().drafts).toEqual([
      { id: "chat", content: "Tab B text", timestamp: tabB!.timestamp },
    ]);

    expect(
      replaceDraftIfCurrent("chat", tabA, EMPTY_DRAFT_SNAPSHOT),
    ).toBeUndefined();
    expect(getDraftContentById("chat")).toBe("Tab B text");

    expect(replaceDraftIfCurrent("chat", tabB, EMPTY_DRAFT_SNAPSHOT)).toBe(
      null,
    );
    expect(readDraftStore().drafts).toEqual([]);
  });
});

describe("per-chat Computer sidebar state storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearAllChatComputerSidebarStates();
  });

  it("saves and restores exact per-chat Computer sidebar location and removes only the closed chat", () => {
    writeChatComputerSidebarState(
      "chat-a",
      {
        activeTab: "files",
        activityToolCallId: "tc-2",
        activityIndex: 1,
        filesSource: "workspace",
        workspacePath: "recon/nmap",
        workspaceTree: false,
        workspaceGrid: true,
        capturedTabs: [{ capturedId: "cap-1", name: "report.md" }],
      },
      "user-1",
    );
    writeChatComputerSidebarState(
      "chat-b",
      {
        activeTab: "activity",
        activityToolCallId: "tc-9",
        activityIndex: 4,
      },
      "user-1",
    );

    expect(hasOpenChatComputerSidebarState("chat-a", "user-1")).toBe(true);
    expect(readChatComputerSidebarState("chat-a", "user-1")).toMatchObject({
      open: true,
      activeTab: "files",
      activityToolCallId: "tc-2",
      activityIndex: 1,
      filesSource: "workspace",
      workspacePath: "recon/nmap",
      workspaceTree: false,
      workspaceGrid: true,
      capturedTabs: [{ capturedId: "cap-1", name: "report.md" }],
    });

    removeChatComputerSidebarState("chat-a", "user-1");
    expect(readChatComputerSidebarState("chat-a", "user-1")).toBeUndefined();
    expect(hasOpenChatComputerSidebarState("chat-a", "user-1")).toBe(false);
    expect(readChatComputerSidebarState("chat-b", "user-1")).toMatchObject({
      open: true,
      activeTab: "activity",
      activityToolCallId: "tc-9",
      activityIndex: 4,
    });
  });

  it("retains unsaved navigation in memory when an older snapshot is still on disk", () => {
    writeChatComputerSidebarState("a", { activeTab: "activity" }, "user");
    const write = jest
      .spyOn(Storage.prototype, "setItem")
      .mockImplementationOnce(() => {
        throw new DOMException("Storage full", "QuotaExceededError");
      });
    try {
      writeChatComputerSidebarState("b", { activeTab: "files" }, "user");
      expect(readChatComputerSidebarState("b", "user")?.activeTab).toBe(
        "files",
      );
      expect(readChatComputerSidebarState("a", "user")?.activeTab).toBe(
        "activity",
      );
    } finally {
      write.mockRestore();
    }
  });

  it("bounds both tab lists on disk without dropping an older selected tab", () => {
    const capturedTabs = Array.from({ length: 21 }, (_, index) => ({
      capturedId: String(index),
      name: `file-${index}`,
    }));
    const subagentTabs = capturedTabs.map(({ capturedId }) => ({
      key: capturedId,
      subagentId: capturedId,
      parentMessageId: "parent",
      toolCallId: "tool",
    }));
    writeChatComputerSidebarState("a", {
      activeTab: "captured:0",
      capturedTabs,
      subagentTabs,
    });
    const saved = JSON.parse(
      window.localStorage.getItem(CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY)!,
    ).entries.a;
    expect(saved.capturedTabs).toHaveLength(20);
    expect(saved.capturedTabs).toContainEqual(capturedTabs[0]);
    expect(saved.subagentTabs).toHaveLength(20);
    expect(readChatComputerSidebarState("a")).toEqual(saved);
  });

  it("clears stored sidebar states when another user signs in and ignores prototype keys", () => {
    writeChatComputerSidebarState(
      "chat-1",
      { activeTab: "activity" },
      "user-1",
    );
    expect(readChatComputerSidebarState("toString", "user-1")).toBeUndefined();
    expect(readChatComputerSidebarState("chat-1", "user-2")).toBeUndefined();
    expect(
      window.localStorage.getItem(CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY),
    ).toBeNull();
  });

  it("evicts the oldest entries once the per-chat store exceeds 50 chats", () => {
    let now = 10_000;
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => {
      now += 100;
      return now;
    });
    try {
      for (let i = 0; i < 55; i += 1) {
        writeChatComputerSidebarState(
          `chat-${i}`,
          { activeTab: "activity", activityToolCallId: `tc-${i}` },
          "user-1",
        );
      }
      expect(readChatComputerSidebarState("chat-0", "user-1")).toBeUndefined();
      expect(readChatComputerSidebarState("chat-4", "user-1")).toBeUndefined();
      expect(readChatComputerSidebarState("chat-5", "user-1")).toBeDefined();
      expect(readChatComputerSidebarState("chat-54", "user-1")).toMatchObject({
        activityToolCallId: "tc-54",
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("skips redundant localStorage writes when persisted sidebar fields have not changed", () => {
    const state = {
      activeTab: "activity",
      activityToolCallId: "tc-1",
      activityIndex: 2,
      filesSource: "workspace" as const,
      workspacePath: "src",
      workspaceTree: true,
      workspaceGrid: false,
      capturedTabs: [{ capturedId: "cap-1", name: "report.md" }],
    };
    const setItemSpy = jest.spyOn(Storage.prototype, "setItem");
    try {
      writeChatComputerSidebarState("chat-1", state, "user-1");
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      // Repeated streaming-chunk writes with identical fields must not rewrite localStorage.
      writeChatComputerSidebarState("chat-1", { ...state }, "user-1");
      writeChatComputerSidebarState("chat-1", { ...state }, "user-1");
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      // Actual navigation changes still persist immediately.
      writeChatComputerSidebarState(
        "chat-1",
        { ...state, activityToolCallId: "tc-2", activityIndex: 3 },
        "user-1",
      );
      expect(setItemSpy).toHaveBeenCalledTimes(2);
      expect(readChatComputerSidebarState("chat-1", "user-1")).toMatchObject({
        activityToolCallId: "tc-2",
        activityIndex: 3,
      });
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("retries persistence for an equal write after a transient storage failure", () => {
    const state = {
      activeTab: "files",
      filesSource: "workspace" as const,
      workspacePath: "src",
    };
    const setItemSpy = jest
      .spyOn(Storage.prototype, "setItem")
      .mockImplementationOnce(() => {
        throw new DOMException("Storage full", "QuotaExceededError");
      });
    try {
      writeChatComputerSidebarState("chat-1", state, "user-1");
      expect(
        window.localStorage.getItem(CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY),
      ).toBeNull();
      expect(readChatComputerSidebarState("chat-1", "user-1")).toMatchObject(
        state,
      );

      // Identical write must retry disk persistence once storage is writable.
      writeChatComputerSidebarState("chat-1", { ...state }, "user-1");
      expect(setItemSpy).toHaveBeenCalledTimes(2);
      expect(
        window.localStorage.getItem(CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY),
      ).toContain('"workspacePath":"src"');

      // Once saved, subsequent identical writes skip again.
      writeChatComputerSidebarState("chat-1", { ...state }, "user-1");
      expect(setItemSpy).toHaveBeenCalledTimes(2);
    } finally {
      setItemSpy.mockRestore();
    }
  });
});

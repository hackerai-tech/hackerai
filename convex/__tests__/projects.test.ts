import { beforeEach, describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  internalMutation: jest.fn((config: unknown) => config),
  mutation: jest.fn((config: unknown) => config),
  query: jest.fn((config: unknown) => config),
}));
jest.mock("../_generated/api", () => ({
  internal: {
    projects: { detachProjectTasksBatch: "detachProjectTasksBatch" },
    findings: { syncChatFindingProject: "syncChatFindingProject" },
  },
}));
jest.mock("convex/values", () => ({
  v: {
    id: jest.fn(() => "id"),
    null: jest.fn(() => "null"),
    string: jest.fn(() => "string"),
    number: jest.fn(() => "number"),
    boolean: jest.fn(() => "boolean"),
    optional: jest.fn(() => "optional"),
    object: jest.fn(() => "object"),
    union: jest.fn(() => "union"),
    array: jest.fn(() => "array"),
    literal: jest.fn(() => "literal"),
  },
  ConvexError: class ConvexError extends Error {
    data: unknown;
    constructor(data: { message: string }) {
      super(data.message);
      this.data = data;
    }
  },
}));
jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../lib/sidebarChatAttention", () => ({
  ...(jest.requireActual("../lib/sidebarChatAttention") as Record<
    string,
    unknown
  >),
  getSidebarChatAttention: jest.fn(async (_ctx: unknown, chats: unknown[]) =>
    chats.map(() => ({})),
  ),
}));

const {
  createProject,
  deleteProject,
  detachProjectTasksBatch,
  getProjectThreads,
  listProjects,
  pinProject,
  updateProject,
} = require("../projects") as typeof import("../projects");

const authenticated = {
  getUserIdentity: jest.fn<any>().mockResolvedValue({ subject: "user-1" }),
};

const project = {
  _id: "project-1",
  user_id: "user-1",
  name: "Acme",
  created_at: 1,
  updated_at: 1,
};

describe("projects", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authenticated.getUserIdentity.mockResolvedValue({ subject: "user-1" });
  });

  it("creates a trimmed user-owned project with an explicit folder", async () => {
    const take = jest.fn<any>().mockResolvedValue([]);
    const withIndex = jest.fn<any>().mockReturnValue({ take });
    const insert = jest.fn<any>().mockResolvedValue("project-1");
    const ctx = {
      auth: authenticated,
      db: {
        query: jest.fn<any>().mockReturnValue({ withIndex }),
        insert,
      },
    };

    await expect(
      createProject.handler(ctx as any, {
        name: "  Acme target  ",
        folderPath: "  /Users/hackerai/targets/acme  ",
      }),
    ).resolves.toBe("project-1");

    expect(withIndex).toHaveBeenCalledWith(
      "by_user_and_created",
      expect.any(Function),
    );
    expect(take).toHaveBeenCalledWith(100);
    expect(insert).toHaveBeenCalledWith("projects", {
      user_id: "user-1",
      name: "Acme target",
      folder_path: "/Users/hackerai/targets/acme",
      created_at: expect.any(Number),
      updated_at: expect.any(Number),
    });
  });

  it("enforces the project limit before inserting", async () => {
    const take = jest
      .fn<any>()
      .mockResolvedValue(Array.from({ length: 100 }, (_, index) => index));
    const insert = jest.fn();
    const ctx = {
      auth: authenticated,
      db: {
        query: jest.fn<any>().mockReturnValue({
          withIndex: jest.fn<any>().mockReturnValue({ take }),
        }),
        insert,
      },
    };

    await expect(
      createProject.handler(ctx as any, { name: "One too many" }),
    ).rejects.toThrow("You can have up to 100 projects");
    expect(insert).not.toHaveBeenCalled();
  });

  it("returns pinned projects first and paginates unpinned projects", async () => {
    const pinnedProject = { ...project, pinned_at: 20 };
    const unpinnedProject = { ...project, _id: "project-2", name: "Beta" };
    const pinnedTake = jest.fn<any>().mockResolvedValue([pinnedProject]);
    const pinnedOrder = jest.fn<any>().mockReturnValue({ take: pinnedTake });
    const pinnedFilter = jest.fn<any>().mockReturnValue({ order: pinnedOrder });
    const pinnedGt = jest.fn<any>().mockReturnThis();
    const pinnedEq = jest.fn<any>().mockReturnValue({ gt: pinnedGt });
    const pinnedWithIndex = jest.fn<any>((_name, applyIndex) => {
      applyIndex({ eq: pinnedEq });
      return { filter: pinnedFilter };
    });

    const page = {
      page: [unpinnedProject],
      isDone: true,
      continueCursor: "",
    };
    const paginate = jest.fn<any>().mockResolvedValue(page);
    const unpinnedOrder = jest.fn<any>().mockReturnValue({ paginate });
    const unpinnedFilter = jest
      .fn<any>()
      .mockReturnValue({ order: unpinnedOrder });
    const unpinnedEq = jest.fn<any>().mockReturnThis();
    const unpinnedWithIndex = jest.fn<any>((indexName, applyIndex) => {
      expect(indexName).toBe("by_user_and_created");
      applyIndex({ eq: unpinnedEq });
      return { filter: unpinnedFilter };
    });
    const ctx = {
      auth: authenticated,
      db: {
        query: jest
          .fn<any>()
          .mockReturnValueOnce({ withIndex: pinnedWithIndex })
          .mockReturnValueOnce({ withIndex: unpinnedWithIndex }),
      },
    };

    await expect(
      listProjects.handler(ctx as any, {
        paginationOpts: { cursor: null, numItems: 10 },
      }),
    ).resolves.toEqual({
      ...page,
      page: [pinnedProject, unpinnedProject],
    });
    expect(pinnedTake).toHaveBeenCalledWith(100);
    expect(unpinnedEq).toHaveBeenCalledWith("user_id", "user-1");
    expect(paginate).toHaveBeenCalledWith({ cursor: null, numItems: 10 });
  });

  it("updates and pins an owned project", async () => {
    const patch = jest.fn<any>().mockResolvedValue(undefined);
    const ctx = {
      auth: authenticated,
      db: {
        get: jest.fn<any>().mockResolvedValue(project),
        patch,
      },
    };

    await updateProject.handler(ctx as any, {
      projectId: "project-1" as any,
      name: "  Renamed  ",
    });
    expect(patch).toHaveBeenCalledWith("project-1", {
      name: "Renamed",
      updated_at: expect.any(Number),
    });

    await updateProject.handler(ctx as any, {
      projectId: "project-1" as any,
      name: "Renamed",
      folderPath: "  /Users/hackerai/targets/renamed  ",
    });
    expect(patch).toHaveBeenCalledWith("project-1", {
      name: "Renamed",
      folder_path: "/Users/hackerai/targets/renamed",
      updated_at: expect.any(Number),
    });

    await updateProject.handler(ctx as any, {
      projectId: "project-1" as any,
      name: "Renamed",
      folderPath: null,
    });
    expect(patch).toHaveBeenCalledWith("project-1", {
      name: "Renamed",
      folder_path: undefined,
      updated_at: expect.any(Number),
    });

    await pinProject.handler(ctx as any, {
      projectId: "project-1" as any,
    });
    expect(patch).toHaveBeenCalledWith("project-1", {
      pinned_at: expect.any(Number),
    });
  });

  it("deletes a project while preserving its tasks and their bug bounty reports", async () => {
    const tasks = [
      { _id: "task-1", id: "chat-1" },
      { _id: "task-2", id: "chat-2" },
    ];
    const take = jest.fn<any>().mockResolvedValue(tasks);
    const projectEq = jest.fn<any>().mockReturnThis();
    const withIndex = jest.fn<any>((indexName, applyIndex) => {
      expect(indexName).toBe("by_user_project_and_updated");
      applyIndex({ eq: projectEq });
      return { take };
    });
    const patch = jest.fn<any>().mockResolvedValue(undefined);
    const deleteDocument = jest.fn<any>().mockResolvedValue(undefined);
    const ctx = {
      auth: authenticated,
      db: {
        get: jest
          .fn<any>()
          .mockResolvedValueOnce(project)
          .mockResolvedValueOnce({ ...project, deletion_started_at: 10 }),
        patch,
        delete: deleteDocument,
        query: jest.fn<any>((table) =>
          table === "saved_logins" || table === "notes"
            ? {
                withIndex: jest.fn<any>().mockReturnValue({
                  take: jest.fn<any>().mockResolvedValue([]),
                }),
              }
            : { withIndex },
        ),
      },
      scheduler: { runAfter: jest.fn() },
    };

    await deleteProject.handler(ctx as any, {
      projectId: "project-1" as any,
    });

    expect(patch).toHaveBeenCalledWith("project-1", {
      deletion_started_at: expect.any(Number),
    });
    expect(patch).toHaveBeenCalledWith("task-1", {
      project_id: undefined,
      agent_approval_grants: undefined,
    });
    expect(patch).toHaveBeenCalledWith("task-2", {
      project_id: undefined,
      agent_approval_grants: undefined,
    });
    expect(deleteDocument).toHaveBeenCalledWith("project-1");
    // Tasks are detached, not deleted, so their reports stay with them and
    // go only when the chat itself is deleted.
    expect(deleteDocument).toHaveBeenCalledTimes(1);
    expect(ctx.db.query).not.toHaveBeenCalledWith("finding_bounty_reports");
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "syncChatFindingProject",
      expect.objectContaining({ userId: "user-1", cursor: null }),
    );
    expect(projectEq).toHaveBeenNthCalledWith(1, "user_id", "user-1");
    expect(projectEq).toHaveBeenNthCalledWith(2, "project_id", "project-1");
  });

  it("detaches project-scoped notes in bounded batches before deleting the project", async () => {
    const noteBatch = Array.from({ length: 51 }, (_, idx) => ({
      _id: `note-${idx}`,
      user_id: "user-1",
      project_id: "project-1",
    }));
    const noteEq = jest.fn<any>().mockReturnThis();
    const takeNotes = jest
      .fn<any>()
      .mockResolvedValueOnce(noteBatch)
      .mockResolvedValueOnce([noteBatch[50]]);
    const notesWithIndex = jest.fn<any>((indexName, applyIndex) => {
      expect(indexName).toBe("by_user_and_project_and_target_and_updated");
      applyIndex({ eq: noteEq });
      return {
        take: takeNotes,
      };
    });
    const patch = jest.fn<any>().mockResolvedValue(undefined);
    const deleteDocument = jest.fn<any>().mockResolvedValue(undefined);
    const runAfter = jest.fn<any>().mockResolvedValue(undefined);
    const ctx = {
      auth: authenticated,
      db: {
        get: jest
          .fn<any>()
          .mockResolvedValueOnce(project)
          .mockResolvedValueOnce({ ...project, deletion_started_at: 10 })
          .mockResolvedValueOnce({ ...project, deletion_started_at: 10 }),
        patch,
        delete: deleteDocument,
        query: jest.fn<any>((table) =>
          table === "notes"
            ? { withIndex: notesWithIndex }
            : {
                withIndex: jest.fn<any>().mockReturnValue({
                  take: jest.fn<any>().mockResolvedValue([]),
                }),
              },
        ),
      },
      scheduler: { runAfter },
    };

    await deleteProject.handler(ctx as any, {
      projectId: "project-1" as any,
    });

    expect(noteEq).toHaveBeenNthCalledWith(1, "user_id", "user-1");
    expect(noteEq).toHaveBeenNthCalledWith(2, "project_id", "project-1");
    // Detaches the first 50 notes and reschedules before deleting the project.
    expect(patch).toHaveBeenCalledWith("note-0", { project_id: undefined });
    expect(patch).toHaveBeenCalledWith("note-49", { project_id: undefined });
    expect(patch).not.toHaveBeenCalledWith("note-50", {
      project_id: undefined,
    });
    expect(runAfter).toHaveBeenCalledWith(0, "detachProjectTasksBatch", {
      projectId: "project-1",
      userId: "user-1",
    });
    expect(deleteDocument).not.toHaveBeenCalled();

    // Running the scheduled continuation pass detaches the remaining note and
    // deletes the project document without scheduling another pass.
    runAfter.mockClear();
    await detachProjectTasksBatch.handler(ctx as any, {
      projectId: "project-1" as any,
      userId: "user-1",
    });
    expect(patch).toHaveBeenCalledWith("note-50", { project_id: undefined });
    expect(runAfter).not.toHaveBeenCalled();
    expect(deleteDocument).toHaveBeenCalledWith("project-1");
  });

  it("paginates project tasks with strict sidebar projection without exposing private or bulky chat state", async () => {
    const rawChat = {
      _id: "task-1",
      _creationTime: 1,
      id: "chat-1",
      title: "Project task",
      user_id: "user-1",
      project_id: "project-1",
      update_time: 100,
      active_trigger_run_id: "run-1",
      finish_reason: "stop",
      default_model_slug: "agent",
      sandbox_type: "desktop",
      selected_model: "auto",
      objective_checkpoint: "private checkpoint",
      agent_compaction_tally: {
        total: 2,
        runId: "finished-run",
        runCount: 1,
      },
      next_actions: {
        consumed: false,
        batch: { suggestions: ["Private suggestion"] },
      },
      todos: Array.from({ length: 10 }, (_, idx) => ({
        id: `t-${idx}`,
        content: `Task step ${idx} verifying access control`,
        status: "pending",
      })),
      agent_approval_grants: Array.from({ length: 15 }, (_, idx) => ({
        kind: "terminal_command",
        targetPrefix: `["curl","https://internal.test/${idx}"]`,
        executable: "curl",
        argv: ["curl", `https://internal.test/${idx}`],
      })),
      active_agent_approval_request: {
        approvalId: "appr-1",
        toolCallId: "tool-1",
        detail: "secret command details",
      },
    };
    const paginate = jest.fn<any>().mockResolvedValue({
      page: [rawChat],
      isDone: true,
      continueCursor: "",
    });
    const order = jest.fn<any>().mockReturnValue({ paginate });
    const projectEq = jest.fn<any>().mockReturnThis();
    const withIndex = jest.fn<any>((indexName, applyIndex) => {
      expect(indexName).toBe("by_user_project_and_updated");
      applyIndex({ eq: projectEq });
      return { order };
    });
    const ctx = {
      auth: authenticated,
      db: {
        get: jest.fn<any>().mockResolvedValue(project),
        query: jest.fn<any>().mockReturnValue({ withIndex }),
      },
    };

    const result = await getProjectThreads.handler(ctx as any, {
      projectId: "project-1" as any,
      paginationOpts: { cursor: null, numItems: 5 },
    });

    expect(result).toEqual({
      page: [
        {
          _id: "task-1",
          id: "chat-1",
          title: "Project task",
          project_id: "project-1",
          update_time: 100,
          active_trigger_run_id: "run-1",
        },
      ],
      isDone: true,
      continueCursor: "",
    });
    const rawBytes = Buffer.byteLength(JSON.stringify(rawChat), "utf8");
    const projectedBytes = Buffer.byteLength(
      JSON.stringify(result.page[0]),
      "utf8",
    );
    expect(1 - projectedBytes / rawBytes).toBeGreaterThanOrEqual(0.85);

    expect(projectEq).toHaveBeenNthCalledWith(1, "user_id", "user-1");
    expect(projectEq).toHaveBeenNthCalledWith(2, "project_id", "project-1");
    expect(order).toHaveBeenCalledWith("desc");
    expect(paginate).toHaveBeenCalledWith({ cursor: null, numItems: 5 });
  });

  it("does not expose a renamed source title after sharing is revoked", async () => {
    const page = {
      page: [
        {
          _id: "fork-1",
          id: "fork-1",
          user_id: "user-1",
          title: "My fork",
          branched_from_chat_id: "source-1",
          branched_from_title: "Title when forked",
          project_id: "project-1",
          update_time: 1,
        },
      ],
      isDone: true,
      continueCursor: "",
    };
    const paginate = jest.fn<any>().mockResolvedValue(page);
    const order = jest.fn<any>().mockReturnValue({ paginate });
    const projectWithIndex = jest.fn<any>().mockReturnValue({ order });
    const sourceFirst = jest.fn<any>().mockResolvedValue({
      _id: "source-1",
      id: "source-1",
      user_id: "source-owner",
      title: "Private title after revocation",
      update_time: 2,
    });
    const sourceWithIndex = jest.fn<any>().mockReturnValue({
      first: sourceFirst,
    });
    const ctx = {
      auth: authenticated,
      db: {
        get: jest.fn<any>().mockResolvedValue(project),
        query: jest
          .fn<any>()
          .mockReturnValueOnce({ withIndex: projectWithIndex })
          .mockReturnValueOnce({ withIndex: sourceWithIndex }),
      },
    };

    await expect(
      getProjectThreads.handler(ctx as any, {
        projectId: "project-1" as any,
        paginationOpts: { cursor: null, numItems: 5 },
      }),
    ).resolves.toEqual({
      ...page,
      page: [
        expect.objectContaining({
          branched_from_title: "Title when forked",
        }),
      ],
    });
  });

  it("returns no tasks when the project is not owned by the user", async () => {
    const ctx = {
      auth: authenticated,
      db: {
        get: jest.fn<any>().mockResolvedValue({
          _id: "project-1",
          user_id: "another-user",
        }),
        query: jest.fn(),
      },
    };

    await expect(
      getProjectThreads.handler(ctx as any, {
        projectId: "project-1" as any,
        paginationOpts: { cursor: null, numItems: 5 },
      }),
    ).resolves.toEqual({ page: [], isDone: true, continueCursor: "" });
    expect(ctx.db.query).not.toHaveBeenCalled();
  });
});

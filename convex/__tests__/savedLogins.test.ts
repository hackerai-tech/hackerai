import { beforeEach, describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  internalMutation: jest.fn((config: unknown) => config),
  mutation: jest.fn((config: unknown) => config),
  query: jest.fn((config: unknown) => config),
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn((key: string) => {
    if (key !== "service-key")
      throw new Error("Unauthorized: Invalid service key");
  }),
}));
jest.mock("../_generated/api", () => ({
  internal: {
    projects: { detachProjectTasksBatch: "detachProjectTasksBatch" },
    findings: { syncChatFindingProject: "syncChatFindingProject" },
  },
}));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn(async () => undefined),
}));
jest.mock("../lib/sidebarChatAttention", () => ({
  ...(jest.requireActual("../lib/sidebarChatAttention") as Record<
    string,
    unknown
  >),
  getSidebarChatAttention: jest.fn(async () => []),
}));

const savedLogins =
  require("../savedLogins") as typeof import("../savedLogins");
const { detachProjectTasksBatch } =
  require("../projects") as typeof import("../projects");

type Row = { _id: string; [field: string]: any };

// Index fields, as declared in convex/schema.ts.
const INDEXES: Record<string, string[]> = {
  by_user: ["user_id"],
  by_user_and_scope: ["user_id", "scope"],
  by_user_and_project: ["user_id", "project_id"],
  by_last_used: ["last_used_at", "updated_at"],
  by_user_id: ["user_id"],
  by_user_project_and_updated: ["user_id", "project_id"],
};

// Convex orders undefined before every number; range bounds follow that order.
const compare = (a: unknown, b: unknown) =>
  a === b ? 0 : a === undefined ? -1 : b === undefined ? 1 : a! < b! ? -1 : 1;

/** In-memory tables with Convex index semantics for eq/gte/lt and take. */
function createDb(seed: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = {};
  for (const [table, rows] of Object.entries(seed))
    tables[table] = rows.map((row) => ({ ...row }));
  let nextId = 0;
  const tableOf = (id: string) =>
    Object.keys(tables).find((table) =>
      tables[table].some((row) => row._id === id),
    );
  const db = {
    tables,
    normalizeId: (table: string, id: string) =>
      id.startsWith(`${table}:`) ? id : null,
    get: async (id: string) => {
      const table = tableOf(id);
      return table
        ? (tables[table].find((row) => row._id === id) ?? null)
        : null;
    },
    insert: async (table: string, doc: Record<string, unknown>) => {
      const _id = `${table}:new-${++nextId}`;
      (tables[table] ??= []).push({ _id, ...doc });
      return _id;
    },
    patch: async (id: string, patch: Record<string, unknown>) => {
      const table = tableOf(id)!;
      const row = tables[table].find((candidate) => candidate._id === id)!;
      Object.assign(row, patch);
    },
    delete: async (id: string) => {
      const table = tableOf(id);
      if (table) tables[table] = tables[table].filter((row) => row._id !== id);
    },
    query: (table: string) => ({
      withIndex: (index: string, build: (q: any) => any) => {
        const tests: Array<(row: Row) => boolean> = [];
        const q = {
          eq: (field: string, value: unknown) => {
            tests.push((row) => row[field] === value);
            return q;
          },
          gte: (field: string, value: unknown) => {
            tests.push((row) => compare(row[field], value) >= 0);
            return q;
          },
          lt: (field: string, value: unknown) => {
            tests.push((row) => compare(row[field], value) < 0);
            return q;
          },
        };
        build(q);
        const fields = INDEXES[index];
        if (!fields) throw new Error(`unknown index ${index}`);
        const rows = (tables[table] ?? [])
          .filter((row) => tests.every((test) => test(row)))
          .sort((a, b) => {
            for (const field of fields) {
              const order = compare(a[field], b[field]);
              if (order !== 0) return order;
            }
            return 0;
          });
        return {
          take: async (limit: number) => rows.slice(0, limit),
          first: async () => rows[0] ?? null,
        };
      },
    }),
  };
  return db;
}

const asUser = (subject: string | null) => ({
  getUserIdentity: async () => (subject ? { subject } : null),
});

const PROJECT_A = "projects:a";
const PROJECT_B = "projects:b";
const projects = (): Row[] => [
  {
    _id: PROJECT_A,
    user_id: "user-1",
    name: "A",
    created_at: 1,
    updated_at: 1,
  },
  {
    _id: PROJECT_B,
    user_id: "user-2",
    name: "B",
    created_at: 1,
    updated_at: 1,
  },
];

const ENVELOPE = `v1.k1.${"A".repeat(16)}.${"B".repeat(22)}.${"C".repeat(40)}`;
const createArgs = (overrides: Record<string, unknown> = {}) => ({
  serviceKey: "service-key",
  userId: "user-1",
  scope: "project" as const,
  projectId: PROJECT_A,
  name: "alice",
  accountRole: " attacker ",
  targetOrigin: "https://app.example.test",
  envelope: ENVELOPE,
  keyVersion: "k1",
  ...overrides,
});

const loginRow = (overrides: Record<string, unknown> = {}): Row => ({
  _id: `saved_logins:${Math.random().toString(36).slice(2)}`,
  user_id: "user-1",
  scope: "project",
  project_id: PROJECT_A,
  name: "alice",
  account_role: "attacker",
  target_origin: "https://app.example.test",
  envelope: ENVELOPE,
  key_version: "k1",
  status: "unknown",
  revision: 1,
  created_at: 1,
  updated_at: 1,
  ...overrides,
});

async function create(db: ReturnType<typeof createDb>, overrides = {}) {
  return await savedLogins.createForWorker.handler(
    { db } as any,
    createArgs(overrides) as any,
  );
}

describe("saved logins", () => {
  beforeEach(() => jest.clearAllMocks());

  describe("createForWorker", () => {
    it("stores a project login with trimmed metadata and revision 1", async () => {
      const db = createDb({ projects: projects() });
      const { savedLoginId } = await create(db, {
        checkPath: "/account",
        identityMarker: " alice@example.test ",
        status: "verified",
      });
      expect(db.tables.saved_logins).toEqual([
        expect.objectContaining({
          _id: savedLoginId,
          scope: "project",
          project_id: PROJECT_A,
          account_role: "attacker",
          identity_marker: "alice@example.test",
          check_path: "/account",
          status: "verified",
          last_verified_at: expect.any(Number),
          revision: 1,
        }),
      ]);
    });

    it("rejects a wrong service key before touching data", async () => {
      const db = createDb({ projects: projects() });
      await expect(create(db, { serviceKey: "nope" })).rejects.toThrow(
        "Unauthorized",
      );
      expect(db.tables.saved_logins).toBeUndefined();
    });

    it("refuses another user's project and a project being deleted", async () => {
      const db = createDb({ projects: projects() });
      await expect(create(db, { projectId: PROJECT_B })).rejects.toThrow(
        "Project not found",
      );
      await db.patch(PROJECT_A, { deletion_started_at: 5 });
      await expect(create(db)).rejects.toThrow("Project not found");
      expect(db.tables.saved_logins).toBeUndefined();
    });

    it("requires a project for project scope and none for personal scope", async () => {
      const db = createDb({ projects: projects() });
      await expect(create(db, { projectId: undefined })).rejects.toThrow(
        "Project not found",
      );
      await expect(create(db, { scope: "personal" })).rejects.toThrow(
        "A personal saved login has no project",
      );
      await create(db, { scope: "personal", projectId: undefined });
      expect(db.tables.saved_logins).toEqual([
        expect.not.objectContaining({ project_id: expect.anything() }),
      ]);
    });

    it("refuses a write while account deletion is fenced", async () => {
      const db = createDb({
        projects: projects(),
        user_deletion_fences: [
          { _id: "user_deletion_fences:1", user_id: "user-1" },
        ],
      });
      await expect(create(db)).rejects.toThrow(
        "Account deletion is in progress",
      );
    });

    it("caps each scope at five, independently", async () => {
      const db = createDb({ projects: projects() });
      for (let i = 0; i < 5; i++) await create(db, { name: `p${i}` });
      await expect(create(db, { name: "p5" })).rejects.toThrow(
        "You can save up to 5 logins here",
      );
      for (let i = 0; i < 5; i++)
        await create(db, {
          scope: "personal",
          projectId: undefined,
          name: `p${i}`,
        });
      await expect(
        create(db, { scope: "personal", projectId: undefined, name: "p5" }),
      ).rejects.toThrow("You can save up to 5 logins here");
      expect(db.tables.saved_logins).toHaveLength(10);
    });

    it("refuses a duplicate name in a scope but allows it in another", async () => {
      const db = createDb({ projects: projects() });
      await create(db);
      await expect(create(db)).rejects.toThrow(
        "A saved login with this name already exists",
      );
      await create(db, { scope: "personal", projectId: undefined });
      expect(db.tables.saved_logins).toHaveLength(2);
    });

    it.each([
      ["untrimmed", " alice"],
      ["empty", ""],
      ["control character", "ali\nce"],
      ["too long", "a".repeat(61)],
    ])(
      "refuses a %s name, which the AAD binds exactly",
      async (_label, name) => {
        const db = createDb({ projects: projects() });
        await expect(create(db, { name })).rejects.toThrow(
          "Saved login name is invalid",
        );
      },
    );

    it.each([
      ["a path", "https://app.example.test/login"],
      ["a non-http scheme", "ftp://app.example.test"],
      ["a trailing slash", "https://app.example.test/"],
      ["not a URL", "app.example.test"],
    ])("refuses a target origin with %s", async (_label, targetOrigin) => {
      const db = createDb({ projects: projects() });
      await expect(create(db, { targetOrigin })).rejects.toThrow(
        "Target origin must be an http(s) origin",
      );
    });

    it.each([
      ["account"],
      ["//evil.test/account"],
      ["/\\evil.test/account"],
      ["/a\nb"],
    ])("refuses the check path %j", async (checkPath) => {
      const db = createDb({ projects: projects() });
      await expect(create(db, { checkPath })).rejects.toThrow(
        "Check path must be a path on the target origin",
      );
    });

    it.each([
      ["plaintext JSON", '{"cookies":[]}'],
      ["a missing segment", `v1.k1.${"A".repeat(16)}.${"B".repeat(22)}`],
      ["an extra segment", `${ENVELOPE}.x`],
      ["another version", ENVELOPE.replace(/^v1/, "v2")],
      ["a short IV", ENVELOPE.replace("A".repeat(16), "A".repeat(15))],
      ["a short tag", ENVELOPE.replace("B".repeat(22), "B".repeat(21))],
      ["padding", `${ENVELOPE}=`],
      [
        "a ciphertext over the cap",
        `v1.k1.${"A".repeat(16)}.${"B".repeat(22)}.${"C".repeat(87_382 + 1)}`,
      ],
    ])("refuses an envelope with %s", async (_label, envelope) => {
      const db = createDb({ projects: projects() });
      await expect(create(db, { envelope })).rejects.toThrow(
        "Saved login envelope is invalid",
      );
    });

    it("refuses an envelope whose key id differs from keyVersion", async () => {
      const db = createDb({ projects: projects() });
      await expect(create(db, { keyVersion: "k2" })).rejects.toThrow(
        "Saved login envelope is invalid",
      );
    });
  });

  describe("list", () => {
    it("requires a signed-in user", async () => {
      await expect(
        savedLogins.list.handler(
          { db: createDb(), auth: asUser(null) } as any,
          {},
        ),
      ).rejects.toThrow("Not authenticated");
    });

    it("returns metadata only, never the envelope or key version", async () => {
      const db = createDb({
        projects: projects(),
        saved_logins: [
          loginRow({ check_path: "/me", identity_marker: "alice" }),
        ],
      });
      const rows = await savedLogins.list.handler(
        { db, auth: asUser("user-1") } as any,
        { projectId: PROJECT_A as any },
      );
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0]).sort()).toEqual(
        [
          "_id",
          "account_role",
          "created_at",
          "name",
          "project_id",
          "revision",
          "scope",
          "status",
          "target_origin",
          "updated_at",
        ].sort(),
      );
      expect(JSON.stringify(rows)).not.toContain(ENVELOPE);
    });

    it("keeps scopes apart and hides other users' projects", async () => {
      const db = createDb({
        projects: projects(),
        saved_logins: [
          loginRow({ name: "project-login" }),
          loginRow({
            name: "personal-login",
            scope: "personal",
            project_id: undefined,
          }),
          loginRow({
            name: "other-user",
            user_id: "user-2",
            project_id: PROJECT_B,
          }),
          loginRow({
            name: "other-personal",
            user_id: "user-2",
            scope: "personal",
            project_id: undefined,
          }),
        ],
      });
      const ctx = { db, auth: asUser("user-1") } as any;
      const names = async (args: Record<string, unknown>) =>
        (await savedLogins.list.handler(ctx, args as any)).map(
          (row) => row.name,
        );
      await expect(names({ projectId: PROJECT_A })).resolves.toEqual([
        "project-login",
      ]);
      await expect(names({})).resolves.toEqual(["personal-login"]);
      await expect(names({ projectId: PROJECT_B })).resolves.toEqual([]);
    });
  });

  describe("remove", () => {
    it("deletes the owner's row at the current revision", async () => {
      const row = loginRow();
      const db = createDb({ saved_logins: [row] });
      await savedLogins.remove.handler({ db, auth: asUser("user-1") } as any, {
        savedLoginId: row._id as any,
        revision: 1,
      });
      expect(db.tables.saved_logins).toEqual([]);
    });

    it("refuses a stale revision and keeps the row", async () => {
      const row = loginRow({ revision: 3 });
      const db = createDb({ saved_logins: [row] });
      await expect(
        savedLogins.remove.handler({ db, auth: asUser("user-1") } as any, {
          savedLoginId: row._id as any,
          revision: 2,
        }),
      ).rejects.toThrow("This saved login changed");
      expect(db.tables.saved_logins).toHaveLength(1);
    });

    it("answers not found to another user and to signed-out callers", async () => {
      const row = loginRow();
      const db = createDb({ saved_logins: [row] });
      await expect(
        savedLogins.remove.handler({ db, auth: asUser("user-2") } as any, {
          savedLoginId: row._id as any,
          revision: 1,
        }),
      ).rejects.toThrow("Saved login not found");
      await expect(
        savedLogins.remove.handler({ db, auth: asUser(null) } as any, {
          savedLoginId: row._id as any,
          revision: 1,
        }),
      ).rejects.toThrow("Not authenticated");
      expect(db.tables.saved_logins).toHaveLength(1);
    });
  });

  describe("getForWorker", () => {
    const setup = () => {
      const project = loginRow({ _id: "saved_logins:project" });
      const personal = loginRow({
        _id: "saved_logins:personal",
        scope: "personal",
        project_id: undefined,
      });
      return createDb({
        projects: projects(),
        saved_logins: [project, personal],
      });
    };
    const get = (
      db: ReturnType<typeof createDb>,
      args: Record<string, unknown>,
    ) =>
      savedLogins.getForWorker.handler(
        { db } as any,
        {
          serviceKey: "service-key",
          userId: "user-1",
          ...args,
        } as any,
      );

    it("returns one row with its envelope for the matching scope", async () => {
      const db = setup();
      await expect(
        get(db, { savedLoginId: "saved_logins:project", projectId: PROJECT_A }),
      ).resolves.toMatchObject({ name: "alice", envelope: ENVELOPE });
      await expect(
        get(db, { savedLoginId: "saved_logins:personal" }),
      ).resolves.toMatchObject({ scope: "personal", envelope: ENVELOPE });
    });

    it("returns nothing across users, scopes, projects or a deleting project", async () => {
      const db = setup();
      await expect(
        get(db, {
          userId: "user-2",
          savedLoginId: "saved_logins:project",
          projectId: PROJECT_A,
        }),
      ).resolves.toBeNull();
      await expect(
        get(db, { savedLoginId: "saved_logins:project" }),
      ).resolves.toBeNull();
      await expect(
        get(db, {
          savedLoginId: "saved_logins:personal",
          projectId: PROJECT_A,
        }),
      ).resolves.toBeNull();
      await expect(
        get(db, { savedLoginId: "saved_logins:project", projectId: PROJECT_B }),
      ).resolves.toBeNull();
      await expect(get(db, { savedLoginId: "not-an-id" })).resolves.toBeNull();
      await db.patch(PROJECT_A, { deletion_started_at: 5 });
      await expect(
        get(db, { savedLoginId: "saved_logins:project", projectId: PROJECT_A }),
      ).resolves.toBeNull();
    });

    it("rejects a wrong service key", async () => {
      await expect(
        get(setup(), {
          serviceKey: "nope",
          savedLoginId: "saved_logins:project",
        }),
      ).rejects.toThrow("Unauthorized");
    });
  });

  describe("project deletion", () => {
    it("deletes the project's saved logins in batches before the project row", async () => {
      const own = Array.from({ length: 120 }, (_, i) =>
        loginRow({ _id: `saved_logins:own-${i}`, name: `n${i}` }),
      );
      const kept = [
        loginRow({
          _id: "saved_logins:personal",
          scope: "personal",
          project_id: undefined,
        }),
        loginRow({
          _id: "saved_logins:other",
          user_id: "user-2",
          project_id: PROJECT_B,
        }),
      ];
      const db = createDb({
        projects: [{ ...projects()[0], deletion_started_at: 5 }, projects()[1]],
        saved_logins: [...own, ...kept],
        chats: [],
      });
      const scheduler = { runAfter: jest.fn(async () => undefined) };
      const pass = () =>
        detachProjectTasksBatch.handler({ db, scheduler } as any, {
          projectId: PROJECT_A as any,
          userId: "user-1",
        });

      await pass();
      expect(db.tables.saved_logins).toHaveLength(70 + kept.length);
      expect(await db.get(PROJECT_A)).not.toBeNull();
      expect(scheduler.runAfter).toHaveBeenLastCalledWith(
        0,
        "detachProjectTasksBatch",
        { projectId: PROJECT_A, userId: "user-1" },
      );
      await pass();
      expect(db.tables.saved_logins).toHaveLength(20 + kept.length);
      await pass();
      expect(db.tables.saved_logins.map((row) => row._id)).toEqual(
        kept.map((row) => row._id),
      );
      expect(await db.get(PROJECT_A)).toBeNull();
      expect(scheduler.runAfter).toHaveBeenCalledTimes(2);

      // A repeated pass after completion is a no-op.
      await pass();
      expect(db.tables.saved_logins).toHaveLength(kept.length);
      expect(scheduler.runAfter).toHaveBeenCalledTimes(2);
    });
  });

  describe("purgeStale", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const now = 1_000 * DAY;
    const cutoff = now - savedLogins.SAVED_LOGIN_STALE_TTL_MS;

    it("deletes only rows unused since the cutoff, by last use or else by update", async () => {
      const db = createDb({
        saved_logins: [
          loginRow({
            _id: "saved_logins:old-use",
            last_used_at: cutoff - 1,
            updated_at: now,
          }),
          loginRow({
            _id: "saved_logins:recent-use",
            last_used_at: cutoff + 1,
            updated_at: 1,
          }),
          loginRow({
            _id: "saved_logins:never-used-old",
            updated_at: cutoff - 1,
          }),
          loginRow({
            _id: "saved_logins:never-used-new",
            updated_at: cutoff + 1,
          }),
        ],
      });
      await expect(
        savedLogins.purgeStale.handler({ db } as any, { cutoffTimeMs: cutoff }),
      ).resolves.toEqual({ deletedCount: 2 });
      expect(db.tables.saved_logins.map((row) => row._id).sort()).toEqual([
        "saved_logins:never-used-new",
        "saved_logins:recent-use",
      ]);
    });

    it("stops at the batch limit so the cron can schedule another pass", async () => {
      const db = createDb({
        saved_logins: [
          ...Array.from({ length: 3 }, (_, i) =>
            loginRow({
              _id: `saved_logins:never-${i}`,
              updated_at: cutoff - 10,
            }),
          ),
          ...Array.from({ length: 3 }, (_, i) =>
            loginRow({
              _id: `saved_logins:used-${i}`,
              last_used_at: cutoff - 10,
              updated_at: now,
            }),
          ),
        ],
      });
      const purge = () =>
        savedLogins.purgeStale.handler({ db } as any, {
          cutoffTimeMs: cutoff,
          limit: 4,
        });
      await expect(purge()).resolves.toEqual({ deletedCount: 4 });
      await expect(purge()).resolves.toEqual({ deletedCount: 2 });
      await expect(purge()).resolves.toEqual({ deletedCount: 0 });
      expect(db.tables.saved_logins).toEqual([]);
    });
  });
});

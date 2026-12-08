import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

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
  getSidebarChatAttention: jest.fn(async () => []),
}));

const savedLogins =
  require("../savedLogins") as typeof import("../savedLogins");
const { detachProjectTasksBatch } =
  require("../projects") as typeof import("../projects");

type Row = { _id: string; [field: string]: any };

// Index fields, as declared in convex/schema.ts.
const INDEXES: Record<string, string[]> = {
  by_user_and_project: ["user_id", "project_id"],
  by_last_used: ["last_used_at", "updated_at"],
  by_user_and_saved_login: ["user_id", "saved_login_id"],
  by_user_id: ["user_id"],
  by_chat_id: ["id"],
  by_user_project_and_updated: ["user_id", "project_id"],
  by_user_and_saved_logins: ["user_id", "saved_login_ids"],
};

// Convex orders undefined before every number; range bounds follow that order.
const compare = (a: unknown, b: unknown) =>
  a === b ? 0 : a === undefined ? -1 : b === undefined ? 1 : a! < b! ? -1 : 1;

/**
 * In-memory tables with Convex index semantics for eq/gte/lt and take. A
 * missing field equals undefined, as in Convex, so eq("project_id",
 * undefined) selects personal rows.
 */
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
      for (const [field, value] of Object.entries(patch)) {
        if (value === undefined) delete row[field];
        else row[field] = value;
      }
    },
    delete: async (id: string) => {
      const table = tableOf(id);
      if (table) tables[table] = tables[table].filter((row) => row._id !== id);
    },
    query: (table: string) => ({
      withIndex: (index: string, build: (q: any) => any) => {
        const fields = INDEXES[index];
        if (!fields) throw new Error(`unknown index ${index}`);
        const tests: Array<(row: Row) => boolean> = [];
        const q = {
          eq: (field: string, value: unknown) => {
            if (!fields.includes(field))
              throw new Error(`${field} is not in ${index}`);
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
          collect: async () => rows,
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
const PROJECT_A2 = "projects:a2";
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
    _id: PROJECT_A2,
    user_id: "user-1",
    name: "A2",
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

const ENVELOPE = `v2.k1.${"A".repeat(16)}.${"B".repeat(22)}.${"C".repeat(40)}`;
const ORIGINS = ["https://app.example.test", "https://api.example.test"];
const createArgs = (overrides: Record<string, unknown> = {}) => ({
  serviceKey: "service-key",
  userId: "user-1",
  scope: "project" as const,
  projectId: PROJECT_A,
  name: "alice",
  accountRole: " attacker ",
  origins: ORIGINS,
  envelope: ENVELOPE,
  cookieCount: 3,
  storageOriginCount: 1,
  stateBytes: 900,
  ...overrides,
});
const personal = { scope: "personal" as const, projectId: undefined };

let rowCount = 0;
const loginRow = (overrides: Record<string, unknown> = {}): Row => ({
  _id: `saved_logins:row-${++rowCount}`,
  user_id: "user-1",
  scope: "project",
  project_id: PROJECT_A,
  name: "alice",
  account_role: "attacker",
  origins: ORIGINS,
  status: "unknown",
  cookie_count: 3,
  storage_origin_count: 1,
  state_bytes: 900,
  created_at: 1,
  updated_at: 1,
  ...overrides,
});
const envelopeRow = (login: Row): Row => ({
  _id: `saved_login_envelopes:${login._id.split(":")[1]}`,
  user_id: login.user_id,
  saved_login_id: login._id,
  envelope: ENVELOPE,
});
/** Seed rows with their envelopes. */
const withEnvelopes = (rows: Row[]) => ({
  saved_logins: rows,
  saved_login_envelopes: rows.map(envelopeRow),
});

async function create(db: ReturnType<typeof createDb>, overrides = {}) {
  return await savedLogins.createForWorker.handler(
    { db } as any,
    createArgs(overrides) as any,
  );
}

const list = (db: ReturnType<typeof createDb>, user: string | null) =>
  savedLogins.list.handler({ db, auth: asUser(user) } as any, {});

describe("saved logins", () => {
  beforeEach(() => jest.clearAllMocks());

  describe("createForWorker", () => {
    it("stores metadata and the envelope in separate rows", async () => {
      const db = createDb({ projects: projects() });
      const { savedLoginId } = await create(db, {
        checkPath: "/account",
        identityMarker: " alice@example.test ",
        droppedCookieDomains: ["tracker.example.net"],
      });
      expect(db.tables.saved_logins).toEqual([
        expect.objectContaining({
          _id: savedLoginId,
          scope: "project",
          project_id: PROJECT_A,
          account_role: "attacker",
          origins: ORIGINS,
          identity_marker: "alice@example.test",
          check_path: "/account",
          status: "unknown",
          cookie_count: 3,
          storage_origin_count: 1,
          state_bytes: 900,
          dropped_cookie_domains: ["tracker.example.net"],
        }),
      ]);
      expect(db.tables.saved_logins[0]).not.toHaveProperty("envelope");
      expect(db.tables.saved_login_envelopes).toEqual([
        expect.objectContaining({
          user_id: "user-1",
          saved_login_id: savedLoginId,
          envelope: ENVELOPE,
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
      await create(db, personal);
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

    it("caps a project at 5 and personal logins at 20, independently", async () => {
      const db = createDb({ projects: projects() });
      for (let i = 0; i < 5; i++) await create(db, { name: `p${i}` });
      await expect(create(db, { name: "p5" })).rejects.toThrow(
        "You can save up to 5 logins here",
      );
      // Another project of the same user has its own cap.
      await create(db, { projectId: PROJECT_A2, name: "p0" });
      for (let i = 0; i < 20; i++)
        await create(db, { ...personal, name: `${i}` });
      await expect(create(db, { ...personal, name: "20" })).rejects.toThrow(
        "You can save up to 20 logins here",
      );
      expect(db.tables.saved_logins).toHaveLength(26);
      expect(db.tables.saved_login_envelopes).toHaveLength(26);
    });

    it("refuses a duplicate name in a scope but allows it in another", async () => {
      const db = createDb({ projects: projects() });
      await create(db);
      await expect(create(db)).rejects.toThrow(
        "A saved login with this name already exists",
      );
      await create(db, personal);
      expect(db.tables.saved_logins).toHaveLength(2);
    });

    it("replaces a login in one step, keeping its name free and its slot", async () => {
      const db = createDb({ projects: projects() });
      for (let i = 0; i < 4; i++) await create(db, { name: `p${i}` });
      const { savedLoginId: old } = await create(db);
      const { savedLoginId: fresh } = await create(db, {
        replaceSavedLoginId: old,
      });
      expect(fresh).not.toBe(old);
      expect(await db.get(old)).toBeNull();
      expect(
        db.tables.saved_login_envelopes.some((e) => e.saved_login_id === old),
      ).toBe(false);
      expect(db.tables.saved_logins).toHaveLength(5);
    });

    it("refuses to replace a login of another user or another scope", async () => {
      const foreign = loginRow({ user_id: "user-2", project_id: PROJECT_B });
      const otherScope = loginRow({ scope: "personal", project_id: undefined });
      const db = createDb({
        projects: projects(),
        ...withEnvelopes([foreign, otherScope]),
      });
      for (const target of [foreign, otherScope]) {
        await expect(
          create(db, { name: "new", replaceSavedLoginId: target._id }),
        ).rejects.toThrow("Saved login not found");
      }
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
      ["a path", ["https://app.example.test/login"]],
      ["a non-http scheme", ["ftp://app.example.test"]],
      ["a trailing slash", ["https://app.example.test/"]],
      ["not a URL", ["app.example.test"]],
      ["no origin", []],
      [
        "six origins",
        Array.from({ length: 6 }, (_, i) => `https://h${i}.test`),
      ],
      // The AAD binds the list as sent, so Convex refuses instead of deduping.
      ["a duplicate", ["https://app.example.test", "https://app.example.test"]],
    ])("refuses origins with %s", async (_label, origins) => {
      const db = createDb({ projects: projects() });
      await expect(create(db, { origins })).rejects.toThrow(
        "Origins must be 1 to 5 distinct http(s) origins",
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
        "Check path must be a path on the first origin",
      );
    });

    it.each([
      ["a negative cookie count", { cookieCount: -1 }],
      ["a fractional cookie count", { cookieCount: 1.5 }],
      ["more storage origins than origins", { storageOriginCount: 3 }],
      ["zero bytes", { stateBytes: 0 }],
      ["bytes over the cap", { stateBytes: 64 * 1024 + 1 }],
      ["a dropped domain with a path", { droppedCookieDomains: ["a.test/x"] }],
      [
        "too many dropped domains",
        {
          droppedCookieDomains: Array.from(
            { length: 21 },
            (_, i) => `d${i}.test`,
          ),
        },
      ],
    ])("refuses counters with %s", async (_label, overrides) => {
      const db = createDb({ projects: projects() });
      await expect(create(db, overrides)).rejects.toThrow(
        "Saved login counters are invalid",
      );
    });

    it.each([
      ["plaintext JSON", '{"cookies":[]}'],
      ["a missing segment", `v2.k1.${"A".repeat(16)}.${"B".repeat(22)}`],
      ["an extra segment", `${ENVELOPE}.x`],
      ["the retired v1 format", ENVELOPE.replace(/^v2/, "v1")],
      ["a short IV", ENVELOPE.replace("A".repeat(16), "A".repeat(15))],
      ["a short tag", ENVELOPE.replace("B".repeat(22), "B".repeat(21))],
      ["padding", `${ENVELOPE}=`],
      [
        "a ciphertext over the cap",
        `v2.k1.${"A".repeat(16)}.${"B".repeat(22)}.${"C".repeat(87_382 + 1)}`,
      ],
    ])("refuses an envelope with %s", async (_label, envelope) => {
      const db = createDb({ projects: projects() });
      await expect(create(db, { envelope })).rejects.toThrow(
        "Saved login envelope is invalid",
      );
    });

    it("names the bad field in errors without echoing the submitted values", async () => {
      const db = createDb({ projects: projects() });
      const secretish = "zq-session-4f1c";
      const errors = await Promise.all(
        [
          { envelope: `v2.${secretish}` },
          { identityMarker: `a\u0007${secretish}` },
          { origins: [`https://${secretish}.test/x`] },
        ].map((overrides) =>
          create(db, overrides).then(
            () => "",
            (error: Error) => `${error.message} ${JSON.stringify(error)}`,
          ),
        ),
      );
      for (const error of errors) {
        expect(error).not.toBe("");
        expect(error).not.toContain(secretish);
      }
    });
  });

  describe("list", () => {
    it("requires a signed-in user", async () => {
      await expect(list(createDb(), null)).rejects.toThrow("Not authenticated");
    });

    it("returns metadata only: no envelope, and envelope rows are never read", async () => {
      const row = loginRow({ check_path: "/me", identity_marker: "alice" });
      const db = createDb({ projects: projects(), ...withEnvelopes([row]) });
      const queried: string[] = [];
      const query = db.query;
      db.query = (table: string) => {
        queried.push(table);
        return query(table);
      };
      const rows = await list(db, "user-1");
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0]).sort()).toEqual(
        [
          "_id",
          "account_role",
          "check_path",
          "cookie_count",
          "created_at",
          "identity_marker",
          "name",
          "origins",
          "project_id",
          "scope",
          "state_bytes",
          "status",
          "storage_origin_count",
          "updated_at",
        ].sort(),
      );
      expect(JSON.stringify(rows)).not.toContain(ENVELOPE);
      expect(queried).not.toContain("saved_login_envelopes");
    });

    it("returns the user's personal and project logins, nothing of another user", async () => {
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
      const names = (await list(db, "user-1")).map((row) => row.name).sort();
      expect(names).toEqual(["personal-login", "project-login"]);
    });

    it("hides the logins of a project being deleted", async () => {
      const db = createDb({
        projects: projects(),
        saved_logins: [
          loginRow({ name: "a" }),
          loginRow({ name: "a2", project_id: PROJECT_A2 }),
        ],
      });
      await db.patch(PROJECT_A, { deletion_started_at: 5 });
      expect((await list(db, "user-1")).map((row) => row.name)).toEqual(["a2"]);
    });
  });

  describe("remove", () => {
    it("deletes the owner's row and its envelope, with no revision check", async () => {
      const row = loginRow();
      const kept = loginRow({ name: "kept" });
      const db = createDb(withEnvelopes([row, kept]));
      await savedLogins.remove.handler({ db, auth: asUser("user-1") } as any, {
        savedLoginId: row._id as any,
      });
      expect(db.tables.saved_logins.map((r) => r._id)).toEqual([kept._id]);
      expect(
        db.tables.saved_login_envelopes.map((r) => r.saved_login_id),
      ).toEqual([kept._id]);
    });

    it("answers not found to another user and to signed-out callers", async () => {
      const row = loginRow();
      const db = createDb(withEnvelopes([row]));
      await expect(
        savedLogins.remove.handler({ db, auth: asUser("user-2") } as any, {
          savedLoginId: row._id as any,
        }),
      ).rejects.toThrow("Saved login not found");
      await expect(
        savedLogins.remove.handler({ db, auth: asUser(null) } as any, {
          savedLoginId: row._id as any,
        }),
      ).rejects.toThrow("Not authenticated");
      expect(db.tables.saved_logins).toHaveLength(1);
      expect(db.tables.saved_login_envelopes).toHaveLength(1);
    });
  });

  describe("getForWorker", () => {
    const project = loginRow({ _id: "saved_logins:project" });
    const personalRow = loginRow({
      _id: "saved_logins:personal",
      scope: "personal",
      project_id: undefined,
    });
    const setup = () =>
      createDb({
        projects: projects(),
        ...withEnvelopes([project, personalRow]),
      });
    const get = (
      db: ReturnType<typeof createDb>,
      args: Record<string, unknown>,
    ) =>
      savedLogins.getForWorker.handler(
        { db } as any,
        { serviceKey: "service-key", userId: "user-1", ...args } as any,
      );

    it("returns a project login with its envelope only in its own project", async () => {
      const db = setup();
      await expect(
        get(db, { savedLoginId: project._id, chatProjectId: PROJECT_A }),
      ).resolves.toMatchObject({
        name: "alice",
        origins: ORIGINS,
        envelope: ENVELOPE,
      });
      for (const chatProjectId of [undefined, PROJECT_A2, PROJECT_B]) {
        await expect(
          get(db, { savedLoginId: project._id, chatProjectId }),
        ).resolves.toBeNull();
      }
    });

    it("returns a personal login in any of the user's chats", async () => {
      const db = setup();
      for (const chatProjectId of [undefined, PROJECT_A]) {
        await expect(
          get(db, { savedLoginId: personalRow._id, chatProjectId }),
        ).resolves.toMatchObject({ scope: "personal", envelope: ENVELOPE });
      }
    });

    it("returns nothing across users, for a bad id, a deleting project or a missing envelope", async () => {
      const db = setup();
      await expect(
        get(db, {
          userId: "user-2",
          savedLoginId: personalRow._id,
          chatProjectId: undefined,
        }),
      ).resolves.toBeNull();
      await expect(get(db, { savedLoginId: "not-an-id" })).resolves.toBeNull();
      await db.patch(PROJECT_A, { deletion_started_at: 5 });
      await expect(
        get(db, { savedLoginId: project._id, chatProjectId: PROJECT_A }),
      ).resolves.toBeNull();
      await db.delete(envelopeRow(personalRow)._id);
      await expect(
        get(db, { savedLoginId: personalRow._id }),
      ).resolves.toBeNull();
    });

    it("rejects a wrong service key", async () => {
      await expect(
        get(setup(), { serviceKey: "nope", savedLoginId: project._id }),
      ).rejects.toThrow("Unauthorized");
    });
  });

  describe("recordUseForWorker", () => {
    const record = (
      db: ReturnType<typeof createDb>,
      args: Record<string, unknown>,
    ) =>
      savedLogins.recordUseForWorker.handler(
        { db } as any,
        { serviceKey: "service-key", userId: "user-1", ...args } as any,
      );

    it("records the check status and when the login was used and verified", async () => {
      const row = loginRow({ last_verified_at: 7 });
      const db = createDb(withEnvelopes([row]));
      await record(db, { savedLoginId: row._id, status: "verified" });
      const verified = await db.get(row._id);
      expect(verified).toMatchObject({ status: "verified" });
      expect(verified!.last_used_at).toBeGreaterThan(1);
      expect(verified!.last_verified_at).toBe(verified!.last_used_at);
      await record(db, { savedLoginId: row._id, status: "logged_out" });
      expect(await db.get(row._id)).toMatchObject({
        status: "logged_out",
        last_verified_at: verified!.last_verified_at,
      });
    });

    it("ignores another user's login and a deleted one", async () => {
      const row = loginRow();
      const db = createDb(withEnvelopes([row]));
      await record(db, {
        userId: "user-2",
        savedLoginId: row._id,
        status: "verified",
      });
      expect(await db.get(row._id)).toMatchObject({ status: "unknown" });
      expect(await db.get(row._id)).not.toHaveProperty("last_used_at");
      await expect(
        record(db, { savedLoginId: "saved_logins:gone", status: "verified" }),
      ).resolves.toBeNull();
    });
  });

  describe("setForChat", () => {
    const chat = (overrides: Record<string, unknown> = {}): Row => ({
      _id: "chats:1",
      id: "chat-1",
      user_id: "user-1",
      project_id: PROJECT_A,
      ...overrides,
    });
    const projectLogin = loginRow({ _id: "saved_logins:proj" });
    const otherProjectLogin = loginRow({
      _id: "saved_logins:proj2",
      project_id: PROJECT_A2,
    });
    const personalLogin = loginRow({
      _id: "saved_logins:pers",
      scope: "personal",
      project_id: undefined,
    });
    const foreignLogin = loginRow({
      _id: "saved_logins:foreign",
      user_id: "user-2",
      scope: "personal",
      project_id: undefined,
    });
    const setup = (chatRow = chat()) =>
      createDb({
        projects: projects(),
        chats: [chatRow],
        ...withEnvelopes([
          projectLogin,
          otherProjectLogin,
          personalLogin,
          foreignLogin,
        ]),
      });
    const set = (
      db: ReturnType<typeof createDb>,
      savedLoginIds: string[],
      user = "user-1",
      chatId = "chat-1",
    ) =>
      savedLogins.setForChat.handler({ db, auth: asUser(user) } as any, {
        chatId,
        savedLoginIds: savedLoginIds as any,
      });

    it("selects up to two logins: the chat's project ones and personal ones", async () => {
      const db = setup();
      await expect(
        set(db, [projectLogin._id, personalLogin._id]),
      ).resolves.toBe(true);
      expect(db.tables.chats[0].saved_login_ids).toEqual([
        projectLogin._id,
        personalLogin._id,
      ]);
      await set(db, []);
      expect(db.tables.chats[0]).not.toHaveProperty("saved_login_ids");
    });

    it.each([
      ["another project's login", [otherProjectLogin._id]],
      ["another user's login", [foreignLogin._id]],
      ["a deleted login", ["saved_logins:gone"]],
    ])("refuses %s", async (_label, ids) => {
      const db = setup();
      await expect(set(db, ids)).rejects.toThrow("Saved login not found");
      expect(db.tables.chats[0]).not.toHaveProperty("saved_login_ids");
    });

    it("refuses a project login in a personal chat", async () => {
      const db = setup(chat({ project_id: undefined }));
      await expect(set(db, [projectLogin._id])).rejects.toThrow(
        "Saved login not found",
      );
      await expect(set(db, [personalLogin._id])).resolves.toBe(true);
    });

    it("refuses three logins and a repeated one", async () => {
      const db = setup();
      await expect(
        set(db, [projectLogin._id, personalLogin._id, otherProjectLogin._id]),
      ).rejects.toThrow("Choose up to 2 distinct saved logins");
      await expect(
        set(db, [personalLogin._id, personalLogin._id]),
      ).rejects.toThrow("Choose up to 2 distinct saved logins");
    });

    it("refuses another user's chat and reports a chat not created yet", async () => {
      const db = setup();
      await expect(set(db, [], "user-2")).rejects.toThrow("Not your chat");
      await expect(
        set(db, [personalLogin._id], "user-1", "chat-new"),
      ).resolves.toBe(false);
    });

    it("lets the Agent route apply the first message's choice with the same rules", async () => {
      const db = setup();
      const setForBackend = (args: Record<string, unknown>): Promise<boolean> =>
        savedLogins.setForChatForBackend.handler(
          { db } as any,
          {
            serviceKey: "service-key",
            userId: "user-1",
            chatId: "chat-1",
            ...args,
          } as any,
        );
      await expect(
        setForBackend({ savedLoginIds: [projectLogin._id] }),
      ).resolves.toBe(true);
      expect(db.tables.chats[0].saved_login_ids).toEqual([projectLogin._id]);
      await expect(
        setForBackend({ userId: "user-2", savedLoginIds: [] }),
      ).rejects.toThrow("Not your chat");
      await expect(
        setForBackend({ serviceKey: "wrong", savedLoginIds: [] }),
      ).rejects.toThrow("Unauthorized");
      expect(db.tables.chats[0].saved_login_ids).toEqual([projectLogin._id]);
    });
  });

  describe("chat selections stay resolvable", () => {
    const personalA = loginRow({
      _id: "saved_logins:pa",
      scope: "personal",
      project_id: undefined,
    });
    const personalB = loginRow({
      _id: "saved_logins:pb",
      scope: "personal",
      project_id: undefined,
      name: "bob",
    });
    const personalC = loginRow({
      _id: "saved_logins:pc",
      scope: "personal",
      project_id: undefined,
      name: "carol",
    });
    const projectLogin = loginRow({ _id: "saved_logins:proj" });
    const chats = (): Row[] => [
      {
        _id: "chats:1",
        id: "chat-1",
        user_id: "user-1",
        saved_login_ids: [personalA._id, personalB._id],
      },
      {
        _id: "chats:2",
        id: "chat-2",
        user_id: "user-1",
        saved_login_ids: [personalA._id],
      },
      {
        _id: "chats:3",
        id: "chat-3",
        user_id: "user-1",
        project_id: PROJECT_A,
        saved_login_ids: [projectLogin._id],
      },
      { _id: "chats:4", id: "chat-4", user_id: "user-2" },
    ];
    const setup = () =>
      createDb({
        projects: projects(),
        chats: chats(),
        ...withEnvelopes([personalA, personalB, personalC, projectLogin]),
      });
    const ids = (db: ReturnType<typeof createDb>, chatId: string) =>
      db.tables.chats.find((row) => row.id === chatId)?.saved_login_ids;
    const set = (
      db: ReturnType<typeof createDb>,
      chatId: string,
      savedLoginIds: string[],
    ) =>
      savedLogins.setForChat.handler({ db, auth: asUser("user-1") } as any, {
        chatId,
        savedLoginIds: savedLoginIds as any,
      });

    it("takes a deleted login off every chat, so later adds and removes work", async () => {
      const db = setup();
      await savedLogins.remove.handler({ db, auth: asUser("user-1") } as any, {
        savedLoginId: personalA._id as any,
      });
      expect(ids(db, "chat-1")).toEqual([personalB._id]);
      expect(ids(db, "chat-2")).toBeUndefined();
      expect(ids(db, "chat-3")).toEqual([projectLogin._id]);
      // What the picker sends after the delete: add C, then remove B.
      await expect(
        set(db, "chat-1", [personalB._id, personalC._id]),
      ).resolves.toBe(true);
      await expect(set(db, "chat-1", [personalC._id])).resolves.toBe(true);
      expect(ids(db, "chat-1")).toEqual([personalC._id]);
    });

    it("takes purged and project logins off chats through the same delete", async () => {
      const db = setup();
      await savedLogins.purgeStale.handler({ db } as any, { cutoffTimeMs: 10 });
      expect(db.tables.saved_logins).toEqual([]);
      for (const chat of db.tables.chats)
        expect(chat).not.toHaveProperty("saved_login_ids");
    });

    it("puts the replacement in a replaced login's place on chats", async () => {
      const db = setup();
      const { savedLoginId: fresh } = await create(db, {
        ...personal,
        name: "alice",
        replaceSavedLoginId: personalA._id,
      });
      expect(ids(db, "chat-1")).toEqual([fresh, personalB._id]);
      expect(ids(db, "chat-2")).toEqual([fresh]);
    });

    it("applies the valid part of a first message's choice", async () => {
      const db = setup();
      const setForBackend = (chatId: string, savedLoginIds: string[]) =>
        savedLogins.setForChatForBackend.handler(
          { db } as any,
          {
            serviceKey: "service-key",
            userId: "user-1",
            chatId,
            savedLoginIds,
          } as any,
        );
      // A deleted id and a project login outside the chat's project.
      await expect(
        setForBackend("chat-2", ["saved_logins:gone", personalC._id]),
      ).resolves.toBe(true);
      expect(ids(db, "chat-2")).toEqual([personalC._id]);
      await expect(setForBackend("chat-2", [projectLogin._id])).resolves.toBe(
        true,
      );
      expect(ids(db, "chat-2")).toBeUndefined();
      // The signed-in user's own choice is still refused whole.
      await expect(
        set(db, "chat-2", ["saved_logins:gone", personalC._id]),
      ).rejects.toThrow("Saved login not found");
      expect(ids(db, "chat-2")).toBeUndefined();
    });
  });

  describe("project deletion", () => {
    it("deletes the project's logins and envelopes before the project row", async () => {
      const own = Array.from({ length: 5 }, (_, i) =>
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
        projects: [
          { ...projects()[0], deletion_started_at: 5 },
          ...projects().slice(1),
        ],
        ...withEnvelopes([...own, ...kept]),
        chats: [],
      });
      const scheduler = { runAfter: jest.fn(async () => undefined) };
      await detachProjectTasksBatch.handler({ db, scheduler } as any, {
        projectId: PROJECT_A as any,
        userId: "user-1",
      });
      expect(db.tables.saved_logins.map((row) => row._id)).toEqual(
        kept.map((row) => row._id),
      );
      expect(
        db.tables.saved_login_envelopes.map((row) => row.saved_login_id),
      ).toEqual(kept.map((row) => row._id));
      expect(await db.get(PROJECT_A)).toBeNull();
      expect(scheduler.runAfter).not.toHaveBeenCalled();
    });

    it("clears the saved login selection of chats detached from the project", async () => {
      const db = createDb({
        projects: [{ ...projects()[0], deletion_started_at: 5 }],
        chats: [
          {
            _id: "chats:1",
            id: "chat-1",
            user_id: "user-1",
            project_id: PROJECT_A,
            saved_login_ids: ["saved_logins:x"],
          },
        ],
      });
      const scheduler = { runAfter: jest.fn(async () => undefined) };
      await detachProjectTasksBatch.handler({ db, scheduler } as any, {
        projectId: PROJECT_A as any,
        userId: "user-1",
      });
      expect(db.tables.chats[0]).not.toHaveProperty("saved_login_ids");
    });
  });

  describe("purgeStale", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const now = 1_000 * DAY;
    const cutoff = now - savedLogins.SAVED_LOGIN_STALE_TTL_MS;

    it("deletes rows unused since the cutoff with their envelopes, by last use or else by update", async () => {
      const rows = [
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
      ];
      const db = createDb(withEnvelopes(rows));
      await expect(
        savedLogins.purgeStale.handler({ db } as any, { cutoffTimeMs: cutoff }),
      ).resolves.toEqual({ deletedCount: 2 });
      const left = ["saved_logins:never-used-new", "saved_logins:recent-use"];
      expect(db.tables.saved_logins.map((row) => row._id).sort()).toEqual(left);
      expect(
        db.tables.saved_login_envelopes.map((row) => row.saved_login_id).sort(),
      ).toEqual(left);
    });

    it("stops at the batch limit so the cron can schedule another pass", async () => {
      const db = createDb(
        withEnvelopes([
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
        ]),
      );
      const purge = () =>
        savedLogins.purgeStale.handler({ db } as any, {
          cutoffTimeMs: cutoff,
          limit: 4,
        });
      await expect(purge()).resolves.toEqual({ deletedCount: 4 });
      await expect(purge()).resolves.toEqual({ deletedCount: 2 });
      await expect(purge()).resolves.toEqual({ deletedCount: 0 });
      expect(db.tables.saved_logins).toEqual([]);
      expect(db.tables.saved_login_envelopes).toEqual([]);
    });
  });

  describe("logging", () => {
    const spies: Array<ReturnType<typeof jest.spyOn>> = [];
    beforeEach(() => {
      for (const method of ["log", "info", "warn", "error", "debug"] as const)
        spies.push(jest.spyOn(console, method).mockImplementation(() => {}));
    });
    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    it("writes nothing to the logs across a whole lifecycle, failures included", async () => {
      const db = createDb({
        projects: projects(),
        chats: [{ _id: "chats:1", id: "chat-1", user_id: "user-1" }],
      });
      const { savedLoginId } = await create(db, {
        ...personal,
        identityMarker: "marker-value-77",
      });
      await create(db, { ...personal, envelope: "garbage" }).catch(() => {});
      await savedLogins.getForWorker.handler(
        { db } as any,
        {
          serviceKey: "service-key",
          userId: "user-1",
          savedLoginId,
        } as any,
      );
      await savedLogins.setForChat.handler(
        { db, auth: asUser("user-1") } as any,
        {
          chatId: "chat-1",
          savedLoginIds: [savedLoginId] as any,
        },
      );
      await savedLogins.recordUseForWorker.handler(
        { db } as any,
        {
          serviceKey: "service-key",
          userId: "user-1",
          savedLoginId,
          status: "verified",
        } as any,
      );
      await list(db, "user-1");
      await savedLogins.remove.handler({ db, auth: asUser("user-1") } as any, {
        savedLoginId: savedLoginId as any,
      });
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    });
  });
});

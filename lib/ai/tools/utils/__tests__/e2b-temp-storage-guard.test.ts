jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
}));
jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  TEMP_STORAGE_GUARD_FLAG,
  TEMP_STORAGE_GUARD_SCRIPT,
  guardWorkspaceTempStorage,
  tempStorageGuardKey,
} from "../e2b-temp-storage-guard";

const flag = jest.mocked(getPostHogBooleanFlagDecisionForUser);
const redisClient = jest.mocked(createRedisClient);

const MINUTE = 60;
const DAY = 24 * 60 * 60;
const KEY = tempStorageGuardKey("sandbox-1");

/**
 * Redis with SET NX EX expiry on a controlled clock. `eval` stands in for the
 * guard's compare-and-extend script: it extends the key only while it still
 * holds the caller's token.
 */
function fakeRedis() {
  let now = 0;
  const keys = new Map<string, { value: string; expiresAt: number }>();
  const live = (key: string) => {
    const entry = keys.get(key);
    if (entry && entry.expiresAt <= now) keys.delete(key);
    return keys.get(key);
  };
  return {
    advance: (seconds: number) => (now += seconds),
    ttl: (key: string) => {
      const entry = live(key);
      return entry && entry.expiresAt - now;
    },
    steal: (key: string, value: string, ex: number) =>
      keys.set(key, { value, expiresAt: now + ex }),
    set: jest.fn(
      async (
        key: string,
        value: string,
        { nx, ex }: { nx?: boolean; ex: number },
      ) => {
        if (nx && live(key)) return null;
        keys.set(key, { value, expiresAt: now + ex });
        return "OK";
      },
    ),
    // Unconditional, so a run that extends its claim without checking the
    // token is caught by the stale-claim test.
    expire: jest.fn(async (key: string, ex: number) => {
      const entry = live(key);
      if (entry) entry.expiresAt = now + ex;
      return entry ? 1 : 0;
    }),
    eval: jest.fn(
      async (_script: string, [key]: string[], [token, ex]: string[]) => {
        const entry = live(key);
        if (entry?.value !== token) return 0;
        entry.expiresAt = now + Number(ex);
        return 1;
      },
    ),
  };
}

const workspace = (run: jest.Mock) => ({
  sandboxId: "sandbox-1",
  commands: { run } as never,
});

const reports = (outcome: string) => ({
  stdout: `${outcome}\n`,
});

/** A guard command that stays running until the test finishes it. */
function heldRun() {
  let started!: () => void;
  let finish!: (stdout: string) => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const run = jest.fn(
    () =>
      new Promise<{ stdout: string }>((resolve) => {
        finish = (stdout) => resolve(reports(stdout));
        started();
      }),
  );
  return { run, running, finish: (stdout: string) => finish(stdout) };
}

describe("guardWorkspaceTempStorage", () => {
  let info: jest.SpyInstance;
  let redis: ReturnType<typeof fakeRedis>;

  beforeEach(() => {
    jest.clearAllMocks();
    info = jest.spyOn(console, "info").mockImplementation(() => {});
    redis = fakeRedis();
    redisClient.mockReturnValue(redis as never);
    flag.mockResolvedValue(true);
  });

  afterEach(() => info.mockRestore());

  it.each([false, null])(
    "leaves the workspace untouched when the rollout flag is %s",
    async (decision) => {
      flag.mockResolvedValue(decision);
      const run = jest.fn();

      await guardWorkspaceTempStorage("user-1", workspace(run));

      expect(flag).toHaveBeenCalledWith(
        TEMP_STORAGE_GUARD_FLAG,
        "user-1",
        undefined,
        { sendFeatureFlagEvents: false },
      );
      expect(redis.set).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("runs the guard as root with a bounded deadline and reports what it changed", async () => {
    const run = jest.fn(async () => reports("tmp=1048576k shm=524288k"));

    await guardWorkspaceTempStorage("user-1", workspace(run));

    expect(run).toHaveBeenCalledWith(TEMP_STORAGE_GUARD_SCRIPT, {
      user: "root",
      timeoutMs: 10_000,
      requestTimeoutMs: 10_000,
    });
    expect(info).toHaveBeenCalledWith(
      "Cloud workspace temporary storage guard",
      {
        sandboxId: "sandbox-1",
        outcome: "applied",
        tmp: "1048576k",
        shm: "524288k",
      },
    );
  });

  it.each([
    ["changed", "tmp=1048576k shm=ok", "applied"],
    ["previously protected", "tmp=disk shm=ok", "protected"],
  ])(
    "rechecks a %s workspace only after a day",
    async (_case, stdout, outcome) => {
      const run = jest.fn(async () => reports(stdout));

      await guardWorkspaceTempStorage("user-1", workspace(run));
      redis.advance(MINUTE + 1);
      await guardWorkspaceTempStorage("user-1", workspace(run));

      expect(run).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0][1]).toMatchObject({ outcome });

      redis.advance(DAY);
      await guardWorkspaceTempStorage("user-1", workspace(run));
      expect(run).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["a mount it could not shrink", "tmp=unchanged shm=ok", "incomplete"],
    ["a partial change", "tmp=1048576k shm=unchanged", "incomplete"],
    ["a mount it could not inspect", "tmp=unknown shm=ok", "incomplete"],
    ["unrecognized output", "permission denied", "unrecognized"],
  ])("retries %s after a minute", async (_case, stdout, outcome) => {
    const run = jest.fn(async () => reports(stdout));

    await guardWorkspaceTempStorage("user-1", workspace(run));
    await guardWorkspaceTempStorage("user-1", workspace(run));
    expect(run).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      "Cloud workspace temporary storage guard",
      expect.objectContaining({ sandboxId: "sandbox-1", outcome }),
    );

    redis.advance(MINUTE);
    await guardWorkspaceTempStorage("user-1", workspace(run));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("never fails the connection when the workspace cannot run the guard, and retries after a minute", async () => {
    const run = jest.fn(async () => {
      throw new Error("deadline_exceeded: guest output");
    });

    await expect(
      guardWorkspaceTempStorage("user-1", workspace(run)),
    ).resolves.toBeUndefined();
    expect(info).toHaveBeenCalledWith(
      "Cloud workspace temporary storage guard",
      { sandboxId: "sandbox-1", outcome: "failed" },
    );

    redis.advance(MINUTE);
    await guardWorkspaceTempStorage("user-1", workspace(run));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("runs once for concurrent connections to the same workspace", async () => {
    const { run, running, finish } = heldRun();

    const first = guardWorkspaceTempStorage("user-1", workspace(run));
    const second = guardWorkspaceTempStorage("user-1", workspace(run));
    await running;
    await second;
    finish("tmp=disk shm=ok");
    await first;

    expect(run).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("does not postpone a newer run when its own claim expired", async () => {
    const { run, running, finish } = heldRun();

    const stale = guardWorkspaceTempStorage("user-1", workspace(run));
    await running;
    redis.advance(MINUTE);
    redis.steal(KEY, "newer-run", MINUTE);
    finish("tmp=disk shm=ok");
    await stale;

    expect(redis.ttl(KEY)).toBe(MINUTE);
  });

  it.each([
    ["is not configured", () => redisClient.mockReturnValue(null)],
    [
      "cannot initialize",
      () =>
        redisClient.mockImplementationOnce(() => {
          throw new Error("Invalid configuration");
        }),
    ],
    [
      "is unavailable",
      () => redis.set.mockRejectedValue(new Error("ECONNRESET") as never),
    ],
  ])(
    "skips the guard when coordination %s",
    async (_case, breakCoordination) => {
      breakCoordination();
      const run = jest.fn();

      await guardWorkspaceTempStorage("user-1", workspace(run));

      expect(run).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    },
  );
});

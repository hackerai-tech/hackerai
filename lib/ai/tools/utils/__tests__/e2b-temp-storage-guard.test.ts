jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
}));
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import {
  TEMP_STORAGE_GUARD_FLAG,
  TEMP_STORAGE_GUARD_SCRIPT,
  guardWorkspaceTempStorage,
} from "../e2b-temp-storage-guard";

const flag = jest.mocked(getPostHogBooleanFlagDecisionForUser);

const workspace = (run: jest.Mock) => ({
  sandboxId: "sandbox-1",
  commands: { run } as never,
});

describe("guardWorkspaceTempStorage", () => {
  let info: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    info = jest.spyOn(console, "info").mockImplementation(() => {});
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
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("runs the guard as root with a bounded deadline and reports what it changed", async () => {
    flag.mockResolvedValue(true);
    const run = jest.fn(async () => ({
      stdout: "tmp=1048576k shm=524288k\n",
    }));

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

  it("stays quiet for a workspace that already matches the current image", async () => {
    flag.mockResolvedValue(true);
    const run = jest.fn(async () => ({ stdout: "tmp=disk shm=ok\n" }));

    await guardWorkspaceTempStorage("user-1", workspace(run));

    expect(run).toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("never fails the connection when the workspace cannot run the guard", async () => {
    flag.mockResolvedValue(true);
    const run = jest.fn(async () => {
      throw new Error("deadline_exceeded");
    });

    await expect(
      guardWorkspaceTempStorage("user-1", workspace(run)),
    ).resolves.toBeUndefined();
    expect(info).toHaveBeenCalledWith(
      "Cloud workspace temporary storage guard",
      { sandboxId: "sandbox-1", outcome: "failed" },
    );
  });
});

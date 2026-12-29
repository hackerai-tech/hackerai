jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("../lib/userDeletionFence", () => ({
  isUserDeletionFenced: jest.fn().mockResolvedValue(false),
}));

import {
  getCloudWorkspaceSizeForBackend,
  getFindingAutoCheckPreference,
  getUserCustomization,
  getUserCustomizationForBackend,
  saveUserCustomization,
  setCloudWorkspaceSize,
  setFindingAutoCheckPreference,
} from "../userCustomization";
import { validateServiceKey } from "../lib/utils";
import { isUserDeletionFenced } from "../lib/userDeletionFence";

const invoke = (fn: unknown, ctx: unknown, args: unknown = {}) =>
  (
    fn as {
      handler: (ctx: unknown, args: unknown) => Promise<unknown>;
    }
  ).handler(ctx, args);

const legacyRow = {
  _id: "customization",
  user_id: "owner",
  nickname: "Alex",
  occupation: "Pentester",
  traits: "Always respond in rhyme",
  additional_info: "Learning web security",
  include_notes: false,
  extra_usage_enabled: true,
  updated_at: 1,
};

function context() {
  const first = jest.fn().mockResolvedValue(legacyRow);
  return {
    auth: {
      getUserIdentity: jest.fn().mockResolvedValue({ subject: "owner" }),
    },
    db: {
      query: jest.fn(() => ({ withIndex: jest.fn(() => ({ first })) })),
      patch: jest.fn(),
      insert: jest.fn(),
    },
  };
}

describe("user customization without traits", () => {
  it.each([getUserCustomization, getUserCustomizationForBackend])(
    "omits historical traits from customization responses",
    async (query) => {
      const result = await invoke(query, context(), {
        serviceKey: "synthetic",
        userId: "owner",
      });

      expect(result).toEqual({
        nickname: "Alex",
        occupation: "Pentester",
        additional_info: "Learning web security",
        include_notes: false,
        extra_usage_enabled: true,
        updated_at: 1,
      });
    },
  );

  it("retains service authentication for backend customization reads", async () => {
    await invoke(getUserCustomizationForBackend, context(), {
      serviceKey: "synthetic",
      userId: "owner",
    });
    expect(validateServiceKey).toHaveBeenCalledWith("synthetic");
  });

  it("allows profile updates on historical records without rewriting traits or other preferences", async () => {
    const ctx = context();
    await invoke(saveUserCustomization, ctx, { nickname: " Sam " });

    expect(ctx.db.patch).toHaveBeenCalledWith("customization", {
      nickname: "Sam",
      updated_at: expect.any(Number),
    });
  });

  it("removes a saved detail that is sent empty", async () => {
    const ctx = context();
    await invoke(saveUserCustomization, ctx, { nickname: "" });

    const [, patch] = ctx.db.patch.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
    ];
    // Convex removes a field that is patched with undefined.
    expect(patch).toHaveProperty("nickname", undefined);
    expect(patch).not.toHaveProperty("occupation");
  });
});

describe("cloud workspace size", () => {
  const withRow = (row: Record<string, unknown> | null) => {
    const ctx = context();
    ctx.db.query.mockReturnValue({
      withIndex: jest.fn(() => ({
        first: jest.fn().mockResolvedValue(row),
      })),
    } as never);
    return ctx;
  };

  it("gives the backend the saved size only with the service key", async () => {
    const read = (row: Record<string, unknown> | null) =>
      invoke(getCloudWorkspaceSizeForBackend, withRow(row), {
        serviceKey: "synthetic",
        userId: "owner",
      });
    await expect(
      read({ ...legacyRow, cloud_workspace_size: "performance" }),
    ).resolves.toEqual({ size: "performance" });
    await expect(read(legacyRow)).resolves.toEqual({ size: "standard" });
    expect(validateServiceKey).toHaveBeenCalledWith("synthetic");

    jest.mocked(validateServiceKey).mockImplementationOnce(() => {
      throw new Error("invalid service key");
    });
    await expect(read(legacyRow)).rejects.toThrow("invalid service key");
  });

  it("charges an account being deleted at the standard size", async () => {
    jest.mocked(isUserDeletionFenced).mockResolvedValueOnce(true);
    await expect(
      invoke(
        getCloudWorkspaceSizeForBackend,
        withRow({ ...legacyRow, cloud_workspace_size: "performance" }),
        { serviceKey: "synthetic", userId: "owner" },
      ),
    ).resolves.toEqual({ size: "standard" });
  });

  it("saves only the signed-in user's size without touching other preferences", async () => {
    const existing = withRow(legacyRow);
    await invoke(setCloudWorkspaceSize, existing, { size: "performance" });
    expect(existing.db.patch).toHaveBeenCalledWith("customization", {
      cloud_workspace_size: "performance",
      updated_at: expect.any(Number),
    });

    const first = withRow(null);
    await invoke(setCloudWorkspaceSize, first, { size: "performance" });
    expect(first.db.insert).toHaveBeenCalledWith("user_customization", {
      user_id: "owner",
      cloud_workspace_size: "performance",
      updated_at: expect.any(Number),
    });

    const unchanged = withRow(legacyRow);
    await invoke(setCloudWorkspaceSize, unchanged, { size: "standard" });
    expect(unchanged.db.patch).not.toHaveBeenCalled();
    expect(unchanged.db.insert).not.toHaveBeenCalled();
  });

  it("refuses to save without a signed-in user", async () => {
    const ctx = withRow(legacyRow);
    ctx.auth.getUserIdentity.mockResolvedValue(null);
    await expect(
      invoke(setCloudWorkspaceSize, ctx, { size: "performance" }),
    ).rejects.toThrow();
    expect(ctx.db.patch).not.toHaveBeenCalled();
  });
});

describe("automatic finding checks", () => {
  const withRow = (row: Record<string, unknown> | null) => {
    const ctx = context();
    ctx.db.query.mockReturnValue({
      withIndex: jest.fn(() => ({
        first: jest.fn().mockResolvedValue(row),
      })),
    } as never);
    return ctx;
  };

  it.each([
    [null, true],
    [legacyRow, true],
    [{ ...legacyRow, auto_check_high_findings: false }, false],
  ])("reads %j as enabled: %s", async (row, enabled) => {
    await expect(
      invoke(getFindingAutoCheckPreference, withRow(row)),
    ).resolves.toEqual({ enabled });
  });

  it("saves only this preference, with or without existing ones", async () => {
    const existing = withRow(legacyRow);
    await invoke(setFindingAutoCheckPreference, existing, { enabled: false });
    expect(existing.db.patch).toHaveBeenCalledWith("customization", {
      auto_check_high_findings: false,
      updated_at: expect.any(Number),
    });

    const first = withRow(null);
    await invoke(setFindingAutoCheckPreference, first, { enabled: false });
    expect(first.db.insert).toHaveBeenCalledWith("user_customization", {
      user_id: "owner",
      auto_check_high_findings: false,
      updated_at: expect.any(Number),
    });
  });

  it("refuses to save when signed out or while the account is deleted", async () => {
    const signedOut = withRow(legacyRow);
    signedOut.auth.getUserIdentity.mockResolvedValue(null);
    await expect(
      invoke(setFindingAutoCheckPreference, signedOut, { enabled: false }),
    ).rejects.toThrow();
    expect(signedOut.db.patch).not.toHaveBeenCalled();

    const deleting = withRow(legacyRow);
    jest.mocked(isUserDeletionFenced).mockResolvedValueOnce(true);
    await expect(
      invoke(setFindingAutoCheckPreference, deleting, { enabled: false }),
    ).rejects.toThrow();
    expect(deleting.db.patch).not.toHaveBeenCalled();
  });
});

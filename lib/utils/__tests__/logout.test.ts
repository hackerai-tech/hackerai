import { describe, expect, it, jest } from "@jest/globals";
import { isSigningOut } from "@/lib/utils/sign-out-intent";

const seenBeforeNavigation: boolean[] = [];
jest.mock("@/lib/auth/shared-token", () => ({
  // The last step before clientLogout navigates away.
  clearSharedToken: () => seenBeforeNavigation.push(isSigningOut()),
}));
jest.mock("@/lib/intercom/client", () => ({
  shutdownIntercomSession: jest.fn(),
}));
jest.mock("@/lib/utils/client-storage", () => ({
  clearAllDrafts: jest.fn(),
  clearSelectedModelFromStorage: jest.fn(),
  clearSidebarTaskLastVisitedAt: jest.fn(),
}));

describe("clientLogout", () => {
  it("marks the page as signing out before it navigates away", () => {
    const { clientLogout } =
      require("@/lib/utils/logout") as typeof import("@/lib/utils/logout");
    expect(isSigningOut()).toBe(false);
    clientLogout("#signed-out");
    // Unload handlers run during the navigation and must see a sign-out.
    expect(seenBeforeNavigation).toEqual([true]);
    expect(isSigningOut()).toBe(true);
  });
});

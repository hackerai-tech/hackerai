import { describe, expect, it, jest } from "@jest/globals";
import {
  isSigningOut,
  onSignOut,
  runSignOutHandlers,
} from "@/lib/utils/sign-out-intent";
import { getQuestionAnswerKey } from "@/lib/utils/question-answer-storage";

const cleared: string[] = [];
jest.mock("@/lib/auth/shared-token", () => ({
  // The last step before clientLogout navigates away.
  clearSharedToken: () => cleared.push("token"),
}));
jest.mock("@/lib/intercom/client", () => ({
  shutdownIntercomSession: jest.fn(),
}));
jest.mock("@/lib/utils/client-storage", () => ({
  clearAllChatComputerSidebarStates: jest.fn(),
  clearAllDrafts: jest.fn(),
  clearSelectedModelFromStorage: jest.fn(),
  clearSidebarTaskLastVisitedAt: jest.fn(),
}));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("sign-out handlers", () => {
  it("waits for every handler, bounded, and never rejects", async () => {
    jest.useFakeTimers();
    try {
      const removeFailing = onSignOut(async () => {
        throw new Error("offline");
      });
      const removeHanging = onSignOut(() => new Promise<void>(() => {}));
      let done = false;
      const run = runSignOutHandlers(1_500).then(() => {
        done = true;
      });
      await jest.advanceTimersByTimeAsync(1_499);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await run;
      expect(done).toBe(true);
      removeFailing();
      removeHanging();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("clientLogout", () => {
  it("announces the sign-out while the page can still send, then clears and leaves", async () => {
    const { clientLogout } =
      require("@/lib/utils/logout") as typeof import("@/lib/utils/logout");
    let release!: () => void;
    const seenByHandler: Array<{ signingOut: boolean; cleared: number }> = [];
    const remove = onSignOut(() => {
      seenByHandler.push({
        signingOut: isSigningOut(),
        cleared: cleared.length,
      });
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    expect(isSigningOut()).toBe(false);
    const answerKey = getQuestionAnswerKey("user", "chat", "run:call");
    localStorage.setItem(answerKey, "{}");
    clientLogout("#signed-out");
    // A second click shares the first sign-out instead of skipping its wait.
    clientLogout("#signed-out");

    expect(seenByHandler).toEqual([{ signingOut: true, cleared: 0 }]);
    await flush();
    // Nothing is cleared, and the page stays, until the handler finishes.
    expect(cleared).toEqual([]);
    expect(localStorage.getItem(answerKey)).not.toBeNull();
    release();
    await flush();
    expect(cleared).toEqual(["token", "token"]);
    expect(localStorage.getItem(answerKey)).toBeNull();
    remove();
  });
});

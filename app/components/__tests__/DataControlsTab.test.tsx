import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useConvex } from "convex/react";
import { toast } from "sonner";
import { setMockQueryResult } from "@/__mocks__/convex-react";
import {
  CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY,
  NULL_THREAD_DRAFT_ID,
  readDraftStore,
  upsertDraft,
} from "@/lib/utils/client-storage";
import { getQuestionAnswerKey } from "@/lib/utils/question-answer-storage";
import { DataControlsTab } from "../DataControlsTab";

jest.mock("sonner", () => ({
  toast: {
    error: jest.fn(),
    success: jest.fn(),
    loading: jest.fn(),
    dismiss: jest.fn(),
  },
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ subscription: "pro" }),
}));
jest.mock("../AnalyticsConsentManager", () => ({
  AnalyticsConsentPreferences: () => null,
  useAnalyticsConsentPreferencesAvailable: () => false,
}));

jest.mock("../ManageSharedChatsDialog", () => ({
  ManageSharedChatsDialog: () => null,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

describe("destructive data controls", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setMockQueryResult(undefined);
  });
  it("keeps bulk deletion open after acceptance until cleanup confirms completion", async () => {
    const user = userEvent.setup();
    const request = deferred<any>();
    const cleanup = deferred<any>();
    global.fetch = jest.fn().mockReturnValue(request.promise);
    (useConvex().query as jest.Mock).mockReturnValue(cleanup.promise);
    render(<DataControlsTab />);
    await user.click(screen.getByRole("button", { name: "Delete all tasks" }));
    await user.click(screen.getByRole("button", { name: "Confirm deletion" }));
    expect(screen.getByRole("button", { name: "Deleting..." })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeVisible();
    await act(async () => request.resolve({ ok: true, status: 202 }));
    expect(screen.getByRole("button", { name: "Deleting..." })).toBeDisabled();
    expect(useConvex().query).toHaveBeenCalledTimes(1);
    // A cleanup failure must leave the dialog available and must not redirect.
    await act(async () => cleanup.resolve("failed"));
    expect(screen.getByRole("alertdialog")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Confirm deletion" }),
    ).toBeEnabled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["finishes", "complete", ["new", NULL_THREAD_DRAFT_ID]],
    ["fails", "failed", ["chat-1", "new", NULL_THREAD_DRAFT_ID]],
  ])(
    "leaves the right local task data when deletion %s",
    async (_name, status, drafts) => {
      const user = userEvent.setup();
      window.localStorage.clear();
      upsertDraft("chat-1", "Follow-up for a saved task");
      upsertDraft("new", "Task not started yet");
      upsertDraft(NULL_THREAD_DRAFT_ID, "Typed before a task had an ID");
      window.localStorage.setItem(
        CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY,
        JSON.stringify({ entries: { "chat-1": { open: true } } }),
      );
      const answerKey = getQuestionAnswerKey("user", "chat-1", "run:call");
      window.localStorage.setItem(answerKey, "{}");
      global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 202 });
      (useConvex().query as jest.Mock).mockResolvedValue(status);
      // jsdom reports the reload to "/" as an unimplemented navigation.
      const consoleError = jest.spyOn(console, "error").mockImplementation();

      render(<DataControlsTab />);
      await user.click(
        screen.getByRole("button", { name: "Delete all tasks" }),
      );
      await user.click(
        screen.getByRole("button", { name: "Confirm deletion" }),
      );
      await waitFor(() => expect(toast.dismiss).toHaveBeenCalled());

      await waitFor(() =>
        expect(readDraftStore().drafts.map(({ id }) => id)).toEqual(drafts),
      );
      expect(
        window.localStorage.getItem(CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY) ===
          null,
      ).toBe(status === "complete");
      expect(window.localStorage.getItem(answerKey) === null).toBe(
        status === "complete",
      );
      consoleError.mockRestore();
    },
  );

  it("shows the recovery hold with the sandbox deletion dialog still open", async () => {
    const user = userEvent.setup();
    const error = "Please contact HackerAI Support for help with recovery.";
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ code: "workspace_recovery_hold", error }),
    });

    render(<DataControlsTab />);
    await user.click(
      screen.getByRole("button", { name: "Delete terminal sandbox" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Delete", exact: true }),
    );

    expect(toast.error).toHaveBeenCalledWith(error);
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog")).toBeVisible();
  });

  it("keeps sandbox deletion open, disables repeat clicks, then closes on confirmation", async () => {
    const request = deferred<any>();
    global.fetch = jest.fn().mockReturnValue(request.promise);
    const user = userEvent.setup();
    render(<DataControlsTab />);
    await user.click(
      screen.getByRole("button", { name: "Delete terminal sandbox" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Delete", exact: true }),
    );
    expect(screen.getByRole("button", { name: "Deleting..." })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Deleting..." }));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeVisible();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    await act(async () => request.resolve({ ok: true }));
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
    );
  });
});

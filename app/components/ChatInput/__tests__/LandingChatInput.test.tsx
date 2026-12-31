import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposerStateProvider } from "@/app/contexts/ComposerState";
import {
  getDraftContentById,
  removeDraft,
  upsertDraft,
} from "@/lib/utils/client-storage";
import { PASTED_TEXT_ATTACHMENT_MIN_CHARS } from "@/lib/utils/pasted-text-attachments";
import { MAX_TOKENS_FREE } from "@/lib/token-limits";
import { LandingChatInput } from "../LandingChatInput";

const mockGetInputTokenLimitStatus = jest.fn();

jest.mock("sonner", () => ({
  toast: {
    error: jest.fn(),
    info: jest.fn(),
  },
}));

jest.mock("@/lib/utils/client-token-validation", () => {
  const actual = jest.requireActual("@/lib/utils/client-token-validation");
  return {
    ...actual,
    getInputTokenLimitStatus: (...args: unknown[]) =>
      mockGetInputTokenLimitStatus(...args),
  };
});

jest.mock("@/app/contexts/sidebar-selectors", () => ({
  useGlobalStateCoreCompat: () => ({
    subscription: "free",
    isCheckingProPlan: false,
  }),
}));

jest.mock("@/app/contexts/BillingAvailability", () => ({
  useBillingEnabled: () => true,
}));

jest.mock("@/app/hooks/usePricingDialog", () => ({
  redirectToPricing: jest.fn(),
}));

jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(),
  captureUpgradeCtaImpression: jest.fn(),
}));

const renderLandingInput = (onSubmit = jest.fn()) =>
  render(
    <TooltipProvider>
      <ComposerStateProvider>
        <LandingChatInput
          onSubmit={onSubmit}
          placeholder="Ask HackerAI to audit..."
        />
      </ComposerStateProvider>
    </TooltipProvider>,
  );

describe("LandingChatInput", () => {
  beforeEach(() => {
    removeDraft("new");
    jest.clearAllMocks();
  });

  it("restores saved 'new' draft, updates it on typing, removes empty drafts, and preserves newer drafts from another tab", () => {
    upsertDraft("new", "saved prompt");
    const onSubmit = jest.fn((e: React.FormEvent) => e.preventDefault());
    renderLandingInput(onSubmit);

    const textarea = screen.getByTestId("chat-input") as HTMLTextAreaElement;
    expect(textarea.value).toBe("saved prompt");

    // Shift+Enter does not submit
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();

    // Non-empty Enter submits
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // Typing persists non-empty updates
    fireEvent.change(textarea, { target: { value: "updated prompt" } });
    expect(getDraftContentById("new")).toBe("updated prompt");

    // Clearing to whitespace removes empty draft and blocks Enter submission
    fireEvent.change(textarea, { target: { value: "   " } });
    expect(getDraftContentById("new")).toBeNull();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("send-button")).toBeDisabled();

    // Clearing after another tab saved a newer draft keeps the other tab's draft intact
    fireEvent.change(textarea, { target: { value: "tab A draft" } });
    expect(getDraftContentById("new")).toBe("tab A draft");
    upsertDraft("new", "tab B newer draft");
    fireEvent.change(textarea, { target: { value: "" } });
    expect(getDraftContentById("new")).toBe("tab B newer draft");
  });

  it("blocks file paste with upgrade toast, whitespace-only paste with info toast, and oversized text paste with limit toast", async () => {
    renderLandingInput();
    const textarea = screen.getByTestId("chat-input") as HTMLTextAreaElement;

    // 1. Pasting a file/screenshot shows the upgrade toast and cancels native paste.
    const filePaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(filePaste, "clipboardData", {
      value: {
        getData: () => "",
        items: [{ kind: "file", type: "image/png" }],
      },
    });
    textarea.dispatchEvent(filePaste);
    expect(filePaste.defaultPrevented).toBe(true);
    expect(toast.error).toHaveBeenCalledWith("Upgrade plan to upload files.");

    // 2. Pasting 5,000+ whitespace-only characters shows the info toast.
    const wsPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(wsPaste, "clipboardData", {
      value: {
        getData: () => " ".repeat(PASTED_TEXT_ATTACHMENT_MIN_CHARS),
        items: [{ kind: "string", type: "text/plain" }],
      },
    });
    textarea.dispatchEvent(wsPaste);
    expect(wsPaste.defaultPrevented).toBe(true);
    expect(toast.info).toHaveBeenCalledWith(
      "No readable text was added from the paste.",
    );

    // 3. Pasting text over the free token limit is blocked with an error toast.
    const oversized = "a".repeat(MAX_TOKENS_FREE + 10);
    mockGetInputTokenLimitStatus.mockResolvedValueOnce({
      exceedsLimit: true,
      tokenCount: MAX_TOKENS_FREE + 10,
    });
    const overPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(overPaste, "clipboardData", {
      value: {
        getData: () => oversized,
        items: [{ kind: "string", type: "text/plain" }],
      },
    });
    textarea.dispatchEvent(overPaste);
    expect(overPaste.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Content is too long to paste",
        expect.objectContaining({
          description: expect.stringContaining("(Free plan limit)"),
        }),
      ),
    );
    expect(textarea.value).toBe("");
    expect(getDraftContentById("new")).toBeNull();

    // 4. Pasting text that exceeds byte upper bound but fits exact token limit is inserted and saved.
    mockGetInputTokenLimitStatus.mockResolvedValueOnce({ exceedsLimit: false });
    const fitsPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(fitsPaste, "clipboardData", {
      value: {
        getData: () => oversized,
        items: [{ kind: "string", type: "text/plain" }],
      },
    });
    textarea.dispatchEvent(fitsPaste);
    await waitFor(() => expect(textarea.value).toBe(oversized));
    expect(getDraftContentById("new")).toBe(oversized);
  });

  it("focuses the textarea when clicking surface padding", () => {
    renderLandingInput();
    const textarea = screen.getByTestId("chat-input");
    const surface = screen.getByTestId("chat-input-surface");
    expect(document.activeElement).not.toBe(textarea);

    fireEvent.click(surface);
    expect(document.activeElement).toBe(textarea);
  });
});

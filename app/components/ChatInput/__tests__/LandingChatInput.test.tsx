import { render, screen, fireEvent } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposerStateProvider } from "@/app/contexts/ComposerState";
import {
  getDraftContentById,
  removeDraft,
  upsertDraft,
} from "@/lib/utils/client-storage";
import { LandingChatInput } from "../LandingChatInput";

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
  });

  it("restores saved 'new' draft, updates it on typing, and submits only on non-empty Enter", () => {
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

    // Clearing to whitespace blocks Enter submission and updates persisted draft
    fireEvent.change(textarea, { target: { value: "   " } });
    expect(getDraftContentById("new")).toBe("   ");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("send-button")).toBeDisabled();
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

import { ChevronDown } from "lucide-react";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";

interface ScrollToBottomButtonProps {
  onClick: () => void;
  hasMessages: boolean;
  isAtBottom: boolean;
  /** Inline sits beside the mobile goal pill; floating sits above the composer. */
  variant?: "floating" | "inline";
}

export const ScrollToBottomButton = ({
  onClick,
  hasMessages,
  isAtBottom,
  variant = "floating",
}: ScrollToBottomButtonProps) => {
  const { isTodoPanelExpanded } = useGlobalStateCoreCompat();

  const shouldShowScrollButton =
    hasMessages && !isAtBottom && !isTodoPanelExpanded;

  if (variant === "inline") {
    if (!shouldShowScrollButton) return null;
    return (
      <div className="animate-in fade-in-0 zoom-in-95 duration-150 motion-reduce:animate-none">
        <button
          type="button"
          onClick={onClick}
          className="relative flex size-9 items-center justify-center rounded-full border bg-background/95 shadow-sm transition-colors before:absolute before:-inset-x-1 before:-inset-y-0.5 before:content-[''] hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="Scroll to bottom"
          tabIndex={0}
        >
          <ChevronDown className="w-4 h-4 text-muted-foreground" />
        </button>
      </div>
    );
  }

  return (
    <div
      aria-hidden={!shouldShowScrollButton || undefined}
      className={`transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none ${
        shouldShowScrollButton
          ? "opacity-100 scale-100 translate-y-0"
          : "pointer-events-none opacity-0 scale-90 translate-y-2"
      }`}
    >
      <button
        type="button"
        onClick={onClick}
        disabled={!shouldShowScrollButton}
        className="bg-background border border-border rounded-full p-2 shadow-lg hover:shadow-xl transition-all duration-200 hover:scale-105 flex items-center justify-center"
        aria-label="Scroll to bottom"
        tabIndex={shouldShowScrollButton ? 0 : -1}
      >
        <ChevronDown className="w-4 h-4 text-muted-foreground" />
      </button>
    </div>
  );
};

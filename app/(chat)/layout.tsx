"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useConvexAuth } from "convex/react";
import Loading from "@/components/ui/loading";
import { SlowLoadingNotice } from "@/app/components/SlowLoadingNotice";
import { useHasAuthenticatedBefore } from "@/app/hooks/useHasAuthenticatedBefore";
import { ChatRoutePresentationProvider } from "@/app/contexts/ChatRoutePresentationContext";
import { useGlobalState } from "@/app/contexts/GlobalState";
import { useBillingEnabled } from "@/app/contexts/BillingAvailability";
import { usePricingDialog } from "@/app/hooks/usePricingDialog";
import { useTermsAcceptance } from "@/app/hooks/useTermsAcceptance";

const fullWidthShell = (
  <div className="h-dvh min-h-0 flex flex-col bg-background overflow-hidden">
    <div className="flex-1 flex flex-col items-center justify-center min-h-0">
      <Loading />
      <SlowLoadingNotice label="Connecting…" />
    </div>
  </div>
);

// Keep the authenticated chat sidebar/shell and pricing modals out of
// unauthenticated / bundles while preserving the hasAuthHint returning-user shell.
const ChatLayout = dynamic(
  () =>
    import("@/app/components/ChatLayout").then((module) => module.ChatLayout),
  {
    loading: () => (
      <div className="flex-1 flex flex-col items-center justify-center min-h-0">
        <Loading />
        <SlowLoadingNotice label="Connecting…" />
      </div>
    ),
  },
);

const TermsAcceptanceGate = dynamic(
  () =>
    import("@/app/components/TermsAcceptanceGate").then(
      (module) => module.TermsAcceptanceGate,
    ),
  { loading: () => fullWidthShell },
);

const PricingDialog = dynamic(() => import("@/app/components/PricingDialog"), {
  ssr: false,
});

const TeamPricingDialog = dynamic(
  () => import("@/app/components/TeamPricingDialog"),
  { ssr: false },
);

/**
 * Opens plans from the #pricing hash that every upgrade button sets. It mounts
 * with the signed-in shell, so all routes here share one dialog and a view is
 * recorded only once the dialog can show.
 */
function ChatPricingDialog() {
  const { subscription } = useGlobalState();
  const { showPricing, handleClosePricing, pricingContext } =
    usePricingDialog(subscription);
  const [hasOpenedPricing, setHasOpenedPricing] = useState(showPricing);
  if (showPricing && !hasOpenedPricing) {
    setHasOpenedPricing(true);
  }

  if (!hasOpenedPricing) return null;
  return (
    <PricingDialog
      isOpen={showPricing}
      onClose={handleClosePricing}
      context={pricingContext}
    />
  );
}

/**
 * Shared layout for every (chat) route. Renders the Chat Sidebar only when authenticated
 * so it stays mounted across navigations within the group. Returning users keep
 * the shell mounted during brief auth refreshes so active streams and
 * computer-sidebar state do not flash away.
 */
export default function ChatRouteLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const hasAuthHint = useHasAuthenticatedBefore();
  const { teamPricingDialogOpen, setTeamPricingDialogOpen } = useGlobalState();
  const billingEnabled = useBillingEnabled();
  const terms = useTermsAcceptance();
  const [hasOpenedTeamPricing, setHasOpenedTeamPricing] = useState(
    teamPricingDialogOpen,
  );
  if (teamPricingDialogOpen && !hasOpenedTeamPricing) {
    setHasOpenedTeamPricing(true);
  }

  // Client-side Next.js <Link> navigation from public pages (e.g. /pricing)
  // to /?selectedPlan=...#team-pricing-seat-selection updates location without
  // firing hashchange/popstate, so sync the dialog state when ChatRouteLayout mounts.
  useEffect(() => {
    if (
      billingEnabled &&
      terms.state.status !== "required" &&
      terms.state.status !== "checking" &&
      !teamPricingDialogOpen &&
      window.location.hash === "#team-pricing-seat-selection"
    ) {
      setTeamPricingDialogOpen(true);
    }
  }, [
    billingEnabled,
    setTeamPricingDialogOpen,
    teamPricingDialogOpen,
    terms.state.status,
  ]);

  // New accounts accept the Terms before the app mounts.
  if (terms.state.status === "required") {
    return (
      <TermsAcceptanceGate
        key={terms.state.kind}
        kind={terms.state.kind}
        onAccept={terms.accept}
      />
    );
  }
  if (terms.state.status === "checking") return fullWidthShell;

  if (isAuthenticated || (isLoading && hasAuthHint)) {
    return (
      <div className="h-dvh min-h-0 flex flex-col bg-background overflow-hidden">
        <ChatRoutePresentationProvider>
          <ChatLayout persistChatRoute>{children}</ChatLayout>
          {billingEnabled && <ChatPricingDialog />}
          {billingEnabled && hasOpenedTeamPricing && (
            <TeamPricingDialog
              isOpen={teamPricingDialogOpen}
              onClose={() => setTeamPricingDialogOpen(false)}
            />
          )}
        </ChatRoutePresentationProvider>
      </div>
    );
  }

  if (isLoading) {
    return fullWidthShell;
  }

  return (
    <div className="h-dvh min-h-0 flex flex-col bg-background overflow-hidden">
      {children}
    </div>
  );
}

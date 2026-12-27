"use client";

import { memo, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import {
  Settings,
  X,
  Shield,
  CircleUserRound,
  Database,
  Users,
  Infinity,
  Server,
  ChartNoAxesCombined,
  Gauge,
  KeyRound,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { PersonalizationTab } from "@/app/components/PersonalizationTab";
import { useIsMobile } from "@/hooks/use-mobile";
import { useGlobalState } from "@/app/contexts/GlobalState";
import { useSavedLogins } from "@/app/hooks/useSavedLogins";
import { useKeepMountedWhileClosing } from "@/app/hooks/useKeepMountedWhileClosing";
import { SavedLoginsTab } from "@/app/components/saved-logins/SavedLoginsTab";
import { useBillingEnabled } from "@/app/contexts/BillingAvailability";

function TabLoadingStatus({ label }: { label: string }) {
  return (
    <div role="status" className="text-sm text-muted-foreground">
      {label}
    </div>
  );
}

// Keep non-default settings tabs, vendor widgets, and sub-dialogs out of the
// initial SettingsDialog chunk.
const SecurityTab = dynamic(
  () => import("./SecurityTab").then((module) => module.SecurityTab),
  {
    ssr: false,
    loading: () => <TabLoadingStatus label="Loading security settings…" />,
  },
);

const DataControlsTab = dynamic(
  () => import("./DataControlsTab").then((module) => module.DataControlsTab),
  {
    ssr: false,
    loading: () => <TabLoadingStatus label="Loading data controls…" />,
  },
);

const AgentsTab = dynamic(
  () => import("./AgentsTab").then((module) => module.AgentsTab),
  {
    ssr: false,
    loading: () => <TabLoadingStatus label="Loading agent settings…" />,
  },
);

const RemoteControlTab = dynamic(
  () => import("./RemoteControlTab").then((module) => module.RemoteControlTab),
  {
    ssr: false,
    loading: () => <TabLoadingStatus label="Loading remote control…" />,
  },
);

const UsageTab = dynamic(
  () => import("./UsageTab").then((module) => module.UsageTab),
  {
    ssr: false,
    loading: () => <TabLoadingStatus label="Loading usage…" />,
  },
);

const ExtraUsageSection = dynamic(
  () =>
    import("./ExtraUsageSection").then((module) => module.ExtraUsageSection),
  {
    ssr: false,
    loading: () => <TabLoadingStatus label="Loading extra usage…" />,
  },
);

const TeamExtraUsageSection = dynamic(
  () =>
    import("./TeamExtraUsageSection").then(
      (module) => module.TeamExtraUsageSection,
    ),
  {
    ssr: false,
    loading: () => <TabLoadingStatus label="Loading team extra usage…" />,
  },
);

const TeamTab = dynamic(
  () => import("./TeamTab").then((module) => module.TeamTab),
  {
    ssr: false,
    loading: () => <TabLoadingStatus label="Loading team settings…" />,
  },
);

const AccountTab = dynamic(
  () => import("./AccountTab").then((module) => module.AccountTab),
  {
    ssr: false,
    loading: () => <TabLoadingStatus label="Loading account settings…" />,
  },
);

const ManageNotesDialog = dynamic(
  () =>
    import("./ManageNotesDialog").then((module) => module.ManageNotesDialog),
  { ssr: false },
);

const CustomizeHackerAIDialog = dynamic(
  () =>
    import("./CustomizeHackerAIDialog").then(
      (module) => module.CustomizeHackerAIDialog,
    ),
  { ssr: false },
);

const preloadSettingsTabChunk = (tabId: string, isTeam: boolean) => {
  switch (tabId) {
    case "Security":
      void import("./SecurityTab");
      break;
    case "Data controls":
      void import("./DataControlsTab");
      break;
    case "Agents":
      void import("./AgentsTab");
      break;
    case "Remote Control":
      void import("./RemoteControlTab");
      break;
    case "Usage":
      void import("./UsageTab");
      break;
    case "Extra Usage":
      void (isTeam
        ? import("./TeamExtraUsageSection")
        : import("./ExtraUsageSection"));
      break;
    case "Members":
      void import("./TeamTab");
      break;
    case "Account":
      void import("./AccountTab");
      break;
  }
};

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: string | null;
}

const SettingsDialogContent = ({
  open,
  onOpenChange,
  initialTab,
  onCustomInstructions,
  onManageNotes,
}: SettingsDialogProps & {
  onCustomInstructions: () => void;
  onManageNotes: () => void;
}) => {
  const [activeTab, setActiveTab] = useState("Personalization");
  const [prevOpen, setPrevOpen] = useState(false);
  const isMobile = useIsMobile();
  const { subscription } = useGlobalState();
  const { user, organizationId, role, roles } = useAuth();
  const roleScope = `${user?.id ?? ""}:${organizationId ?? ""}`;
  const roleIsAdmin =
    subscription === "team" &&
    (role === "admin" || Boolean(roles?.includes("admin")));
  const [refreshedTeamAdmin, setRefreshedTeamAdmin] = useState<{
    scope: string;
    isAdmin: boolean;
  } | null>(null);
  const savedLogins = useSavedLogins(open);

  // Re-check current membership role via lightweight endpoint when Settings
  // opens for team users so mid-session promotions/demotions take effect
  // without issuing the heavy /api/team/members roster + Stripe fan-out.
  useEffect(() => {
    if (!open || subscription !== "team") return;
    const controller = new AbortController();

    fetch("/api/team/role", { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!controller.signal.aborted && typeof data?.isAdmin === "boolean") {
          setRefreshedTeamAdmin({ scope: roleScope, isAdmin: data.isAdmin });
        }
      })
      .catch(() => {
        // Keep seeded session role on transient error; server routes enforce admin.
      });

    return () => controller.abort();
  }, [open, subscription, roleScope]);

  const isTeamAdmin =
    subscription === "team" &&
    (refreshedTeamAdmin?.scope === roleScope
      ? refreshedTeamAdmin.isAdmin
      : roleIsAdmin);

  const billingEnabled = useBillingEnabled();
  // Base tabs visible to all users
  const baseTabs = [
    { id: "Personalization", label: "Personalization", icon: Settings },
    { id: "Security", label: "Security", icon: Shield },
    { id: "Data controls", label: "Data controls", icon: Database },
  ];

  // Shared tabs for all users with agent mode access
  const agentsTab = { id: "Agents", label: "Agents", icon: Infinity };
  // Existing logins stay listed (and deletable) with the flag off.
  const savedLoginsTabs =
    savedLogins.enabled || savedLogins.logins?.length
      ? [{ id: "Saved logins", label: "Saved logins", icon: KeyRound }]
      : [];
  const localSandboxTab = {
    id: "Remote Control",
    label: "Remote Control",
    icon: Server,
  };
  // Tabs only for paid users
  const usageTab = { id: "Usage", label: "Usage", icon: ChartNoAxesCombined };
  const extraUsageTab = {
    id: "Extra Usage",
    label: "Extra Usage",
    icon: Gauge,
  };
  const membersTab = { id: "Members", label: "Members", icon: Users };
  const accountTab = { id: "Account", label: "Account", icon: CircleUserRound };

  // Extra Usage sells credits, so it needs a deployment that can bill.
  const tabs =
    subscription === "team"
      ? [
          ...baseTabs,
          agentsTab,
          ...savedLoginsTabs,
          localSandboxTab,
          usageTab,
          ...(isTeamAdmin && billingEnabled ? [extraUsageTab] : []),
          membersTab,
          accountTab,
        ]
      : subscription !== "free"
        ? [
            ...baseTabs,
            agentsTab,
            ...savedLoginsTabs,
            localSandboxTab,
            usageTab,
            ...(billingEnabled ? [extraUsageTab] : []),
            accountTab,
          ]
        : [
            ...baseTabs,
            agentsTab,
            ...savedLoginsTabs,
            localSandboxTab,
            accountTab,
          ];

  const normalizedInitialTab = initialTab ?? null;
  const canShowInitialTab = normalizedInitialTab
    ? tabs.some((t) => t.id === normalizedInitialTab)
    : false;
  const [prevInitialTab, setPrevInitialTab] = useState<string | null>(null);
  const [prevCanShowInitialTab, setPrevCanShowInitialTab] = useState(false);

  if (
    normalizedInitialTab &&
    canShowInitialTab &&
    ((open && !prevOpen) ||
      (open && normalizedInitialTab !== prevInitialTab) ||
      (open && canShowInitialTab !== prevCanShowInitialTab))
  ) {
    setActiveTab(normalizedInitialTab);
  }
  if (normalizedInitialTab !== prevInitialTab) {
    setPrevInitialTab(normalizedInitialTab);
  }
  if (canShowInitialTab !== prevCanShowInitialTab) {
    setPrevCanShowInitialTab(canShowInitialTab);
  }
  if (open !== prevOpen) {
    setPrevOpen(open);
  }

  const handleCustomInstructions = onCustomInstructions;

  // const handleManageMemories = () => {
  //   setShowMemoriesDialog(true);
  // };

  const handleManageNotes = onManageNotes;

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          data-testid="settings-dialog"
          className="w-[380px] max-w-[98%] md:w-[95vw] md:max-w-[920px] max-h-[95%] md:h-[672px] p-0 overflow-hidden rounded-[20px]"
          showCloseButton={!isMobile}
        >
          {/* Accessibility: Always include DialogTitle */}
          <DialogTitle className="sr-only">Settings</DialogTitle>

          {isMobile && (
            <div className="relative z-10 p-0">
              <div className="flex items-center justify-between px-4 py-3 border-b">
                <h3 className="text-lg font-semibold">Settings</h3>
                <div
                  className="flex h-7 w-7 items-center justify-center cursor-pointer rounded-md hover:bg-muted"
                  onClick={() => onOpenChange(false)}
                >
                  <X className="size-5" />
                </div>
              </div>
            </div>
          )}

          <div
            className={`flex ${isMobile ? "flex-col" : "flex-row"} ${isMobile ? "h-[80dvh]" : "h-[672px]"} max-h-[90vh] min-h-0`}
          >
            {/* Tabs */}
            <div
              className={`${isMobile ? "overflow-x-auto md:overflow-x-visible border-r pb-2 md:pb-0 relative" : "md:w-[221px] border-r"}`}
            >
              {!isMobile && (
                <div className="items-center hidden px-5 pt-5 pb-3 md:flex">
                  <div className="flex">
                    {/* Logo space - not adding logo as requested */}
                  </div>
                </div>
              )}
              <div className="relative flex w-full">
                <div className="flex-1 flex items-start self-stretch px-3 w-full pb-0 border-b md:border-b-0 md:flex-col md:gap-3 md:px-2 max-md:gap-2.5">
                  <div className="flex md:gap-0.5 gap-2.5 md:flex-col items-start self-stretch flex-wrap md:flex-nowrap">
                    {tabs.map((tab) => {
                      const IconComponent = tab.icon;
                      return (
                        <button
                          key={tab.id}
                          data-testid={`settings-tab-${tab.id.toLowerCase().replace(/\s+/g, "-")}`}
                          type="button"
                          onPointerEnter={() =>
                            preloadSettingsTabChunk(
                              tab.id,
                              subscription === "team",
                            )
                          }
                          onFocus={() =>
                            preloadSettingsTabChunk(
                              tab.id,
                              subscription === "team",
                            )
                          }
                          onClick={() => setActiveTab(tab.id)}
                          className={`group flex items-center gap-1.5 px-1 py-2 text-sm leading-5 max-md:whitespace-nowrap md:h-12 md:gap-2.5 md:self-stretch md:px-4 md:rounded-lg hover:bg-muted transition-colors ${
                            activeTab === tab.id
                              ? `${isMobile ? "font-medium" : "bg-muted font-medium"}`
                              : ""
                          } ${isMobile && activeTab === tab.id ? "relative" : ""}`}
                        >
                          {!isMobile && (
                            <div className="flex items-center justify-center">
                              <IconComponent className="h-5 w-5" />
                            </div>
                          )}
                          <div className="flex min-w-0 grow items-center">
                            <div className="truncate">{tab.label}</div>
                          </div>
                          {isMobile && activeTab === tab.id && (
                            <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-foreground"></div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>

            {/* Content area */}
            <div className="flex flex-col items-start self-stretch flex-1 overflow-hidden min-h-0">
              {!isMobile && (
                <div className="gap-1 items-center px-6 py-5 hidden md:flex self-stretch border-b">
                  <h3 className="text-lg font-medium">{activeTab}</h3>
                </div>
              )}
              <div className="flex-1 self-stretch items-start overflow-y-auto px-4 pt-4 pb-4 md:px-6 md:pt-4 min-h-0">
                <div
                  key={activeTab}
                  className="animate-in fade-in-0 duration-150 motion-reduce:animate-none"
                >
                  {activeTab === "Personalization" && (
                    <PersonalizationTab
                      onCustomInstructions={handleCustomInstructions}
                      // onManageMemories={handleManageMemories}
                      onManageNotes={handleManageNotes}
                      subscription={subscription}
                    />
                  )}

                  {activeTab === "Security" && <SecurityTab />}

                  {activeTab === "Data controls" && <DataControlsTab />}

                  {activeTab === "Agents" && <AgentsTab />}

                  {activeTab === "Saved logins" && (
                    <SavedLoginsTab onClose={() => onOpenChange(false)} />
                  )}

                  {activeTab === "Remote Control" && <RemoteControlTab />}

                  {activeTab === "Usage" && <UsageTab />}

                  {activeTab === "Extra Usage" && (
                    <div className="space-y-2">
                      {subscription === "team" ? (
                        <TeamExtraUsageSection />
                      ) : (
                        <ExtraUsageSection />
                      )}
                    </div>
                  )}

                  {activeTab === "Members" && <TeamTab />}

                  {activeTab === "Account" && (
                    <AccountTab teamAdminOverride={isTeamAdmin} />
                  )}
                </div>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
};

const SettingsDialog = memo(function SettingsDialog(
  props: SettingsDialogProps,
) {
  const shouldMountContent = useKeepMountedWhileClosing(props.open);
  const [showCustomizeDialog, setShowCustomizeDialog] = useState(false);
  const [hasOpenedCustomizeDialog, setHasOpenedCustomizeDialog] =
    useState(false);
  const [showNotesDialog, setShowNotesDialog] = useState(false);
  const [hasOpenedNotesDialog, setHasOpenedNotesDialog] = useState(false);

  const handleCustomInstructions = () => {
    setHasOpenedCustomizeDialog(true);
    setShowCustomizeDialog(true);
  };

  const handleManageNotes = () => {
    setHasOpenedNotesDialog(true);
    setShowNotesDialog(true);
  };

  return (
    <>
      {shouldMountContent && (
        <SettingsDialogContent
          {...props}
          onCustomInstructions={handleCustomInstructions}
          onManageNotes={handleManageNotes}
        />
      )}

      {hasOpenedNotesDialog && (
        <ManageNotesDialog
          open={showNotesDialog}
          onOpenChange={setShowNotesDialog}
        />
      )}

      {/* Customize HackerAI Dialog */}
      {hasOpenedCustomizeDialog && (
        <CustomizeHackerAIDialog
          open={showCustomizeDialog}
          onOpenChange={setShowCustomizeDialog}
        />
      )}
    </>
  );
});

export { SettingsDialog };

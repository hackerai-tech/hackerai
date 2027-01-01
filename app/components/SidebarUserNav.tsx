"use client";

import React, { useState, useEffect } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { useAction, useQuery } from "convex/react";
import useSWR from "swr";
import { api } from "@/convex/_generated/api";
import {
  Activity,
  LogOut,
  Sparkle,
  LifeBuoy,
  Keyboard,
  ChevronRight,
  Settings,
  CircleUserRound,
  Gauge,
  Download,
  ExternalLink,
  RefreshCw,
  Gift,
  ShieldCheck,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { useBillingEnabled } from "@/app/contexts/BillingAvailability";
import { getUserInitials } from "./user-initials";
import { redirectToPricing } from "../hooks/usePricingDialog";
import { useIsMobile } from "@/hooks/use-mobile";
import { useIsStandalone } from "@/hooks/use-is-standalone";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from "@/components/ui/dropdown-menu";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { clientLogout } from "@/lib/utils/logout";
import {
  openSettingsDialog,
  preloadSettingsDialog,
} from "@/lib/utils/settings-dialog";
import {
  formatShortcut,
  openKeyboardShortcuts,
} from "@/lib/keyboard-shortcuts";
import { useShortcutPlatform } from "@/hooks/use-shortcut-platform";
import {
  TEAM_EXTRA_USAGE_STATUS_SWR_KEY,
  fetchTeamExtraUsageStatus,
} from "@/lib/billing/team-extra-usage-status";
import { ReferralRewardDialog } from "./ReferralRewardDialog";

const NEXT_PUBLIC_HELP_CENTER_URL =
  process.env.NEXT_PUBLIC_HELP_CENTER_URL || "https://help.hackerai.co/en/";

const STATUS_PAGE_URL = "https://status.hackerai.co/";

const GithubIcon = ({ className, ...props }: React.SVGProps<SVGSVGElement>) => (
  <svg viewBox="0 0 24 24" fill="currentColor" className={className} {...props}>
    <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
  </svg>
);

const XIcon = ({ className, ...props }: React.SVGProps<SVGSVGElement>) => (
  <svg viewBox="0 0 24 24" fill="currentColor" className={className} {...props}>
    <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
  </svg>
);

// Upgrade banner component
const UpgradeBanner = ({ isCollapsed }: { isCollapsed: boolean }) => {
  const { isCheckingProPlan, subscription } = useGlobalStateCoreCompat();
  const billingEnabled = useBillingEnabled();
  const isProUser = subscription !== "free";

  // Don't show for pro users, while checking, or where plans cannot be bought
  if (!billingEnabled || isCheckingProPlan || isProUser) {
    return null;
  }

  const handleUpgrade = () => {
    redirectToPricing({
      surface: "sidebar_upgrade_banner",
      source: "sidebar",
      from_tier: subscription,
      cta_text: "View plans",
    });
  };

  if (isCollapsed) {
    return (
      <div className="mb-1">
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                data-testid="upgrade-button-collapsed"
                variant="secondary"
                size="sm"
                className="h-8 w-full border-0 bg-premium-bg px-2 text-premium-text hover:bg-premium-hover"
                onClick={handleUpgrade}
                aria-label="View plans"
              >
                <Zap className="size-4 fill-current" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right">
              <p>View plans</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
    );
  }

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={handleUpgrade}
        aria-label="View upgrade plans"
        className="bg-muted/50 hover:bg-muted/80 border-sidebar-border hover:border-violet-500/70 dark:hover:border-violet-400/70 flex w-full cursor-pointer items-center gap-3 rounded-xl border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="text-foreground truncate text-sm font-medium leading-none">
            View plans
          </p>
          <p className="text-muted-foreground truncate text-xs">
            Unlock more features
          </p>
        </div>
        <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-premium-bg text-premium-text">
          <Zap className="size-4 fill-current" />
        </div>
      </button>
    </div>
  );
};

const SidebarUserNav = ({ isCollapsed = false }: { isCollapsed?: boolean }) => {
  const { user, organizationId, loading: authLoading } = useAuth();
  const isMac = useShortcutPlatform();
  const { subscription } = useGlobalStateCoreCompat();
  const billingEnabled = useBillingEnabled();
  const [menuOpen, setMenuOpen] = useState(false);
  const [rateLimitsExpanded, setRateLimitsExpanded] = useState(false);
  const [referralDialogOpen, setReferralDialogOpen] = useState(false);
  // undefined while loading, null when the load failed.
  const [tokenUsage, setTokenUsage] = useState<
    | {
        monthly: {
          remaining: number;
          limit: number;
          used: number;
          usagePercentage: number;
          resetTime: string | null;
        };
        monthlyBudgetUsd: number;
      }
    | null
    | undefined
  >();
  const isMobile = useIsMobile();
  const isStandalone = useIsStandalone();
  const isPaidUser = subscription !== "free";
  const isTeam = subscription === "team";
  const usageVisible = isPaidUser && menuOpen && rateLimitsExpanded;

  const getAgentRateLimitStatus = useAction(
    api.rateLimitStatus.getAgentRateLimitStatus,
  );

  // Only subscribe to extra-usage balance and customization while a paid user
  // has the account menu open so closed sidebars receive zero WS updates.
  // Team chats draw on the shared team pool, never on the personal balance.
  const shouldLoadExtraUsage =
    Boolean(user) && isPaidUser && !isTeam && menuOpen;
  const extraUsageSettings = useQuery(
    api.extraUsage.getExtraUsageSettings,
    shouldLoadExtraUsage ? {} : "skip",
  );
  const userCustomization = useQuery(
    api.userCustomization.getUserCustomization,
    shouldLoadExtraUsage ? {} : "skip",
  );
  const { data: teamExtraUsage, error: teamExtraUsageError } = useSWR(
    isTeam && usageVisible && user && !authLoading
      ? ([
          TEAM_EXTRA_USAGE_STATUS_SWR_KEY,
          user.id,
          organizationId ?? null,
          subscription,
        ] as const)
      : null,
    fetchTeamExtraUsageStatus,
    // Reopening the menu quickly must still load the current team balance.
    { dedupingInterval: 0 },
  );
  const teamExtraUsageNotice = !isTeam
    ? null
    : !teamExtraUsage
      ? teamExtraUsageError
        ? "Unable to load"
        : "Loading..."
      : teamExtraUsage.enabled && teamExtraUsage.memberDisabled
        ? "Paused"
        : null;
  const hasMemberLimit = teamExtraUsage?.memberMonthlyLimitDollars != null;
  const extraUsage = isTeam
    ? {
        enabled: teamExtraUsage?.enabled ?? false,
        balanceLabel: "Team balance",
        balanceDollars: teamExtraUsage?.balanceDollars ?? 0,
        spentLabel: hasMemberLimit ? "Your share" : "This month",
        spentDollars:
          (hasMemberLimit
            ? teamExtraUsage?.memberMonthlySpentDollars
            : teamExtraUsage?.monthlySpentDollars) ?? 0,
        limitDollars: hasMemberLimit
          ? teamExtraUsage?.memberMonthlyLimitDollars
          : teamExtraUsage?.monthlyCapDollars,
      }
    : {
        enabled: userCustomization?.extra_usage_enabled ?? false,
        balanceLabel: "Extra balance",
        balanceDollars: extraUsageSettings?.balanceDollars ?? 0,
        spentLabel: "This month",
        spentDollars: extraUsageSettings?.monthlySpentDollars ?? 0,
        limitDollars: extraUsageSettings?.monthlyCapDollars,
      };

  // Usage moves while the menu is closed, so load it on every open.
  useEffect(() => {
    if (!usageVisible) return;
    let active = true;
    getAgentRateLimitStatus({ subscription }).then(
      (status) => {
        if (active) setTokenUsage(status);
      },
      () => {
        if (active) setTokenUsage(null);
      },
    );
    return () => {
      active = false;
      setTokenUsage(undefined);
    };
  }, [usageVisible, subscription, getAgentRateLimitStatus]);

  if (!user) return null;

  const handleLogOut = () => {
    clientLogout();
  };

  const handleHelpCenter = () => {
    const newWindow = window.open(
      NEXT_PUBLIC_HELP_CENTER_URL,
      "_blank",
      "noopener,noreferrer",
    );
    if (newWindow) {
      newWindow.opener = null;
    }
  };

  const handleTrustPage = () => {
    const newWindow = window.open("/trust", "_blank", "noopener,noreferrer");
    if (newWindow) {
      newWindow.opener = null;
    }
  };

  const handleStatusPage = () => {
    const newWindow = window.open(
      STATUS_PAGE_URL,
      "_blank",
      "noopener,noreferrer",
    );
    if (newWindow) {
      newWindow.opener = null;
    }
  };

  const handleGitHub = () => {
    const newWindow = window.open(
      "https://github.com/hackerai-tech/hackerai",
      "_blank",
      "noopener,noreferrer",
    );
    if (newWindow) {
      newWindow.opener = null;
    }
  };

  const handleXCom = () => {
    const newWindow = window.open(
      "https://x.com/PentestGPT",
      "_blank",
      "noopener,noreferrer",
    );
    if (newWindow) {
      newWindow.opener = null;
    }
  };

  const getDisplayName = () => {
    if (user.firstName && user.lastName) {
      return `${user.firstName} ${user.lastName}`;
    }
    return user.firstName || user.lastName || "User";
  };

  const includedUsageRemainingPercentage =
    tokenUsage && tokenUsage.monthly.limit > 0
      ? Math.round(
          (tokenUsage.monthly.remaining / tokenUsage.monthly.limit) * 100,
        )
      : 0;

  return (
    <div className="relative">
      <ReferralRewardDialog
        open={referralDialogOpen}
        onOpenChange={setReferralDialogOpen}
      />

      {/* Upgrade banner above user nav */}
      <UpgradeBanner isCollapsed={isCollapsed} />

      <DropdownMenu
        open={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open);
          if (open) preloadSettingsDialog();
        }}
      >
        <DropdownMenuTrigger asChild>
          {isCollapsed ? (
            /* Collapsed state - only show avatar */
            <div className="mb-1">
              <button
                data-testid="user-menu-button-collapsed"
                type="button"
                className="flex items-center justify-center p-2 cursor-pointer hover:bg-sidebar-accent/50 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring w-full"
                aria-haspopup="menu"
                aria-label={`Open user menu for ${getDisplayName()}`}
                onPointerEnter={preloadSettingsDialog}
                onFocus={preloadSettingsDialog}
              >
                <Avatar data-testid="user-avatar" className="h-7 w-7">
                  <AvatarImage
                    src={user.profilePictureUrl || undefined}
                    alt={getDisplayName()}
                  />
                  <AvatarFallback className="text-xs">
                    {getUserInitials(user)}
                  </AvatarFallback>
                </Avatar>
              </button>
            </div>
          ) : (
            /* Expanded state - show full user info */
            <button
              data-testid="user-menu-button"
              type="button"
              className="flex items-center gap-3 p-3 cursor-pointer hover:bg-sidebar-accent/50 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring w-full text-left"
              aria-haspopup="menu"
              aria-label={`Open user menu for ${getDisplayName()}`}
              onPointerEnter={preloadSettingsDialog}
              onFocus={preloadSettingsDialog}
            >
              <Avatar data-testid="user-avatar" className="h-7 w-7">
                <AvatarImage
                  src={user.profilePictureUrl || undefined}
                  alt={getDisplayName()}
                />
                <AvatarFallback className="text-xs">
                  {getUserInitials(user)}
                </AvatarFallback>
              </Avatar>
              <div className="flex-1 min-w-0 overflow-hidden whitespace-nowrap">
                <div className="text-sm font-medium text-sidebar-foreground truncate">
                  {getDisplayName()}
                </div>
                <div
                  data-testid="subscription-badge"
                  className="text-xs text-sidebar-accent-foreground truncate"
                >
                  {subscription === "ultra"
                    ? "Ultra"
                    : subscription === "team"
                      ? "Team"
                      : subscription === "pro-plus"
                        ? "Pro+"
                        : subscription === "pro"
                          ? "Pro"
                          : "Free"}
                </div>
              </div>
            </button>
          )}
        </DropdownMenuTrigger>

        <DropdownMenuContent
          className="w-[calc(var(--radix-dropdown-menu-trigger-width)-12px)] min-w-[240px] rounded-2xl py-1.5"
          align="center"
          side="top"
          sideOffset={0}
        >
          <DropdownMenuLabel className="font-normal py-1.5">
            <div className="flex items-center space-x-2">
              <CircleUserRound className="h-4 w-4 text-muted-foreground flex-shrink-0" />
              <p
                data-testid="user-email"
                className="leading-none text-muted-foreground truncate min-w-0 text-sm"
              >
                {user.email}
              </p>
            </div>
          </DropdownMenuLabel>

          <DropdownMenuSeparator />

          {billingEnabled &&
            (subscription === "pro" || subscription === "pro-plus") && (
              <DropdownMenuItem
                data-testid="upgrade-menu-item"
                onClick={() =>
                  redirectToPricing({
                    surface: "sidebar_user_menu",
                    source: "account_menu",
                    from_tier: subscription,
                    cta_text: "Upgrade Plan",
                  })
                }
                className="py-1.5"
              >
                <Sparkle className="mr-2 h-4 w-4 text-foreground" />
                <span>Upgrade Plan</span>
              </DropdownMenuItem>
            )}

          {isPaidUser && (
            <DropdownMenuItem
              data-testid="referral-menu-item"
              onSelect={() => setReferralDialogOpen(true)}
              className="py-1.5"
            >
              <Gift className="mr-2 h-4 w-4 text-foreground" />
              <span>Refer a friend</span>
            </DropdownMenuItem>
          )}

          {isPaidUser && (
            <div>
              <DropdownMenuItem
                onSelect={(e) => {
                  e.preventDefault();
                  setRateLimitsExpanded(!rateLimitsExpanded);
                }}
                className="py-1.5"
              >
                <Gauge className="mr-2 h-4 w-4 text-foreground" />
                <span className="flex-1">Usage</span>
                <ChevronRight
                  className={`ml-auto h-4 w-4 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${
                    rateLimitsExpanded ? "rotate-90" : ""
                  }`}
                />
              </DropdownMenuItem>
              {rateLimitsExpanded && (
                <div className="px-3 pb-2 space-y-0.5 animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none">
                  {tokenUsage === undefined ? (
                    <div className="flex items-center gap-2 py-1.5 text-sm text-muted-foreground">
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                      <span>Loading...</span>
                    </div>
                  ) : tokenUsage ? (
                    <>
                      <div className="flex items-center justify-between py-1.5 text-sm">
                        <span className="text-muted-foreground">Included</span>
                        <div className="flex items-center gap-3 tabular-nums text-muted-foreground">
                          <span>{includedUsageRemainingPercentage}% left</span>
                          {tokenUsage.monthly.resetTime && (
                            <span>
                              {new Date(
                                tokenUsage.monthly.resetTime,
                              ).toLocaleDateString(undefined, {
                                month: "short",
                                day: "numeric",
                              })}
                            </span>
                          )}
                        </div>
                      </div>
                      {teamExtraUsageNotice && (
                        <div className="flex items-center justify-between py-1.5 text-sm text-muted-foreground">
                          <span>Team extra usage</span>
                          <span>{teamExtraUsageNotice}</span>
                        </div>
                      )}
                      {extraUsage.enabled && !teamExtraUsageNotice && (
                        <>
                          <div className="flex items-center justify-between py-1.5 text-sm">
                            <span className="text-muted-foreground">
                              {extraUsage.balanceLabel}
                            </span>
                            <span className="min-w-0 text-right tabular-nums text-muted-foreground">
                              ${extraUsage.balanceDollars.toFixed(2)} available
                            </span>
                          </div>
                          <div className="flex items-center justify-between py-1.5 text-sm">
                            <span className="shrink-0 text-muted-foreground">
                              {extraUsage.spentLabel}
                            </span>
                            <div className="ml-3 flex min-w-0 flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 text-right tabular-nums text-muted-foreground">
                              <span>
                                ${extraUsage.spentDollars.toFixed(2)} spent
                              </span>
                              <span className="text-muted-foreground/60">
                                /
                              </span>
                              <span>
                                {extraUsage.limitDollars != null
                                  ? `$${extraUsage.limitDollars.toFixed(2)} limit`
                                  : "No limit"}
                              </span>
                            </div>
                          </div>
                        </>
                      )}
                    </>
                  ) : (
                    <div className="py-1.5 text-sm text-muted-foreground">
                      Unable to load usage
                    </div>
                  )}
                  {billingEnabled && (
                    <button
                      onClick={() => openSettingsDialog("Extra Usage")}
                      className="-mx-3 px-3 w-[calc(100%+1.5rem)] flex items-center gap-2.5 py-1.5 rounded-md text-left text-sm hover:bg-muted transition-colors"
                      aria-label="Open extra usage settings"
                      tabIndex={0}
                    >
                      <span className="flex-1">Extra usage</span>
                      <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <DropdownMenuItem
            data-testid="settings-button"
            onClick={() => openSettingsDialog()}
            className="py-1.5"
          >
            <Settings className="mr-2 h-4 w-4 text-foreground" />
            <span>Settings</span>
          </DropdownMenuItem>

          {!isStandalone && (
            <DropdownMenuItem asChild className="py-1.5">
              <Link href="/download">
                <Download className="mr-2 h-4 w-4 text-foreground" />
                <span>{isMobile ? "Install App" : "Download App"}</span>
              </Link>
            </DropdownMenuItem>
          )}

          <DropdownMenuSeparator />

          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-4 cursor-pointer py-1.5">
              <LifeBuoy className="h-4 w-4 text-foreground" />
              <span>Help</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent
              sideOffset={4}
              collisionPadding={8}
              className="rounded-2xl"
            >
              <DropdownMenuItem
                onSelect={() => requestAnimationFrame(openKeyboardShortcuts)}
                className="gap-3 py-1.5"
              >
                <Keyboard className="h-4 w-4 text-foreground" />
                <span>Keyboard shortcuts</span>
                <DropdownMenuShortcut>
                  {formatShortcut("shortcuts", isMac)}
                </DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={handleHelpCenter} className="py-1.5">
                <LifeBuoy className="mr-2 h-4 w-4 text-foreground" />
                <span>Help Center</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handleStatusPage} className="py-1.5">
                <Activity className="mr-2 h-4 w-4 text-foreground" />
                <span>Status Page</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handleTrustPage} className="py-1.5">
                <ShieldCheck className="mr-2 h-4 w-4 text-foreground" />
                <span>Security &amp; Trust</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handleGitHub} className="py-1.5">
                <GithubIcon className="mr-2 h-4 w-4 text-foreground" />
                <span>Source Code</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handleXCom} className="py-1.5">
                <XIcon className="mr-2 h-4 w-4 text-foreground" />
                <span>Social</span>
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          <DropdownMenuItem
            data-testid="logout-button"
            onClick={handleLogOut}
            className="py-1.5"
          >
            <LogOut className="mr-2 h-4 w-4 text-foreground" />
            <span>Log out</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
};

export default SidebarUserNav;

"use client";

import { Check, ChevronDown, ChevronRight, Loader2, Lock } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { useId, useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import useSWR from "swr";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { api } from "@/convex/_generated/api";
import {
  canUseMaxModel,
  normalizeMaxModelForSubscription,
  normalizeSelectedModelForSubscription,
  type ChatMode,
  type SelectedModel,
  type SubscriptionTier,
} from "@/types/chat";
import {
  TEAM_EXTRA_USAGE_STATUS_SWR_KEY,
  fetchTeamExtraUsageStatus,
  isTeamExtraUsageAvailable,
} from "@/lib/billing/team-extra-usage-status";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { useBillingEnabled } from "@/app/contexts/BillingAvailability";
import { useIsMobile } from "@/hooks/use-mobile";
import { redirectToPricing } from "@/app/hooks/usePricingDialog";
import { openSettingsDialog } from "@/lib/utils/settings-dialog";

import { CostIndicator } from "./ModelSelector/CostIndicator";
import {
  AGENT_MODEL_OPTIONS,
  AUTO_MODEL_DESCRIPTION,
  type ModelOption,
} from "./ModelSelector/constants";

// ── Shared sub-components ──────────────────────────────────────────

interface ModelSelectorProps {
  value: SelectedModel;
  onChange: (model: SelectedModel) => void;
  mode: ChatMode;
}

const isMaxModel = (model: SelectedModel): boolean => model === "hackerai-max";

const canUnlockMaxWithExtraUsage = (subscription: SubscriptionTier): boolean =>
  subscription === "pro" || subscription === "team";

// Pro+ and Ultra include Max, so only Pro chooses between Extra Usage and a plan.
const canChoosePersonalMaxAccessPath = (
  subscription: SubscriptionTier,
): boolean => subscription === "pro";

const isModelLockedForSubscription = (
  subscription: SubscriptionTier,
  model: SelectedModel,
  extraUsageAvailable = false,
): boolean =>
  subscription === "free" ||
  (isMaxModel(model) && !canUseMaxModel(subscription, { extraUsageAvailable }));

const getLockedModelCta = (
  model: SelectedModel,
  subscription: SubscriptionTier,
  isTeamNonAdmin = false,
): string => {
  if (isMaxModel(model) && canUnlockMaxWithExtraUsage(subscription)) {
    return isTeamNonAdmin ? "View Team Extra Usage" : "Set up Extra Usage";
  }
  return isMaxModel(model) ? "Upgrade to Pro+ or Ultra" : "Upgrade your plan";
};

const getLockedModelAnnouncement = (
  model: SelectedModel,
  subscription: SubscriptionTier,
  isTeamNonAdmin = false,
): string => {
  if (isMaxModel(model) && canChoosePersonalMaxAccessPath(subscription)) {
    return "Use Extra Usage or upgrade to Pro+ or Ultra for Max mode";
  }

  return `${getLockedModelCta(model, subscription, isTeamNonAdmin)}${
    isMaxModel(model) ? " for Max mode" : " to unlock"
  }`;
};

const MAX_PLAN_UPGRADE_CTA = "Upgrade plan";

const openMaxPlanUpgrade = ({
  mobile,
  subscription,
}: {
  mobile: boolean;
  subscription: SubscriptionTier;
}) => {
  redirectToPricing({
    surface: mobile ? "model_selector_mobile" : "model_selector",
    source: "max_model_gate",
    from_tier: subscription,
    cta_text: MAX_PLAN_UPGRADE_CTA,
  });
};

const handleLockedModelCta = ({
  mobile,
  option,
  subscription,
  isTeamNonAdmin = false,
}: {
  mobile: boolean;
  option: ModelOption;
  subscription: SubscriptionTier;
  isTeamNonAdmin?: boolean;
}) => {
  const maxLocked = isMaxModel(option.id);
  if (maxLocked && canUnlockMaxWithExtraUsage(subscription)) {
    openSettingsDialog(isTeamNonAdmin ? "Usage" : "Extra Usage");
    return;
  }

  redirectToPricing({
    surface: mobile ? "model_selector_mobile" : "model_selector",
    source: maxLocked ? "max_model_gate" : "locked_model_option",
    from_tier: subscription,
    cta_text: getLockedModelCta(option.id, subscription, isTeamNonAdmin),
  });
};

const optionRowClassName = (mobile: boolean) =>
  `group w-full flex items-center gap-2.5 px-2.5 rounded-lg text-left transition-colors select-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
    mobile ? "py-3" : "py-2"
  }`;

const OptionText = ({
  label,
  description,
  descriptionId,
  isSelected,
  children,
}: {
  label: string;
  description: string;
  descriptionId?: string;
  isSelected: boolean;
  children?: ReactNode;
}) => (
  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
    <div className="flex items-center gap-1.5">
      <span
        className={`text-sm font-medium leading-5 transition-colors ${
          isSelected ? "text-accent-foreground" : "text-popover-foreground"
        }`}
      >
        {label}
      </span>
      {children}
    </div>
    <span
      id={descriptionId}
      className="text-[13px] leading-[18px] text-muted-foreground"
    >
      {description}
    </span>
  </div>
);

// A fixed slot keeps names and descriptions aligned whether or not a row shows
// a check, lock or spinner.
const OptionStatusSlot = ({ children }: { children?: ReactNode }) => (
  <span className="flex size-4 shrink-0 items-center justify-center">
    {children}
  </span>
);

const AutoOptionButton = ({
  isSelected,
  onSelect,
  mobile = false,
}: {
  isSelected: boolean;
  onSelect: () => void;
  mobile?: boolean;
}) => (
  <button
    type="button"
    onClick={onSelect}
    aria-pressed={isSelected}
    className={`${optionRowClassName(mobile)} cursor-pointer ${
      isSelected
        ? "bg-accent text-accent-foreground"
        : "hover:bg-muted active:bg-muted"
    }`}
  >
    <OptionText
      label="Auto"
      description={AUTO_MODEL_DESCRIPTION}
      isSelected={isSelected}
    />
    <OptionStatusSlot>
      {isSelected ? <Check className="h-3.5 w-3.5" /> : null}
    </OptionStatusSlot>
  </button>
);

const ModelOptionButton = ({
  option,
  isSelected,
  isLocked,
  isPending,
  subscription,
  isTeamNonAdmin,
  onSelect,
  mobile = false,
}: {
  option: ModelOption;
  isSelected: boolean;
  isLocked: boolean;
  isPending: boolean;
  subscription: SubscriptionTier;
  isTeamNonAdmin: boolean;
  onSelect: (option: ModelOption) => void;
  mobile?: boolean;
}) => {
  const descriptionId = useId();
  // Pending and locked rows replace their name with the gate announcement, so
  // their visible description is attached as the accessible description.
  const announcement = isPending
    ? `${option.label}. Checking Extra Usage for Max mode.`
    : isLocked
      ? `${option.label}. ${getLockedModelAnnouncement(option.id, subscription, isTeamNonAdmin)}.`
      : undefined;

  return (
    <button
      type="button"
      onClick={() => onSelect(option)}
      disabled={isPending}
      aria-busy={isPending || undefined}
      aria-pressed={isSelected}
      aria-label={announcement}
      aria-describedby={announcement ? descriptionId : undefined}
      className={`${optionRowClassName(mobile)} ${
        isPending
          ? `cursor-wait opacity-80 ${isSelected ? "bg-accent" : ""}`
          : isSelected
            ? "cursor-pointer bg-accent text-accent-foreground"
            : "cursor-pointer hover:bg-muted active:bg-muted"
      }`}
    >
      <OptionText
        label={option.label}
        description={option.description}
        descriptionId={descriptionId}
        isSelected={isSelected}
      >
        <CostIndicator modelId={option.id} />
      </OptionText>
      <OptionStatusSlot>
        {isPending ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
        ) : isLocked ? (
          <Lock className="h-3.5 w-3.5 text-muted-foreground group-hover:text-foreground transition-colors" />
        ) : isSelected ? (
          <Check className="h-3.5 w-3.5" />
        ) : null}
      </OptionStatusSlot>
    </button>
  );
};

// ── Model option list ──────────────────────────────────────────────

const ModelOptionList = ({
  options,
  value,
  isAuto,
  isFreeUser,
  subscription,
  isTeamNonAdmin,
  maxModelExtraUsageAvailable,
  maxModelEntitlementLoading,
  onAutoSelect,
  onSelect,
  onClose,
  mobile = false,
}: {
  options: ModelOption[];
  value: SelectedModel;
  isAuto: boolean;
  isFreeUser: boolean;
  subscription: SubscriptionTier;
  isTeamNonAdmin: boolean;
  /** Usable Extra Usage unlocks Max on plans that do not include it. */
  maxModelExtraUsageAvailable: boolean;
  maxModelEntitlementLoading: boolean;
  onAutoSelect: () => void;
  onSelect: (option: ModelOption) => void;
  onClose: () => void;
  mobile?: boolean;
}) => (
  <div className="flex flex-col gap-px">
    {isFreeUser ? (
      <>
        <a
          href="#pricing"
          onClick={(event) => {
            event.preventDefault();
            onClose();
            redirectToPricing({
              surface: mobile ? "model_selector_mobile" : "model_selector",
              source: "model_gate",
              from_tier: "free",
              cta_text: "Get access to paid models",
            });
          }}
          className="flex items-center justify-between rounded-lg border border-primary/40 bg-primary/10 px-2.5 py-2 transition-colors hover:bg-primary/20 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span className="text-sm font-semibold text-foreground">
            Get access to paid models
          </span>
          <ChevronRight className="h-4 w-4 text-primary shrink-0" />
        </a>
        <div className="my-1.5 border-b border-border/50" />
      </>
    ) : (
      <>
        <AutoOptionButton
          isSelected={isAuto}
          onSelect={onAutoSelect}
          mobile={mobile}
        />
        <div className="my-1 border-b border-border/50" />
      </>
    )}

    {options.map((option) => {
      const isSelected = value === option.id;
      const isLocked = isModelLockedForSubscription(
        subscription,
        option.id,
        maxModelExtraUsageAvailable,
      );
      const isPending = isMaxModel(option.id) && maxModelEntitlementLoading;
      const showUpgradeTooltip =
        isLocked &&
        !mobile &&
        !(isMaxModel(option.id) && maxModelEntitlementLoading);

      if (!showUpgradeTooltip) {
        return (
          <div key={option.id}>
            <ModelOptionButton
              option={option}
              isSelected={isSelected}
              isLocked={isLocked}
              isPending={isPending}
              subscription={subscription}
              isTeamNonAdmin={isTeamNonAdmin}
              onSelect={onSelect}
              mobile={mobile}
            />
          </div>
        );
      }

      return (
        <Tooltip key={option.id}>
          <TooltipTrigger asChild>
            <div>
              <ModelOptionButton
                option={option}
                isSelected={isSelected}
                isLocked={isLocked}
                isPending={false}
                subscription={subscription}
                isTeamNonAdmin={isTeamNonAdmin}
                onSelect={onSelect}
                mobile={mobile}
              />
            </div>
          </TooltipTrigger>
          <TooltipContent
            side="right"
            sideOffset={12}
            align="start"
            className="bg-popover text-popover-foreground border border-border shadow-lg rounded-xl px-3 py-2 max-w-[240px] [&_svg]:!hidden"
          >
            {/* The row already shows its description; this keeps only the
                upgrade or Extra Usage action. */}
            <p className="text-xs text-muted-foreground leading-relaxed">
              <a
                href={
                  isMaxModel(option.id) &&
                  canUnlockMaxWithExtraUsage(subscription)
                    ? "#extra-usage"
                    : "#pricing"
                }
                onClick={(event) => {
                  event.preventDefault();
                  onClose();
                  handleLockedModelCta({
                    mobile,
                    option,
                    subscription,
                    isTeamNonAdmin,
                  });
                }}
                className="text-foreground underline underline-offset-2 hover:text-foreground/80"
                tabIndex={0}
              >
                {getLockedModelCta(option.id, subscription, isTeamNonAdmin)}
              </a>
              {isMaxModel(option.id) ? " for Max mode." : " to unlock."}
            </p>
          </TooltipContent>
        </Tooltip>
      );
    })}
  </div>
);

// ── Main component ─────────────────────────────────────────────────

export function ModelSelector({ value, onChange, mode }: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const [maxAccessDialogOpen, setMaxAccessDialogOpen] = useState(false);
  const { subscription } = useGlobalStateCoreCompat();
  const { user, organizationId, loading: authLoading } = useAuth();
  const billingEnabled = useBillingEnabled();
  const isMobile = Boolean(useIsMobile());

  const isFreeUser = subscription === "free";
  const shouldCheckPersonalMaxExtraUsage =
    subscription === "pro" && (open || value === "hackerai-max");
  const shouldCheckTeamMaxExtraUsage =
    subscription === "team" && (open || value === "hackerai-max");
  const shouldFetchTeamMaxExtraUsage =
    shouldCheckTeamMaxExtraUsage && Boolean(user) && !authLoading;
  const maxModelEntitlement = useQuery(
    api.extraUsage.getMaxModelExtraUsageEntitlement,
    shouldCheckPersonalMaxExtraUsage ? {} : "skip",
  );
  const {
    data: teamExtraUsageStatus,
    error: teamExtraUsageError,
    isLoading: isLoadingTeamExtraUsage,
  } = useSWR(
    shouldFetchTeamMaxExtraUsage
      ? ([
          TEAM_EXTRA_USAGE_STATUS_SWR_KEY,
          user!.id,
          organizationId ?? null,
          subscription,
        ] as const)
      : null,
    fetchTeamExtraUsageStatus,
    {
      revalidateOnFocus: true,
      revalidateOnReconnect: true,
      shouldRetryOnError: false,
    },
  );
  const isTeamNonAdmin =
    subscription === "team" && teamExtraUsageStatus?.isAdmin === false;
  const maxModelExtraUsageAvailable =
    subscription === "team"
      ? isTeamExtraUsageAvailable(teamExtraUsageStatus)
      : (maxModelEntitlement?.extraUsageAvailable ?? false);
  const maxModelEntitlementLoading =
    (shouldCheckPersonalMaxExtraUsage && maxModelEntitlement === undefined) ||
    (shouldCheckTeamMaxExtraUsage &&
      (Boolean(authLoading) ||
        (shouldFetchTeamMaxExtraUsage &&
          isLoadingTeamExtraUsage &&
          teamExtraUsageStatus === undefined &&
          !teamExtraUsageError)));
  const subscriptionValue = normalizeSelectedModelForSubscription(
    value,
    subscription,
  );
  const displayValue =
    value === "hackerai-max" && maxModelEntitlementLoading
      ? subscriptionValue
      : (normalizeMaxModelForSubscription(subscriptionValue, subscription, {
          extraUsageAvailable: maxModelExtraUsageAvailable,
        }) ?? "auto");
  const isAuto = displayValue === "auto";

  // Free users see the paid Agent tiers as locked upgrade options.
  const options = AGENT_MODEL_OPTIONS;
  // Where plans cannot be bought, list only models this plan can use.
  const listedOptions = billingEnabled
    ? options
    : options.filter(
        (option) =>
          !isModelLockedForSubscription(
            subscription,
            option.id,
            maxModelExtraUsageAvailable,
          ),
      );
  const showPaidModelsUpsell = isFreeUser && billingEnabled;

  const effectiveValue = isAuto ? options[0].id : displayValue;
  const selected =
    options.find((opt) => opt.id === effectiveValue) ?? options[0];

  const isFreeAgent = isFreeUser && isAgentMode(mode);
  const triggerLabel = isFreeAgent
    ? "Auto"
    : isFreeUser
      ? "Model"
      : isAuto
        ? "Auto"
        : selected.label;
  const mobileTriggerLabel = triggerLabel.replace(/^HackerAI /, "");

  const handleAutoSelect = () => {
    onChange("auto");
    setOpen(false);
  };

  const applyModelChoice = (option: ModelOption) => {
    onChange(option.id);
    setOpen(false);
  };

  const handleModelSelect = (option: ModelOption) => {
    if (isMaxModel(option.id) && maxModelEntitlementLoading) {
      return;
    }

    if (
      isModelLockedForSubscription(
        subscription,
        option.id,
        maxModelExtraUsageAvailable,
      )
    ) {
      setOpen(false);
      if (
        isMaxModel(option.id) &&
        canChoosePersonalMaxAccessPath(subscription)
      ) {
        setMaxAccessDialogOpen(true);
        return;
      }

      handleLockedModelCta({
        mobile: isMobile,
        option,
        subscription,
        isTeamNonAdmin,
      });
      return;
    }

    applyModelChoice(option);
  };

  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      onClick={isMobile ? () => setOpen(true) : undefined}
      aria-expanded={isMobile ? open : undefined}
      aria-haspopup={isMobile ? "dialog" : undefined}
      aria-label={triggerLabel}
      title={triggerLabel}
      className="h-7 max-w-20 px-2 gap-1 text-sm font-medium rounded-md bg-transparent hover:bg-muted/30 focus-visible:ring-1 min-w-0 shrink min-[360px]:max-w-32 md:max-w-none"
    >
      <span className="truncate md:hidden">{mobileTriggerLabel}</span>
      <span className="hidden truncate md:inline">{triggerLabel}</span>
      <ChevronDown className="h-3 w-3 ml-0.5 shrink-0" />
    </Button>
  );

  const maxAccessDialog = (
    <Dialog open={maxAccessDialogOpen} onOpenChange={setMaxAccessDialogOpen}>
      <DialogContent className="w-[calc(100%-2rem)] max-w-sm rounded-2xl p-5">
        <DialogHeader>
          <DialogTitle>Unlock HackerAI Max</DialogTitle>
          <DialogDescription className="leading-relaxed">
            Use Extra Usage to pay for Max as you go, or upgrade to Pro+ or
            Ultra to have Max included.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 pt-2">
          <Button
            type="button"
            onClick={() => {
              setMaxAccessDialogOpen(false);
              openSettingsDialog("Extra Usage");
            }}
          >
            Use Extra Usage
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setMaxAccessDialogOpen(false);
              openMaxPlanUpgrade({
                mobile: isMobile,
                subscription,
              });
            }}
          >
            {MAX_PLAN_UPGRADE_CTA}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );

  if (isMobile) {
    return (
      <>
        {trigger}
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent
            side="bottom"
            className="max-h-[85dvh] overflow-y-auto rounded-t-2xl px-3 pb-[max(2rem,env(safe-area-inset-bottom))] pt-0 overscroll-contain"
          >
            <SheetHeader className="pb-1 pt-4">
              <SheetTitle className="text-base">Select model</SheetTitle>
              <SheetDescription className="sr-only">
                Choose a model
              </SheetDescription>
            </SheetHeader>
            <ModelOptionList
              options={listedOptions}
              value={displayValue}
              isAuto={isAuto}
              isFreeUser={showPaidModelsUpsell}
              subscription={subscription}
              isTeamNonAdmin={isTeamNonAdmin}
              maxModelExtraUsageAvailable={maxModelExtraUsageAvailable}
              maxModelEntitlementLoading={maxModelEntitlementLoading}
              onAutoSelect={handleAutoSelect}
              onSelect={handleModelSelect}
              onClose={() => setOpen(false)}
              mobile
            />
          </SheetContent>
        </Sheet>
        {maxAccessDialog}
      </>
    );
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent
          align="end"
          collisionPadding={8}
          className="w-[372px] max-w-(--radix-popover-content-available-width) max-h-(--radix-popover-content-available-height) overflow-y-auto overscroll-contain p-1.5 rounded-xl"
        >
          <ModelOptionList
            options={listedOptions}
            value={displayValue}
            isAuto={isAuto}
            isFreeUser={showPaidModelsUpsell}
            subscription={subscription}
            isTeamNonAdmin={isTeamNonAdmin}
            maxModelExtraUsageAvailable={maxModelExtraUsageAvailable}
            maxModelEntitlementLoading={maxModelEntitlementLoading}
            onAutoSelect={handleAutoSelect}
            onSelect={handleModelSelect}
            onClose={() => setOpen(false)}
          />
        </PopoverContent>
      </Popover>
      {maxAccessDialog}
    </>
  );
}

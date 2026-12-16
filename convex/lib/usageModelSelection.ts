import { v, type Infer } from "convex/values";

// `hackerai-standard` is no longer written; it stays so rows recorded before
// the entry tier became `hackerai-fast` still validate.
export const usageSelectedModelValidator = v.union(
  v.literal("auto"),
  v.literal("hackerai-fast"),
  v.literal("hackerai-standard"),
  v.literal("hackerai-pro"),
  v.literal("hackerai-max"),
);

/**
 * The product mode accepted for one usage row and the routes it ran on.
 * `fallback_model` is present only when the run observed an explicit
 * alternate route or a confirmed provider fallback; it is never inferred from
 * the stored `model`, the subscription or normal Auto routing.
 */
export const usageModelSelectionValidator = v.object({
  selected: usageSelectedModelValidator,
  initial_model: v.string(),
  fallback_model: v.optional(v.string()),
});

export type UsageModelSelection = Infer<typeof usageModelSelectionValidator>;

const SELECTED_MODEL_LABELS: Record<UsageModelSelection["selected"], string> = {
  auto: "Auto",
  "hackerai-fast": "HackerAI Fast",
  "hackerai-standard": "HackerAI Standard",
  "hackerai-pro": "HackerAI Pro",
  "hackerai-max": "HackerAI Max",
};

export const USAGE_MODEL_NOT_RECORDED = "Not recorded";

/**
 * Sticky, run-scoped record of a proven fallback route for the usage ledger.
 * The app's shared stream runner keeps it across steps, retries and usage
 * resets. It is reporting only and never changes routing.
 */
export type ObservedModelFallback = {
  model: string;
  /** An explicit alternate request not yet confirmed by a served step. */
  awaitingServedModel: boolean;
};

/**
 * A caller explicitly requested a different route (or a different provider
 * for the same model). Records the exact requested model ID until a served
 * step refines it. Same-route retries must not call this.
 */
export const recordRequestedModelFallback = (
  current: ObservedModelFallback | undefined,
  requestedModelId: string,
): ObservedModelFallback | undefined =>
  requestedModelId
    ? { model: requestedModelId, awaitingServedModel: true }
    : current;

/**
 * Observes one served model step. Only a confirmed provider fallback, or the
 * first served step after an explicit alternate request, changes the record.
 * Normal routing and model-ID differences alone never create a fallback.
 */
export const observeServedModelFallback = (
  current: ObservedModelFallback | undefined,
  {
    servedModel,
    confirmedProviderFallback,
  }: { servedModel?: string; confirmedProviderFallback: boolean },
): ObservedModelFallback | undefined => {
  if (!servedModel) return current;
  if (confirmedProviderFallback || current?.awaitingServedModel) {
    return { model: servedModel, awaitingServedModel: false };
  }
  return current;
};

/**
 * Customer-facing usage-history label. Only the stored product selection is
 * shown; routed provider/model IDs are never exposed. Rows recorded before
 * selections were stored read "Not recorded", except the legacy exact `auto`.
 */
export const getUsageModelLabel = (
  model: string,
  selection: Pick<UsageModelSelection, "selected"> | undefined,
): string => {
  if (selection) return SELECTED_MODEL_LABELS[selection.selected];
  return model === "auto"
    ? SELECTED_MODEL_LABELS.auto
    : USAGE_MODEL_NOT_RECORDED;
};

// Keep both fields safe for clients that still export the model column directly.
export function getPublicUsageModelFields(
  model: string,
  selection: UsageModelSelection | undefined,
) {
  const label = getUsageModelLabel(model, selection);
  return {
    model: label,
    model_label: label,
    fallback_used: selection ? Boolean(selection.fallback_model) : undefined,
  };
}

// Older servers returned short tier labels or a raw route in model_label.
// Allow only known tier names in the table and CSV, even during deployment.
const DISPLAY_LABELS = new Map<string, string>([["auto", "Auto"]]);
for (const label of Object.values(SELECTED_MODEL_LABELS)) {
  DISPLAY_LABELS.set(label, label);
  DISPLAY_LABELS.set(label.replace(/^HackerAI /, ""), label);
}

export function getUsageModelDisplay(log: {
  model?: unknown;
  model_label?: unknown;
  fallback_used?: unknown;
  fallback_model?: unknown;
}) {
  const raw = log.model_label ?? log.model;
  const label = typeof raw === "string" ? DISPLAY_LABELS.get(raw) : undefined;
  if (!label)
    return { label: USAGE_MODEL_NOT_RECORDED, fallbackUsed: undefined };

  // A missing fallback field on older responses is inconclusive.
  const fallbackUsed =
    typeof log.fallback_used === "boolean"
      ? log.fallback_used
      : typeof log.fallback_model === "string" && log.fallback_model
        ? true
        : undefined;
  return { label, fallbackUsed };
}

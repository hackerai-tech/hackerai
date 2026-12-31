import { z } from "zod";
import {
  FINDING_CLOSURE_CONTEXT_MAX,
  FINDING_CLOSURE_REASON_LABELS,
  FINDING_CLOSURE_REASONS,
  FINDING_STATUSES,
  type FindingClosureReason,
  type FindingStatus,
} from "./lifecycle-constants";

export {
  FINDING_CLOSURE_CONTEXT_MAX,
  FINDING_CLOSURE_REASON_LABELS,
  FINDING_CLOSURE_REASONS,
  FINDING_STATUSES,
  type FindingClosureReason,
  type FindingStatus,
};

export const closeFindingInputSchema = z
  .object({
    reason: z.enum(FINDING_CLOSURE_REASONS),
    context: z
      .string()
      .trim()
      .min(1, "Context is required")
      .max(
        FINDING_CLOSURE_CONTEXT_MAX,
        `Context must be ${FINDING_CLOSURE_CONTEXT_MAX.toLocaleString()} characters or fewer`,
      ),
  })
  .strict();

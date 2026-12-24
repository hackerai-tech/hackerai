import { NoObjectGeneratedError } from "ai";
import type { ZodError } from "zod";
import {
  SUBAGENT_MAX_RESULT_RECOVERIES,
  SUBAGENT_MAX_RESULT_RECOVERY_FAILURE_RETRIES,
  SUBAGENT_MAX_PROVIDER_RECOVERY_RETRIES,
} from "./contracts";
import {
  extractErrorDetails,
  getProviderErrorCategory,
  type ProviderErrorCategory,
} from "@/lib/utils/error-utils";
import { isTrustedBrowserHandoffReadFailure } from "@/lib/ai/browser-handoff/read-error";

const TRANSIENT_PROVIDER_CATEGORIES = new Set<ProviderErrorCategory>([
  "rate_limited",
  "provider_5xx",
  "stream_terminated",
  "timeout",
]);

const RECOVERABLE_PROVIDER_CATEGORIES = new Set<ProviderErrorCategory>([
  ...TRANSIENT_PROVIDER_CATEGORIES,
  "content_blocked",
]);

export const isTransientProviderCategory = (
  category: ProviderErrorCategory,
): boolean => TRANSIENT_PROVIDER_CATEGORIES.has(category);

export const isRecoverableProviderCategory = (
  category: ProviderErrorCategory,
): boolean => RECOVERABLE_PROVIDER_CATEGORIES.has(category);

export type SubagentProviderRetryDecision = {
  category: ProviderErrorCategory;
  shouldRetry: boolean;
  delayMs: number;
};

export type SubagentRecoveryErrorDiagnostics = {
  category: ProviderErrorCategory;
  errorName?: string;
  errorCode?: string;
  statusCode?: number;
};

export type SubagentResultRecoveryRetryDecision =
  SubagentRecoveryErrorDiagnostics & {
    shouldRetry: boolean;
    delayMs: number;
  };

// Keep enough of the global step budget for one structured-output attempt and
// its single bounded retry. Without this reserve, an exploratory generation can
// consume all 50 steps and make the existing result-recovery path unreachable.
export const SUBAGENT_RESULT_RECOVERY_STEP_RESERVE =
  1 + SUBAGENT_MAX_RESULT_RECOVERY_FAILURE_RETRIES;

// Count every structured-output generation, including generations that defer
// because a parent update arrived. This prevents deferrals from bypassing the
// same bounded recovery budget used for provider and schema failures.
export const canStartSubagentResultRecoveryGeneration = (
  generationAttemptsUsed: number,
): boolean => generationAttemptsUsed < SUBAGENT_RESULT_RECOVERY_STEP_RESERVE;

export const getSubagentExplorationStepLimit = (
  remainingSteps: number,
): number =>
  Math.max(1, remainingSteps - SUBAGENT_RESULT_RECOVERY_STEP_RESERVE);

export const shouldStartSubagentResultRecovery = (
  recoveriesUsed: number,
  options: {
    aborted: boolean;
    spendCapExceeded: boolean;
    remainingSteps: number;
  },
): boolean =>
  options.remainingSteps <= SUBAGENT_RESULT_RECOVERY_STEP_RESERVE &&
  canRecoverMissingSubagentResult(recoveriesUsed, {
    aborted: options.aborted,
    spendCapExceeded: options.spendCapExceeded,
    hasStepsRemaining: options.remainingSteps > 0,
  });

const ALLOWED_RECOVERY_ERROR_NAMES = new Set([
  "AI_APICallError",
  "AI_JSONParseError",
  "AI_NoObjectGeneratedError",
  "AI_NoOutputGeneratedError",
  "AI_RetryError",
  "AI_TypeValidationError",
  "SubagentResultRejectedError",
  "AbortError",
  "TimeoutError",
]);

const ALLOWED_RECOVERY_ERROR_CODES = new Set([
  "AI_APICallError",
  "AI_JSONParseError",
  "AI_NoObjectGeneratedError",
  "AI_NoOutputGeneratedError",
  "AI_RetryError",
  "AI_TypeValidationError",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const allowlistedDiagnostic = (
  value: unknown,
  allowedValues: ReadonlySet<string>,
): string | undefined =>
  typeof value === "string" && allowedValues.has(value) ? value : undefined;

export const getSubagentRecoveryErrorDiagnostics = (
  error: unknown,
): SubagentRecoveryErrorDiagnostics => {
  const details = extractErrorDetails(error);
  const statusCode =
    typeof details.statusCode === "number" &&
    Number.isInteger(details.statusCode) &&
    details.statusCode >= 400 &&
    details.statusCode <= 599
      ? details.statusCode
      : undefined;
  const errorName = allowlistedDiagnostic(
    details.errorName,
    ALLOWED_RECOVERY_ERROR_NAMES,
  );
  const errorCode = allowlistedDiagnostic(
    details.errorCode,
    ALLOWED_RECOVERY_ERROR_CODES,
  );

  return {
    category: getProviderErrorCategory(details),
    ...(errorName ? { errorName } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(statusCode == null ? {} : { statusCode }),
  };
};

export const getSubagentResultRecoveryRetryDecision = (
  error: unknown,
  retriesUsed: number,
  options: {
    aborted: boolean;
    spendCapExceeded: boolean;
    hasStepsRemaining: boolean;
  },
): SubagentResultRecoveryRetryDecision => {
  const diagnostics = getSubagentRecoveryErrorDiagnostics(error);
  const shouldRetry =
    !options.aborted &&
    !options.spendCapExceeded &&
    options.hasStepsRemaining &&
    retriesUsed < SUBAGENT_MAX_RESULT_RECOVERY_FAILURE_RETRIES;

  return {
    ...diagnostics,
    shouldRetry,
    delayMs: shouldRetry ? 750 : 0,
  };
};

export const getSubagentProviderRetryDecision = (
  error: unknown,
  retriesUsed: number,
  options: {
    aborted: boolean;
    spendCapExceeded: boolean;
    hasStepsRemaining: boolean;
  },
): SubagentProviderRetryDecision => {
  const category = getProviderErrorCategory(extractErrorDetails(error));
  const shouldRetry =
    !options.aborted &&
    !options.spendCapExceeded &&
    options.hasStepsRemaining &&
    retriesUsed < SUBAGENT_MAX_PROVIDER_RECOVERY_RETRIES &&
    // Provider-only: structured-result recovery keeps its own contract.
    !isTrustedBrowserHandoffReadFailure(error) &&
    isRecoverableProviderCategory(category);

  const baseDelayMs = 750 * 2 ** retriesUsed;

  return {
    category,
    shouldRetry,
    delayMs: shouldRetry
      ? Math.round(baseDelayMs * (1 + Math.random() * 0.25))
      : 0,
  };
};

export const canRecoverMissingSubagentResult = (
  recoveriesUsed: number,
  options: {
    aborted: boolean;
    spendCapExceeded: boolean;
    hasStepsRemaining: boolean;
  },
): boolean =>
  !options.aborted &&
  !options.spendCapExceeded &&
  options.hasStepsRemaining &&
  recoveriesUsed < SUBAGENT_MAX_RESULT_RECOVERIES;

export const buildMissingSubagentResultRecoveryMessage = (
  finalResultToolName = "submit_validation_result",
): string =>
  finalResultToolName === "submit_validation_result"
    ? "You ended the validation without an accepted structured result. No tools are available for this request. Do not repeat completed checks. Respond only with the final JSON result matching the provided schema, based on the evidence already gathered. A confirmed result must include at least one reproduction step and one evidence reference. Cite only files you know were saved. Do not answer with a prose-only conclusion."
    : "You ended the task without an accepted structured result. No tools are available for this request. Do not repeat completed work. Respond only with the final JSON result matching the provided schema, based on the evidence already gathered. State any limitations and cite only files you know were saved. Do not answer with a prose-only conclusion.";

/** A well-formed recovery result that the server refused for a fixable reason. */
export class SubagentResultRejectedError extends Error {
  override name = "SubagentResultRejectedError";
}

/** Tell the one bounded retry what was wrong; provider failures need no note. */
export const buildSubagentResultRetryMessage = (
  error: unknown,
): string | undefined => {
  if (error instanceof SubagentResultRejectedError) {
    return `The structured result was not accepted: ${error.message} No tools are available, so remove any reference you cannot correct. Respond again with only the corrected JSON result.`;
  }
  let cause = error;
  for (let depth = 0; depth < 4 && cause; depth += 1) {
    const issues = (cause as Partial<ZodError>).issues;
    if (Array.isArray(issues)) {
      const problems = issues
        .slice(0, 8)
        .map(({ path, message }) => `${path.join(".") || "result"}: ${message}`)
        .join("; ");
      return `The structured result was not accepted: ${problems}. Respond again with only the corrected JSON result.`;
    }
    cause = (cause as { cause?: unknown }).cause;
  }
  return NoObjectGeneratedError.isInstance(error)
    ? "The structured result was not valid JSON. Respond again with only one shorter, complete JSON result matching the provided schema."
    : undefined;
};

/**
 * End a generation on its final submission, except after a first rejection the
 * child can correct while it still has its tools.
 */
export const shouldStopAfterResultSubmission = (
  steps: ReadonlyArray<{ toolCalls: ReadonlyArray<{ toolName: string }> }>,
  finalResultToolName: string,
  submissionClosed: boolean,
): boolean => {
  const submitted = (step: (typeof steps)[number] | undefined) =>
    step?.toolCalls.some(({ toolName }) => toolName === finalResultToolName) ??
    false;
  return (
    submitted(steps.at(-1)) &&
    (submissionClosed || steps.filter(submitted).length > 1)
  );
};

export const pipeSubagentUiMessageStream = async <T>(
  stream: ReadableStream<T>,
  write: (chunk: T) => void,
): Promise<void> => {
  const reader = stream.getReader();
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        return;
      }
      write(value);
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
};

import {
  APICallError,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  RetryError,
} from "ai";
import { phLogger } from "@/lib/posthog/server";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { USER_RESEARCH_MODEL_KEY } from "@/lib/research/user-research";

/** Routing keys a research call may use: xAI, then Bedrock on failure. */
export type ResearchModelKey =
  typeof USER_RESEARCH_MODEL_KEY | typeof GROK_4_6_BEDROCK_MODEL_KEY;

const STRUCTURED_OUTPUT_FAILED_EVENT = "user_research_structured_output_failed";

const DIAGNOSTIC_FLUSH_TIMEOUT_MS = 1_000;
const MAX_REPORTED_TOKENS = 10_000_000;
const MAX_REPORTED_ATTEMPT = 100;
const FINISH_REASONS = new Set([
  "stop",
  "length",
  "content-filter",
  "tool-calls",
  "error",
  "other",
]);
const OPENROUTER_GENERATION_ID_PATTERN = /^gen-\d{10}-[A-Za-z0-9]{10,64}$/;
const TRIGGER_RUN_ID_PATTERN = /^run_[a-z0-9]{20,40}$/;
const TRIGGER_DEPLOYMENT_VERSION_PATTERN = /^20\d{6}\.\d{1,6}$/;

export type ResearchStructuredOutputOperation = "profile" | "synthesis";

/** The model's content filter withheld structured output for this request. */
export class ResearchContentFilterError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("The model content filter withheld research output", options);
    this.name = "ResearchContentFilterError";
  }
}

/**
 * True when the model's content filter refused the request. An empty refusal
 * surfaces from readResearchStructuredOutput; a refusal with text fails
 * structured parsing inside generateText as NoObjectGeneratedError.
 */
export const isResearchContentFilterRefusal = (error: unknown): boolean =>
  error instanceof ResearchContentFilterError ||
  (readSafely(() => NoObjectGeneratedError.isInstance(error)) === true &&
    readSafely(() => (error as { finishReason?: unknown }).finishReason) ===
      "content-filter");

/** The subset of Trigger's task context used for run correlation. */
export type ResearchTaskContext = {
  run: { id: string };
  attempt: { number: number };
  deployment?: { version: string };
};

type StructuredOutputResult<OUTPUT> = {
  readonly output: OUTPUT;
  readonly finishReason: unknown;
  readonly usage: unknown;
  readonly response: { readonly id?: unknown };
};

const readSafely = (read: () => unknown): unknown => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

const tokenCount = (value: unknown) =>
  Number.isSafeInteger(value) &&
  (value as number) >= 0 &&
  (value as number) <= MAX_REPORTED_TOKENS
    ? (value as number)
    : undefined;

const matching = (value: unknown, pattern: RegExp) =>
  typeof value === "string" && pattern.exec(value)?.[0] === value
    ? value
    : undefined;

const withDefinedValues = (fields: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );

const RETRY_REASONS = new Set<unknown>([
  "maxRetriesExceeded",
  "errorNotRetryable",
  "abort",
]);

const readPath = (value: unknown, ...keys: string[]): unknown =>
  readSafely(() =>
    keys.reduce<unknown>(
      (current, key) =>
        (current as Record<string, unknown> | null | undefined)?.[key],
      value,
    ),
  );

const httpStatus = (value: unknown) =>
  Number.isInteger(value) && (value as number) >= 100 && (value as number) < 600
    ? (value as number)
    : undefined;

const describeAttempt = (error: unknown) => {
  if (readSafely(() => APICallError.isInstance(error)) !== true) {
    return { api_call_error: false };
  }
  const retryable = readPath(error, "isRetryable");
  // The OpenRouter adapter nests HTTP failures under data.error, but sets data
  // to the error itself when an HTTP 200 response carries one.
  const providerError =
    readPath(error, "data", "error") ?? readPath(error, "data");
  const providerName = readPath(providerError, "metadata", "provider_name");
  return withDefinedValues({
    api_call_error: true,
    http_status: httpStatus(readPath(error, "statusCode")),
    retryable: typeof retryable === "boolean" ? retryable : undefined,
    // OpenRouter's numeric codes are HTTP statuses; string codes are dropped.
    provider_error_code: httpStatus(readPath(providerError, "code")),
    upstream_is_bedrock:
      typeof providerName === "string"
        ? providerName === "Amazon Bedrock"
        : undefined,
  });
};

/**
 * Content-free summary of a thrown Bedrock fallback: the SDK retry reason and
 * its first and last attempts. Observational only; it must not feed retries,
 * refusal handling, or the error.
 */
export const describeResearchFallbackFailure = (
  operation: ResearchStructuredOutputOperation,
  error: unknown,
) => {
  const retried = readSafely(() => RetryError.isInstance(error)) === true;
  const reason = readPath(error, "reason");
  const attempts = readSafely(() => {
    if (!retried) return [error];
    const { errors } = error as RetryError;
    if (!Array.isArray(errors) || errors.length === 0) return [];
    return errors.length > 1 ? [errors[0], errors.at(-1)] : [errors[0]];
  }) as unknown[] | undefined;
  return {
    diagnostic_version: 1,
    operation,
    retry_reason: !retried
      ? "none"
      : RETRY_REASONS.has(reason)
        ? reason
        : "unavailable",
    attempts: (attempts ?? []).map(describeAttempt),
  };
};

// Every property is rebuilt from a closed set or a validated scalar. Never
// spread the result, error, response, or provider metadata: they can carry
// prompts, generated text, headers, or response bodies.
function buildDiagnosticFields(
  result: StructuredOutputResult<unknown>,
  operation: ResearchStructuredOutputOperation,
  ctx: ResearchTaskContext,
  modelKey: ResearchModelKey,
) {
  const finishReason = readSafely(() => result.finishReason);
  const usage = readSafely(() => result.usage) as
    | {
        inputTokens?: unknown;
        outputTokens?: unknown;
        totalTokens?: unknown;
        outputTokenDetails?: { reasoningTokens?: unknown };
      }
    | undefined;
  const attempt = readSafely(() => ctx.attempt.number);

  return withDefinedValues({
    diagnostic_version: 1,
    operation,
    finish_reason:
      typeof finishReason === "string" && FINISH_REASONS.has(finishReason)
        ? finishReason
        : "unavailable",
    input_tokens: tokenCount(readSafely(() => usage?.inputTokens)),
    output_tokens: tokenCount(readSafely(() => usage?.outputTokens)),
    total_tokens: tokenCount(readSafely(() => usage?.totalTokens)),
    reasoning_tokens: tokenCount(
      readSafely(() => usage?.outputTokenDetails?.reasoningTokens),
    ),
    // The configured routing key (xAI or its Bedrock fallback), not the
    // provider or model that served the request. OpenRouter's generation
    // record is the source for that.
    configured_model_key:
      modelKey === GROK_4_6_BEDROCK_MODEL_KEY
        ? GROK_4_6_BEDROCK_MODEL_KEY
        : USER_RESEARCH_MODEL_KEY,
    openrouter_generation_id: matching(
      readSafely(() => result.response.id),
      OPENROUTER_GENERATION_ID_PATTERN,
    ),
    trigger_run_id: matching(
      readSafely(() => ctx.run.id),
      TRIGGER_RUN_ID_PATTERN,
    ),
    trigger_attempt_number:
      Number.isSafeInteger(attempt) &&
      (attempt as number) >= 1 &&
      (attempt as number) <= MAX_REPORTED_ATTEMPT
        ? attempt
        : undefined,
    trigger_deployment_version: matching(
      readSafely(() => ctx.deployment?.version),
      TRIGGER_DEPLOYMENT_VERSION_PATTERN,
    ),
  });
}

// Child task processes have no shared flush on exit, so wait briefly for
// delivery. The flush promise is caught up front so a late rejection after the
// timeout is still handled, and the timer is cleared so it cannot hold the
// process open.
async function flushWithinBound() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flushed = Promise.resolve()
    .then(() => phLogger.flush())
    .catch(() => undefined);
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, DIAGNOSTIC_FLUSH_TIMEOUT_MS);
  });
  try {
    await Promise.race([flushed, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function reportStructuredOutputFailure(
  result: StructuredOutputResult<unknown>,
  operation: ResearchStructuredOutputOperation,
  ctx: ResearchTaskContext,
  modelKey: ResearchModelKey,
) {
  try {
    // System event: no userId, so no user or cohort identity is attached.
    phLogger.event(
      STRUCTURED_OUTPUT_FAILED_EVENT,
      buildDiagnosticFields(result, operation, ctx, modelKey),
    );
    await flushWithinBound();
  } catch {
    // Diagnostics are best effort.
  }
}

/**
 * Reads `result.output` and publishes a privacy-safe diagnostic when the SDK
 * reports no output or the model's content filter stopped the response. A
 * content-filter finish throws ResearchContentFilterError even when the
 * response still parses, so filtered output is never accepted as evidence.
 * Every other error is rethrown unchanged.
 */
export async function readResearchStructuredOutput<OUTPUT>(
  result: StructuredOutputResult<OUTPUT>,
  {
    operation,
    ctx,
    modelKey = USER_RESEARCH_MODEL_KEY,
  }: {
    operation: ResearchStructuredOutputOperation;
    ctx: ResearchTaskContext;
    modelKey?: ResearchModelKey;
  },
): Promise<OUTPUT> {
  let output: OUTPUT;
  try {
    output = result.output;
  } catch (error) {
    // Metadata and even SDK error-marker access are best effort. Never
    // replace the original output failure with a diagnostic exception.
    if (readSafely(() => NoOutputGeneratedError.isInstance(error)) !== true) {
      throw error;
    }
    await reportStructuredOutputFailure(result, operation, ctx, modelKey);
    if (readSafely(() => result.finishReason) === "content-filter") {
      throw new ResearchContentFilterError({ cause: error });
    }
    throw error;
  }
  if (readSafely(() => result.finishReason) === "content-filter") {
    await reportStructuredOutputFailure(result, operation, ctx, modelKey);
    throw new ResearchContentFilterError();
  }
  return output;
}

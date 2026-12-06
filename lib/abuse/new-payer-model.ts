import {
  generateText,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
  type FinishReason,
} from "ai";
import type { z } from "zod";
import { ABUSE_REVIEW_MODEL_KEY, myProvider } from "@/lib/ai/providers";
import { DEEPSEEK_1017_MODEL_KEY } from "@/lib/experiments/paid-deepseek-1017";
import { getProviderUsageRawModelCost } from "@/lib/provider-usage-cost";
import {
  NEW_PAYER_REVIEW_MAX_OUTPUT_TOKENS,
  NEW_PAYER_REVIEW_PROVIDER_OPTIONS,
  newPayerReviewSchema,
} from "./new-payer-review";
import {
  newPayerConfirmSchema,
  newPayerExplainSchema,
} from "./new-payer-explain";

/** The model that produced an answer; recorded so results stay comparable. */
export type NewPayerModelRoute = "ergo" | "deepseek";

/** Closed reasons a model attempt produced no usable answer. */
export type NewPayerModelFailure =
  "content_filter" | "output_limit" | "invalid_output" | "provider_error";

export type NewPayerModelCompletion = {
  /** Sum of the charges OpenRouter reported; absent when none was. */
  providerReportedUsd?: number;
} & (
  | { route: NewPayerModelRoute; answer: unknown }
  | {
      failure: NewPayerModelFailure;
      /** The model whose attempt ended the request; absent when unknown. */
      route?: NewPayerModelRoute;
    }
);

export type ClassifyNewPayerPrompt = (
  prompt: string,
) => Promise<NewPayerModelCompletion>;

/**
 * Used only after Ergo's content filter ends a request: zero data retention,
 * and only providers that honor the structured-output request. No reasoning
 * or sampling settings, so the parameter requirement stays satisfiable.
 */
export const NEW_PAYER_FALLBACK_PROVIDER_OPTIONS = {
  openrouter: {
    usage: { include: true },
    provider: { zdr: true, require_parameters: true },
  },
} as const;

type Attempt = { providerReportedUsd?: number } & (
  { answer: unknown } | { failure: NewPayerModelFailure }
);

type ClassificationOptions = {
  schema: z.ZodType;
  maxOutputTokens: number;
  maxRetries: number;
  acceptParsedLength?: boolean;
  abortSignal?: AbortSignal;
};

async function attempt(
  prompt: string,
  options: ClassificationOptions & {
    modelKey: typeof ABUSE_REVIEW_MODEL_KEY | typeof DEEPSEEK_1017_MODEL_KEY;
    providerOptions:
      | typeof NEW_PAYER_REVIEW_PROVIDER_OPTIONS
      | typeof NEW_PAYER_FALLBACK_PROVIDER_OPTIONS;
  },
): Promise<Attempt> {
  let finishReason: FinishReason | undefined;
  let providerReportedUsd: number | undefined;
  const failed = (failure: NewPayerModelFailure): Attempt => ({
    failure,
    providerReportedUsd,
  });
  try {
    const result = await generateText({
      model: myProvider.languageModel(options.modelKey),
      output: Output.object({ schema: options.schema }),
      providerOptions: options.providerOptions,
      experimental_telemetry: { isEnabled: false },
      maxOutputTokens: options.maxOutputTokens,
      maxRetries: options.maxRetries,
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
      prompt,
      // A completed provider step can be billed even when its output fails
      // SDK parsing. Retain only its charge and closed finish reason.
      onStepFinish: ({ finishReason: reason, usage }) => {
        finishReason = reason;
        providerReportedUsd = getProviderUsageRawModelCost(usage.raw);
      },
    });
    finishReason = result.finishReason;
    providerReportedUsd ??= getProviderUsageRawModelCost(result.usage.raw);
    if (finishReason === "content-filter") return failed("content_filter");
    if (finishReason === "length" && !options.acceptParsedLength)
      return failed("output_limit");
    return { answer: result.output, providerReportedUsd };
  } catch (error) {
    const structured = NoObjectGeneratedError.isInstance(error);
    if (structured) {
      finishReason ??= error.finishReason;
      providerReportedUsd ??= getProviderUsageRawModelCost(error.usage?.raw);
    }
    if (finishReason === "content-filter") return failed("content_filter");
    if (finishReason === "length") return failed("output_limit");
    if (structured || NoOutputGeneratedError.isInstance(error))
      return failed("invalid_output");
    return failed("provider_error");
  }
}

const validCharge = (value: number | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

/** Adds only charges that were reported; never estimates a missing one. */
function sumCharges(...charges: Array<number | undefined>) {
  const reported = charges
    .map(validCharge)
    .filter((charge): charge is number => charge !== undefined);
  return reported.length > 0
    ? reported.reduce((total, charge) => total + charge, 0)
    : undefined;
}

/**
 * One Bedrock-only Ergo request. Only when Ergo's content filter ends it,
 * by finish status or a structured-output error carrying that status, the
 * same prompt goes once to DeepSeek V4.1 Flash with SDK retries disabled.
 * Every other outcome, including a second refusal, is final.
 */
async function classifyWithFallback(
  prompt: string,
  options: ClassificationOptions,
): Promise<NewPayerModelCompletion> {
  const primary = await attempt(prompt, {
    ...options,
    modelKey: ABUSE_REVIEW_MODEL_KEY,
    providerOptions: NEW_PAYER_REVIEW_PROVIDER_OPTIONS,
  });
  if (!("failure" in primary) || primary.failure !== "content_filter")
    return withRoute(primary, "ergo");

  const fallback = await attempt(prompt, {
    ...options,
    modelKey: DEEPSEEK_1017_MODEL_KEY,
    providerOptions: NEW_PAYER_FALLBACK_PROVIDER_OPTIONS,
    maxRetries: 0,
  });
  const providerReportedUsd = sumCharges(
    primary.providerReportedUsd,
    fallback.providerReportedUsd,
  );
  return withRoute({ ...fallback, providerReportedUsd }, "deepseek");
}

function withRoute(
  result: Attempt,
  route: NewPayerModelRoute,
): NewPayerModelCompletion {
  const providerReportedUsd = validCharge(result.providerReportedUsd);
  const charge =
    providerReportedUsd !== undefined ? { providerReportedUsd } : {};
  return "failure" in result
    ? { failure: result.failure, route, ...charge }
    : { route, answer: result.answer, ...charge };
}

/** Scheduled shadow review: Ergo keeps one SDK retry. */
export const classifyNewPayerReview: ClassifyNewPayerPrompt = (prompt) =>
  classifyWithFallback(prompt, {
    schema: newPayerReviewSchema,
    maxOutputTokens: NEW_PAYER_REVIEW_MAX_OUTPUT_TOKENS,
    maxRetries: 1,
    acceptParsedLength: true,
  });

/**
 * Paired shadow comparison only: the scheduled review's prompt, schema and
 * output limit sent once, directly, to DeepSeek V4.1 Flash with the
 * fallback's zero-retention, structured-only routing. No SDK retries and no
 * fallback; `abortSignal` bounds the one request. The answer never reaches
 * enforcement; see new-payer-shadow-comparison.ts.
 */
export const createNewPayerShadowReviewClassifier =
  (abortSignal: AbortSignal): ClassifyNewPayerPrompt =>
  async (prompt) =>
    withRoute(
      await attempt(prompt, {
        schema: newPayerReviewSchema,
        maxOutputTokens: NEW_PAYER_REVIEW_MAX_OUTPUT_TOKENS,
        maxRetries: 0,
        acceptParsedLength: true,
        abortSignal,
        modelKey: DEEPSEEK_1017_MODEL_KEY,
        providerOptions: NEW_PAYER_FALLBACK_PROVIDER_OPTIONS,
      }),
      "deepseek",
    );

// The manual prompt can cover more messages than the automatic review, and
// these tokens are shared by reasoning and the longer structured answer.
const EXPLANATION_MAX_OUTPUT_TOKENS = 16_384;

/** Manual sealed explanation: no SDK retries on either model. */
export const classifyNewPayerExplanation: ClassifyNewPayerPrompt = (prompt) =>
  classifyWithFallback(prompt, {
    schema: newPayerExplainSchema,
    maxOutputTokens: EXPLANATION_MAX_OUTPUT_TOKENS,
    maxRetries: 0,
  });

/**
 * Enforcement confirmation: the manual explanation's models, token limit and
 * retries, with the confirmation's added request-details field.
 */
export const classifyNewPayerConfirmation: ClassifyNewPayerPrompt = (prompt) =>
  classifyWithFallback(prompt, {
    schema: newPayerConfirmSchema,
    maxOutputTokens: EXPLANATION_MAX_OUTPUT_TOKENS,
    maxRetries: 0,
  });

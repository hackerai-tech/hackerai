import {
  APICallError,
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import { isDeepSeekFlashRouteServedModelId } from "@/lib/experiments/paid-deepseek-1017";
import { getSameCallDeepSeekImageDownloadPriorParts } from "@/lib/utils/openrouter-stream-error-context";
import {
  classifyProviderOverflowError,
  extractErrorDetails,
  getProviderStatusCode,
  isLocalOpenRouterRequestSizeGuardError,
} from "@/lib/utils/error-utils";

export type ProviderRequestRetryParams = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0]["params"];

export type ProviderRequestSizeRecoveryState = {
  attempted: boolean;
  /** Last observed doStream result, which may return a stream with an error part. */
  lastStreamBoundary?: "stream_returned" | "do_stream_rejected";
  /** Stage of the single admitted size recovery across the run. */
  firstAttemptStage?:
    | "compacting"
    | "compaction_rejected"
    | "cancelled_before_retry"
    | "no_summary"
    | "summary_not_smaller"
    | "committing_replacement"
    | "retry_stream_returned"
    | "retry_rejected";
  /** One shared retry budget for supported downloaded-image rejections. */
  imageDownload?: {
    stage:
      | "declined_media_shape"
      | "declined_not_reducible"
      | "retrying"
      | "retry_stream_returned"
      | "retry_rejected";
    /** Omitted parts in the one retry. Also marks that the run spent its retry. */
    omittedCount?: number;
    /** Set only for Agent GLM Flash. Absent older state means DeepSeek Flash. */
    model?: typeof GLM_FLASH_IMAGE_DOWNLOAD_MODEL;
    /** Set only when a DeepSeek Flash in-band error part spent the retry. */
    source?: "stream_error_part";
  };
};

/** Project only finite state for size failures and runs that attempted size recovery. */
export function getProviderRequestSizeRecoveryDiagnostics(
  state: ProviderRequestSizeRecoveryState | undefined,
  statusCode: number | undefined,
) {
  if (
    statusCode !== 400 &&
    statusCode !== 413 &&
    !state?.attempted &&
    !state?.imageDownload
  )
    return;
  return {
    request_size_recovery_diagnostic_version: 1,
    request_size_last_stream_boundary:
      state?.lastStreamBoundary ?? "unobserved",
    request_size_first_attempt_stage: state?.firstAttemptStage ?? "no_attempt",
    ...(state?.imageDownload && {
      request_size_image_download_stage: state.imageDownload.stage,
      request_size_image_download_omitted_count:
        state.imageDownload.omittedCount ?? 0,
      ...(state.imageDownload.model && {
        request_size_image_download_model: state.imageDownload.model,
      }),
      ...(state.imageDownload.source && {
        request_size_image_download_source: state.imageDownload.source,
      }),
    }),
  };
}

type Prompt = ProviderRequestRetryParams["prompt"];
type PromptPart = Exclude<
  Prompt[number],
  { role: "system" }
>["content"][number];

/**
 * Conservative retry allocation. The app caps normal user images separately,
 * and four of our largest test fixtures fit the observed download budget.
 */
const DEEPSEEK_IMAGE_DOWNLOAD_RETAINED_IMAGES = 4;
export const DEEPSEEK_IMAGE_DOWNLOAD_MARKER =
  "Downloaded image content cannot exceed";
export const MAX_INSPECTED_REJECTION_CHARS = 16_384;
export const DEEPSEEK_IMAGE_OMITTED_TEXT =
  "[An earlier image attachment was left out of this model request because the model provider rejected the combined size of the images it had to download. The original file is still attached. If a sandbox path is available, inspect the file there.]";

const isDeepSeekFlashOpenRouter = (model: {
  provider: string;
  modelId: string;
}) =>
  model.provider === "openrouter" &&
  isDeepSeekFlashRouteServedModelId(model.modelId);

/** Agent's configured GLM Flash key; Pro and auto-review share the slug but not this opt-in. */
export const GLM_FLASH_IMAGE_DOWNLOAD_MODEL = "model-glm-5.3-flash";
/** Mirrors providers' GLM_5_3_FLASH_SLUG; that module cannot be imported here (cycle). */
export const GLM_FLASH_IMAGE_DOWNLOAD_SLUG = "z-ai/glm-5.3-flash";
/** The URL the OpenRouter SDK posts to before it returns a stream. */
const OPENROUTER_CHAT_COMPLETIONS_URL =
  "https://openrouter.ai/api/v1/chat/completions";

const isGlmFlashAgentOpenRouter = (
  model: { provider: string; modelId: string },
  configuredModelName: string | undefined,
) =>
  configuredModelName === GLM_FLASH_IMAGE_DOWNLOAD_MODEL &&
  model.provider === "openrouter" &&
  model.modelId === GLM_FLASH_IMAGE_DOWNLOAD_SLUG;

/** An OpenRouter HTTP 413 whose bounded body or message carries the fixed marker. */
const isMarkedImageDownloadRejection = (
  error: unknown,
): error is APICallError => {
  if (!APICallError.isInstance(error) || error.statusCode !== 413) return false;
  if (isLocalOpenRouterRequestSizeGuardError(error)) return false;
  const body =
    typeof error.responseBody === "string" &&
    error.responseBody.length <= MAX_INSPECTED_REJECTION_CHARS
      ? error.responseBody
      : "";
  return [error.message.slice(0, MAX_INSPECTED_REJECTION_CHARS), body].some(
    (text) => text.includes(DEEPSEEK_IMAGE_DOWNLOAD_MARKER),
  );
};

const isImageMediaType = (mediaType: unknown) =>
  typeof mediaType === "string" && /^image\//i.test(mediaType);

const isImageFilePart = (
  part: PromptPart,
): part is Extract<PromptPart, { type: "file" }> =>
  part.type === "file" && isImageMediaType(part.mediaType);

const isHttpsImage = (data: unknown) => {
  try {
    return (
      (data instanceof URL || typeof data === "string") &&
      new URL(data).protocol === "https:"
    );
  } catch {
    return false;
  }
};

/** Count individual HTTPS user image parts, including repeated URLs. */
const countUserHttpsImages = (
  prompt: Prompt,
  { allowMixedMedia = false }: { allowMixedMedia?: boolean } = {},
): number | undefined => {
  let count = 0;
  for (const message of prompt) {
    if (
      message.role === "system" ||
      (allowMixedMedia && message.role !== "user")
    )
      continue;
    for (const part of message.content) {
      if (message.role === "user") {
        if (!isImageFilePart(part)) continue;
        if (isHttpsImage(part.data)) count++;
        else if (!allowMixedMedia) return;
        continue;
      }
      if (isImageFilePart(part)) return;
      if (
        part.type === "tool-result" &&
        part.output.type === "content" &&
        part.output.value.some(
          (item) =>
            item.type.startsWith("image-") ||
            item.type === "file-url" ||
            ("mediaType" in item && isImageMediaType(item.mediaType)),
        )
      )
        return;
    }
  }
  return count;
};

/**
 * Only omit images separated from the latest image batch by an assistant
 * answer. Adjacent user messages can belong to one dispatch. Neither a tool
 * exchange nor a trailing text-only nudge proves the batch is historical.
 */
const countOmittableEarlierUserImages = (
  prompt: Prompt,
  { allowMixedMedia = false }: { allowMixedMedia?: boolean } = {},
): number | undefined => {
  const latestBatch = prompt.findLastIndex(
    (message) =>
      message.role === "user" && message.content.some(isImageFilePart),
  );
  if (latestBatch < 1) return 0;
  const boundary = prompt.findLastIndex(
    (message, index) =>
      index < latestBatch &&
      message.role === "assistant" &&
      message.content.some(
        (part) => part.type === "text" && part.text.trim().length > 0,
      ) &&
      message.content.every(
        (part) => part.type === "text" || part.type === "reasoning",
      ),
  );
  if (boundary < 1) return 0;
  let total = 0;
  let earlier = 0;
  for (const [index, message] of prompt.entries()) {
    if (message.role === "system") continue;
    if (message.role !== "user") {
      if (!allowMixedMedia && message.content.some(isImageFilePart)) return;
      continue;
    }
    for (const part of message.content) {
      if (!isImageFilePart(part)) continue;
      if (!isHttpsImage(part.data)) {
        if (allowMixedMedia) continue;
        return;
      }
      total++;
      if (index < boundary) earlier++;
    }
  }
  return Math.max(
    0,
    Math.min(earlier, total - DEEPSEEK_IMAGE_DOWNLOAD_RETAINED_IMAGES),
  );
};

type StreamResult = Awaited<
  ReturnType<
    Parameters<
      NonNullable<LanguageModelMiddleware["wrapStream"]>
    >[0]["doStream"]
  >
>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer T> ? T : never;

/** Bounded pre-output buffer; more metadata than this forwards unchanged. */
const MAX_PEEKED_METADATA_PARTS = 8;

/**
 * Read only up to the first non-metadata part. When it is the same call's
 * exact downloaded-image 413 with nothing but metadata before it, the SDK has
 * seen nothing, so `retry` replaces the whole call: its own metadata, request
 * and response. Anything else is forwarded unchanged, in order, on demand.
 */
async function replaceInBandImageRejection(
  result: StreamResult,
  signal: AbortSignal,
  canRetry: () => boolean,
  retry: () => Promise<StreamResult>,
): Promise<StreamResult> {
  const reader = result.stream.getReader();
  const pending: StreamPart[] = [];
  let done = false;
  let failure: { error: unknown } | undefined;
  // Until doStream returns there is no SDK reader to propagate cancellation.
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    while (pending.length <= MAX_PEEKED_METADATA_PARTS) {
      const next = await reader.read();
      if (next.done) {
        done = true;
        break;
      }
      pending.push(next.value);
      if (
        next.value.type !== "stream-start" &&
        next.value.type !== "response-metadata"
      )
        break;
    }
  } catch (error) {
    failure = { error };
  } finally {
    signal.removeEventListener("abort", abort);
  }
  if (signal.aborted) {
    reader.releaseLock();
    throw signal.reason;
  }
  const first = pending.at(-1);
  if (
    !done &&
    !failure &&
    first?.type === "error" &&
    getSameCallDeepSeekImageDownloadPriorParts(first.error) ===
      "metadata_only" &&
    canRetry()
  ) {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
    signal.throwIfAborted();
    return retry();
  }
  return {
    ...result,
    stream: new ReadableStream<StreamPart>(
      {
        async pull(controller) {
          const part = pending.shift();
          if (part) return controller.enqueue(part);
          if (failure) {
            reader.releaseLock();
            return controller.error(failure.error);
          }
          try {
            const next = done ? undefined : await reader.read();
            if (!next || next.done) {
              reader.releaseLock();
              controller.close();
            } else controller.enqueue(next.value);
          } catch (error) {
            reader.releaseLock();
            controller.error(error);
          }
        },
        cancel(reason) {
          const canceled = reader.cancel(reason);
          reader.releaseLock();
          return canceled;
        },
      },
      { highWaterMark: 0 },
    ),
  };
}

/**
 * Preserve the strict JSON size comparison without materializing millions of
 * indexed properties for SDK downloads. Count the ASCII inside {"0":v0,...}
 * directly. Buffer.toJSON, URLs and non-byte content keep native serialization.
 * SDK byte arrays have no extra enumerable fields. Ignoring any custom fields
 * on a download would only make the original prompt look smaller.
 */
const jsonUtf8Bytes = (prompt: Prompt) => {
  let omitted = 0;
  const json = JSON.stringify(prompt, (_key, item: unknown) => {
    if (
      !ArrayBuffer.isView(item) ||
      Object.getPrototypeOf(item) !== Uint8Array.prototype ||
      Object.hasOwn(item, "length")
    ) {
      return item;
    }
    const bytes = item as Uint8Array;
    const length = bytes.length;
    if (length === 0) return {};

    // Two quotes, a colon, one index digit and a comma per entry except
    // the last comma. Every index >= 10, 100, ... adds another digit.
    omitted += 5 * length - 1;
    for (let power = 10; power < length; power *= 10) {
      omitted += length - power;
    }
    for (let i = 0; i < length; i++) {
      const byte = bytes[i];
      omitted += byte < 10 ? 1 : byte < 100 ? 2 : 3;
    }
    return {};
  });
  return new TextEncoder().encode(json).byteLength + omitted;
};

const omitOlderUserImages = (prompt: Prompt, count: number): Prompt => {
  let remaining = count;
  return prompt.map((message) => {
    if (!remaining || message.role !== "user") return message;
    const before = remaining;
    const content = message.content.map((part) => {
      if (!remaining || !isImageFilePart(part) || !isHttpsImage(part.data))
        return part;
      remaining--;
      return { type: "text" as const, text: DEEPSEEK_IMAGE_OMITTED_TEXT };
    });
    return before === remaining ? message : { ...message, content };
  });
};

/** Recover only before model output. Never replay a tool or a partial response. */
export function withProviderRequestSizeRecovery(
  model: LanguageModel,
  options: {
    state: ProviderRequestSizeRecoveryState;
    abortSignal: AbortSignal;
    /** Configured model key for this wrapped attempt; opts Agent GLM Flash into image recovery. */
    configuredModelName?: string;
    compact: () => Promise<string | undefined>;
    commit: (
      summary: string,
      retryParams: ProviderRequestRetryParams,
    ) => void | Promise<void>;
    /** Diagnostics: each prompt sent to doStream, then undefined if it rejects. */
    observePrompt?: (prompt: Prompt | undefined) => void;
  },
): LanguageModel {
  if (typeof model === "string" || model.specificationVersion !== "v3")
    return model;
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v3",
      wrapStream: async ({ params: requestedParams }) => {
        const state = options.state;
        const deepSeek = isDeepSeekFlashOpenRouter(model);
        const glm = isGlmFlashAgentOpenRouter(
          model,
          options.configuredModelName,
        );
        // Only the model that spent the run's retry keeps its allocation.
        const priorImageRetry =
          state.imageDownload?.omittedCount !== undefined &&
          state.imageDownload.model ===
            (glm ? GLM_FLASH_IMAGE_DOWNLOAD_MODEL : undefined);
        // Preserve the policy that admitted the original retry across later steps.
        let excessImages = 0;
        if ((deepSeek || glm) && priorImageRetry) {
          const mixed = { allowMixedMedia: true };
          excessImages =
            state.imageDownload?.source === "stream_error_part"
              ? (countOmittableEarlierUserImages(
                  requestedParams.prompt,
                  mixed,
                ) ?? 0)
              : (countUserHttpsImages(requestedParams.prompt, mixed) ?? 0) -
                DEEPSEEK_IMAGE_DOWNLOAD_RETAINED_IMAGES;
        }
        const params =
          excessImages > 0
            ? {
                ...requestedParams,
                prompt: omitOlderUserImages(
                  requestedParams.prompt,
                  excessImages,
                ),
              }
            : requestedParams;
        const observe = (prompt?: Prompt) => {
          try {
            options.observePrompt?.(prompt);
          } catch {
            // Diagnostics must never change the provider request.
          }
        };
        const retryImages = async (
          omittedCount: number,
          details?: Pick<
            NonNullable<ProviderRequestSizeRecoveryState["imageDownload"]>,
            "model" | "source"
          >,
        ) => {
          // Spend the run budget before starting the second HTTP request.
          const imageDownload: NonNullable<
            ProviderRequestSizeRecoveryState["imageDownload"]
          > = { stage: "retrying", omittedCount, ...details };
          state.imageDownload = imageDownload;
          const retryParams = {
            ...params,
            prompt: omitOlderUserImages(params.prompt, omittedCount),
          };
          try {
            observe(retryParams.prompt);
            const result = await model.doStream(retryParams);
            state.lastStreamBoundary = "stream_returned";
            imageDownload.stage = "retry_stream_returned";
            return result;
          } catch (retryError) {
            observe();
            state.lastStreamBoundary = "do_stream_rejected";
            imageDownload.stage = "retry_rejected";
            throw retryError;
          }
        };
        let result: StreamResult;
        try {
          observe(params.prompt);
          result = await model.doStream(params);
          state.lastStreamBoundary = "stream_returned";
        } catch (error) {
          observe();
          state.lastStreamBoundary = "do_stream_rejected";
          if (
            (deepSeek || glm) &&
            isMarkedImageDownloadRejection(error) &&
            (!glm || error.url === OPENROUTER_CHAT_COMPLETIONS_URL)
          ) {
            const imageModel = glm
              ? ({ model: GLM_FLASH_IMAGE_DOWNLOAD_MODEL } as const)
              : undefined;
            // Never routed to generic compaction, which declines media errors.
            if (
              state.imageDownload?.omittedCount !== undefined ||
              options.abortSignal.aborted ||
              params.abortSignal?.aborted
            )
              throw error;
            const imageCount = countUserHttpsImages(params.prompt);
            if (
              imageCount === undefined ||
              imageCount <= DEEPSEEK_IMAGE_DOWNLOAD_RETAINED_IMAGES
            ) {
              state.imageDownload = {
                stage:
                  imageCount === undefined
                    ? "declined_media_shape"
                    : "declined_not_reducible",
                ...imageModel,
              };
              throw error;
            }
            const omittedCount =
              imageCount - DEEPSEEK_IMAGE_DOWNLOAD_RETAINED_IMAGES;
            return retryImages(omittedCount, imageModel);
          }
          if (
            state.attempted ||
            options.abortSignal.aborted ||
            params.abortSignal?.aborted
          )
            throw error;
          const details = extractErrorDetails(error);
          const status = getProviderStatusCode(details);
          const overflow = classifyProviderOverflowError(error);
          const mediaCode =
            typeof details.providerErrorCode === "string" &&
            /^(?:media|image|file)[_-]/i.test(details.providerErrorCode);
          if (
            !isLocalOpenRouterRequestSizeGuardError(error) &&
            !(
              !mediaCode &&
              overflow !== "media" &&
              (status === 413 || (status === 400 && overflow === "context"))
            )
          )
            throw error;
          // Shared across all model wrappers and SDK/provider retries in this run.
          state.attempted = true;
          state.firstAttemptStage = "compacting";
          let summary: string | undefined;
          try {
            summary = await options.compact();
          } catch (compactionError) {
            state.firstAttemptStage = "compaction_rejected";
            throw compactionError;
          }
          const checkRetryCancellation = () => {
            if (options.abortSignal.aborted || params.abortSignal?.aborted)
              state.firstAttemptStage = "cancelled_before_retry";
            options.abortSignal.throwIfAborted();
            params.abortSignal?.throwIfAborted();
          };
          checkRetryCancellation();
          if (!summary) {
            state.firstAttemptStage = "no_summary";
            throw error;
          }
          const prompt: typeof params.prompt = [
            ...params.prompt.filter((message) => message.role === "system"),
            { role: "user", content: [{ type: "text", text: summary }] },
          ];
          if (jsonUtf8Bytes(prompt) >= jsonUtf8Bytes(params.prompt)) {
            state.firstAttemptStage = "summary_not_smaller";
            throw error;
          }
          const retryParams = { ...params, prompt };
          state.firstAttemptStage = "committing_replacement";
          // The replacement can lower its output cap after checking live
          // runtime costs. Do not dispatch until that check has settled.
          await options.commit(summary, retryParams);
          checkRetryCancellation();
          // Same model, system, tools, tool choice and provider options. A second
          // rejection (including a lower upstream limit) propagates normally.
          try {
            observe(retryParams.prompt);
            const result = await model.doStream(retryParams);
            state.lastStreamBoundary = "stream_returned";
            state.firstAttemptStage = "retry_stream_returned";
            return result;
          } catch (retryError) {
            observe();
            state.lastStreamBoundary = "do_stream_rejected";
            state.firstAttemptStage = "retry_rejected";
            throw retryError;
          }
        }
        // DeepSeek Flash can also return a stream whose first output is the
        // downloaded-image 413. Peek only when an unspent retry could help.
        const inBandOmitted =
          deepSeek && state.imageDownload?.omittedCount === undefined
            ? (countOmittableEarlierUserImages(params.prompt) ?? 0)
            : 0;
        if (inBandOmitted === 0) return result;
        return replaceInBandImageRejection(
          result,
          params.abortSignal
            ? AbortSignal.any([options.abortSignal, params.abortSignal])
            : options.abortSignal,
          () => state.imageDownload?.omittedCount === undefined,
          () => retryImages(inBandOmitted, { source: "stream_error_part" }),
        );
      },
    },
  });
}

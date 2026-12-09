import {
  APICallError,
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import { DEEPSEEK_1017_SLUG } from "@/lib/experiments/paid-deepseek-1017";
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
    /** Set only for Agent GLM Flash; absent (including older state) means DeepSeek 1017. */
    model?: typeof GLM_FLASH_IMAGE_DOWNLOAD_MODEL;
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

const isDeepSeek1017OpenRouter = (model: {
  provider: string;
  modelId: string;
}) => model.provider === "openrouter" && model.modelId === DEEPSEEK_1017_SLUG;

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

/** Only pre-stream rejections are replayable; never replay a partially consumed stream. */
export function withProviderRequestSizeRecovery(
  model: LanguageModel,
  options: {
    state: ProviderRequestSizeRecoveryState;
    abortSignal: AbortSignal;
    /** Configured model key for this wrapped attempt; opts Agent GLM Flash into image recovery. */
    configuredModelName?: string;
    compact: () => Promise<string | undefined>;
    commit: (summary: string, retryParams: ProviderRequestRetryParams) => void;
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
        const deepSeek = isDeepSeek1017OpenRouter(model);
        const glm = isGlmFlashAgentOpenRouter(
          model,
          options.configuredModelName,
        );
        // Only the model that spent the run's retry keeps its allocation.
        const priorImageRetry =
          state.imageDownload?.omittedCount !== undefined &&
          state.imageDownload.model ===
            (glm ? GLM_FLASH_IMAGE_DOWNLOAD_MODEL : undefined);
        // Initial retry eligibility excludes mixed media. Later tool images
        // must not bring back user images the retry already left out.
        const currentImageCount =
          (deepSeek || glm) && priorImageRetry
            ? (countUserHttpsImages(requestedParams.prompt, {
                allowMixedMedia: true,
              }) ?? 0)
            : 0;
        const excessImages =
          currentImageCount - DEEPSEEK_IMAGE_DOWNLOAD_RETAINED_IMAGES;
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
        try {
          const result = await model.doStream(params);
          state.lastStreamBoundary = "stream_returned";
          return result;
        } catch (error) {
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
            // Spend the run budget before starting the second HTTP request.
            const imageDownload: NonNullable<
              ProviderRequestSizeRecoveryState["imageDownload"]
            > = { stage: "retrying", omittedCount, ...imageModel };
            state.imageDownload = imageDownload;
            const retryParams = {
              ...params,
              prompt: omitOlderUserImages(params.prompt, omittedCount),
            };
            try {
              const result = await model.doStream(retryParams);
              state.lastStreamBoundary = "stream_returned";
              imageDownload.stage = "retry_stream_returned";
              return result;
            } catch (retryError) {
              state.lastStreamBoundary = "do_stream_rejected";
              imageDownload.stage = "retry_rejected";
              throw retryError;
            }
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
          if (options.abortSignal.aborted || params.abortSignal?.aborted)
            state.firstAttemptStage = "cancelled_before_retry";
          options.abortSignal.throwIfAborted();
          params.abortSignal?.throwIfAborted();
          if (!summary) {
            state.firstAttemptStage = "no_summary";
            throw error;
          }
          const prompt: typeof params.prompt = [
            ...params.prompt.filter((message) => message.role === "system"),
            { role: "user", content: [{ type: "text", text: summary }] },
          ];
          const bytes = (value: unknown) =>
            new TextEncoder().encode(JSON.stringify(value)).byteLength;
          if (bytes(prompt) >= bytes(params.prompt)) {
            state.firstAttemptStage = "summary_not_smaller";
            throw error;
          }
          const retryParams = { ...params, prompt };
          state.firstAttemptStage = "committing_replacement";
          options.commit(summary, retryParams);
          // Same model, system, tools, tool choice and provider options. A second
          // rejection (including a lower upstream limit) propagates normally.
          try {
            const result = await model.doStream(retryParams);
            state.lastStreamBoundary = "stream_returned";
            state.firstAttemptStage = "retry_stream_returned";
            return result;
          } catch (retryError) {
            state.lastStreamBoundary = "do_stream_rejected";
            state.firstAttemptStage = "retry_rejected";
            throw retryError;
          }
        }
      },
    },
  });
}

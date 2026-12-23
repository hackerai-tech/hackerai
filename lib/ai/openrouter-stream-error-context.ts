import {
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";

import {
  recordOpenRouterStreamErrorContext,
  type OpenRouterStreamErrorContext,
} from "@/lib/utils/openrouter-stream-error-context";
import { isDeepSeekFlashRouteServedModelId } from "@/lib/experiments/paid-deepseek-1017";
import {
  DEEPSEEK_IMAGE_DOWNLOAD_MARKER,
  MAX_INSPECTED_REJECTION_CHARS,
} from "@/lib/chat/provider-request-size-recovery";
import { createGrokBedrockWireCall } from "./grok-bedrock-prompt-cap-diagnostic";
import {
  describeOpenRouterRequestJsonEscape,
  isOpenRouterJsonEscapeRejection,
} from "./openrouter-request-json-escape";
import {
  describeBedrockStreamRejection,
  ownRequestBodyValues,
  ownStreamRequestBody,
  reportBedrockToolPairingRejection,
} from "./openrouter-tool-pairing-diagnostic";

type StreamResult = Awaited<
  ReturnType<
    Parameters<
      NonNullable<LanguageModelMiddleware["wrapStream"]>
    >[0]["doStream"]
  >
>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer T> ? T : never;

/** Snapshot only opaque router IDs; never retain other headers or invoke getters. */
function headerContext(headers: unknown): OpenRouterStreamErrorContext {
  if (headers === undefined || headers === null)
    return {
      version: 1,
      source: "sdk_error_part",
      headers: "absent",
      association: "same_call",
    };
  if (typeof headers !== "object") throw new Error("Unreadable headers");
  /** Read only allowlisted own values; a getter cannot supply diagnostic evidence. */
  const header = (name: string) => {
    if (headers instanceof Headers)
      return Headers.prototype.get.call(headers, name);
    const key = Object.keys(headers).find((key) => key.toLowerCase() === name);
    if (!key) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(headers, key);
    if (descriptor && !("value" in descriptor))
      throw new Error("Unreadable header");
    return descriptor?.value;
  };
  const generation =
    header("x-generation-id") ?? header("x-openrouter-generation-id");
  const request = header("request-id") ?? header("x-request-id");
  return {
    version: 1,
    source: "sdk_error_part",
    headers: "present",
    association: "same_call",
    ...(typeof generation === "string" &&
    /^gen-[A-Za-z0-9_-]{1,128}$/.test(generation)
      ? { generationId: generation }
      : {}),
    ...(typeof request === "string" &&
    /^req-[A-Za-z0-9_-]{1,128}$/.test(request)
      ? { requestId: request }
      : {}),
  };
}

/** An own data property; accessors and absent keys are not evidence. */
function ownValue(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/** A DeepSeek Flash in-band 413 that carries the fixed download marker. */
function isDeepSeekImageDownloadErrorPart(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  try {
    return (
      (ownValue(error, "code") === 413 ||
        ownValue(error, "statusCode") === 413) &&
      ["message", "responseBody"].some((key) => {
        const text = ownValue(error, key);
        return (
          typeof text === "string" &&
          text
            .slice(0, MAX_INSPECTED_REJECTION_CHARS)
            .includes(DEEPSEEK_IMAGE_DOWNLOAD_MARKER)
        );
      })
    );
  } catch {
    return false;
  }
}

/** Observe same-call SDK error parts without replacing errors or stream values. */
export function withOpenRouterStreamErrorContext(
  model: LanguageModel,
  options: {
    /** Opt in only for a route that OpenRouter pins to Amazon Bedrock. */
    bedrockToolPairingDiagnostic?: boolean;
    bedrockStreamRejectionDiagnostic?: boolean;
  } = {},
): LanguageModel {
  if (typeof model === "string" || model.specificationVersion !== "v3")
    return model;
  const deepSeekFlash = isDeepSeekFlashRouteServedModelId(model.modelId);
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v3",
      /** Keep response ownership local to this invocation, including overlapping streams. */
      wrapStream: async ({ doStream }) => {
        const inspectToolPairing =
          options.bedrockToolPairingDiagnostic === true;
        // Scope only this opted-in call so its own outbound fetch binds to it.
        const wire = options.bedrockStreamRejectionDiagnostic
          ? createGrokBedrockWireCall()
          : undefined;
        let result: StreamResult;
        try {
          result = await (wire ? wire.run(doStream) : doStream());
        } catch (error) {
          if (inspectToolPairing)
            reportBedrockToolPairingRejection(error, "sdk_http_rejection", () =>
              ownRequestBodyValues(error),
            );
          throw error;
        }
        const call = {};
        let jsonEscapeReported = false;
        let toolPairingReported = false;
        let priorNonMetadataPart = false;
        let context: OpenRouterStreamErrorContext;
        try {
          context = headerContext(result.response?.headers);
        } catch {
          context = {
            version: 1,
            source: "sdk_error_part",
            headers: "unreadable",
            association: "same_call",
          };
        }
        return {
          ...result,
          stream: result.stream.pipeThrough(
            new TransformStream<StreamPart, StreamPart>({
              transform(part, controller) {
                let metadataPart = false;
                try {
                  const type = part.type;
                  metadataPart =
                    type === "stream-start" || type === "response-metadata";
                  if (type === "error") {
                    const bedrockRejection =
                      options.bedrockStreamRejectionDiagnostic
                        ? describeBedrockStreamRejection(part.error)
                        : undefined;
                    recordOpenRouterStreamErrorContext(
                      part.error,
                      call,
                      bedrockRejection
                        ? { ...context, bedrockRejection }
                        : context,
                      // The observer has already seen these bytes: it reads
                      // each chunk before the SDK can parse it.
                      bedrockRejection?.promptContextLimit
                        ? wire?.snapshot()
                        : undefined,
                      // Measured before this part updates the call's history.
                      deepSeekFlash &&
                        isDeepSeekImageDownloadErrorPart(part.error)
                        ? priorNonMetadataPart
                          ? "nonmetadata"
                          : "metadata_only"
                        : undefined,
                    );
                    if (
                      deepSeekFlash &&
                      !jsonEscapeReported &&
                      isOpenRouterJsonEscapeRejection(part.error)
                    ) {
                      jsonEscapeReported = true;
                      console.warn(
                        JSON.stringify({
                          event: "openrouter_request_json_escape_diagnostic",
                          diagnostic_version: 1,
                          source: "sdk_request_body",
                          ...describeOpenRouterRequestJsonEscape(
                            result.request?.body,
                          ),
                        }),
                      );
                    }
                    if (
                      inspectToolPairing &&
                      !toolPairingReported &&
                      reportBedrockToolPairingRejection(
                        part.error,
                        "sdk_error_part",
                        () => ownStreamRequestBody(result),
                      )
                    )
                      toolPairingReported = true;
                  }
                } catch {
                  // Diagnostics must not interfere with forwarding the original part.
                }
                // Unknown, unreadable and error parts conservatively count.
                if (deepSeekFlash && !metadataPart) priorNonMetadataPart = true;
                controller.enqueue(part);
              },
            }),
          ),
        };
      },
    },
  });
}

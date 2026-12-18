import { describe, it, expect } from "@jest/globals";
import { rethrowBrowserHandoffReadError } from "@/lib/ai/browser-handoff/read-error";
import { APICallError } from "ai";
import {
  isCancellationError,
  classifyProviderOverflowError,
  createProviderContentBlockedFinishReasonError,
  extractErrorDetails,
  extractRetryAttempts,
  getErrorMessage,
  getUserFriendlyProviderError,
  getProviderErrorCategory,
  getProviderStatusCode,
  isInvalidImageInputError,
  isProviderContentBlockedError,
  isProviderContentBlockedFinishReasonError,
  isProviderContentFilterFinishReason,
  isProviderStreamTerminatedError,
  isProviderRequestRejectionError,
  isRetriableProviderStreamDisconnectError,
} from "../error-utils";

const apiCallError = (overrides: Record<string, unknown>) =>
  Object.assign(new Error("Internal Server Error"), {
    name: "AI_APICallError",
    statusCode: 500,
    ...overrides,
  });

const retryError = (errors: unknown[]) =>
  Object.assign(new Error("Failed after 3 attempts."), {
    name: "AI_RetryError",
    errors,
  });

describe("missing error messages", () => {
  it.each([undefined, { message: undefined }, { toJSON: () => undefined }])(
    "keeps structured error extraction safe without serialized text",
    (value) => {
      expect(getErrorMessage(value)).toBe("Unknown error occurred");
      expect(extractErrorDetails(value)).toMatchObject({
        errorName: "UnknownError",
        errorMessage: "Unknown error occurred",
      });
    },
  );

  it("does not throw when a provider message contains a circular value", () => {
    const value: { message?: unknown } = {};
    value.message = value;
    expect(getErrorMessage(value)).toBe("Unknown error occurred");
  });
});

describe("extractRetryAttempts -> request_id", () => {
  it("extracts OpenRouter provider metadata from data.error.metadata", () => {
    const err = apiCallError({
      data: {
        id: "gen-1778016347-NLwcIgc6sf7HbOc1VW4x",
        error: {
          code: 502,
          message: "Upstream idle timeout exceeded",
          metadata: {
            provider_name: "Moonshot AI",
            raw: "upstream idle timeout exceeded after 60s",
          },
        },
      },
    });

    expect(extractErrorDetails(err)).toMatchObject({
      providerName: "Moonshot AI",
      providerErrorCode: 502,
      providerErrorMessage: "Upstream idle timeout exceeded",
      providerRawError: "upstream idle timeout exceeded after 60s",
      openrouterGenerationId: "gen-1778016347-NLwcIgc6sf7HbOc1VW4x",
    });
  });

  it("extracts OpenRouter provider metadata from responseBody JSON", () => {
    const err = apiCallError({
      responseBody: JSON.stringify({
        id: "gen-9999999999-abcdefabcdef",
        error: {
          code: 503,
          message: "Provider overloaded",
          metadata: {
            provider_name: "Anthropic",
          },
        },
      }),
    });

    expect(extractErrorDetails(err)).toMatchObject({
      providerName: "Anthropic",
      providerErrorCode: 503,
      providerErrorMessage: "Provider overloaded",
      openrouterGenerationId: "gen-9999999999-abcdefabcdef",
    });
  });

  it("extracts OpenRouter provider metadata from a direct parsed error body", () => {
    const err = {
      message: "Provider returned error",
      code: 400,
      id: "gen-direct-400",
      error: {
        code: 400,
        message: "Provider returned error",
        metadata: {
          provider_name: "Anthropic",
          raw: "tool_result without corresponding tool_use",
        },
      },
    };

    expect(extractErrorDetails(err)).toMatchObject({
      providerName: "Anthropic",
      providerErrorCode: 400,
      providerErrorMessage: "Provider returned error",
      providerRawError: "tool_result without corresponding tool_use",
      openrouterGenerationId: "gen-direct-400",
    });
  });

  it("prefers OpenRouter gen-id from error.data over cf-ray header", () => {
    const err = retryError([
      apiCallError({
        data: { id: "gen-1778016347-NLwcIgc6sf7HbOc1VW4x" },
        responseHeaders: { "cf-ray": "9f72c2a5a959778a-IAD" },
      }),
    ]);

    const attempts = extractRetryAttempts(err);
    expect(attempts).toBeDefined();
    expect(attempts?.[0].request_id).toBe(
      "gen-1778016347-NLwcIgc6sf7HbOc1VW4x",
    );
    expect(attempts?.[0].status_code).toBe(500);
    expect(attempts?.[0].error_name).toBe("AI_APICallError");
  });

  it("accepts a req- id from data.id (no gen- prefix required)", () => {
    const err = retryError([
      apiCallError({
        data: { id: "req-1778016347-xR1Km9PePxpLUOKwXsqW" },
        responseHeaders: { "cf-ray": "9f72c2a5a959778a-IAD" },
      }),
    ]);

    expect(extractRetryAttempts(err)?.[0].request_id).toBe(
      "req-1778016347-xR1Km9PePxpLUOKwXsqW",
    );
  });

  it("falls back to data.request_id (req-…) when no gen id", () => {
    const err = retryError([
      apiCallError({
        data: { request_id: "req-1778016347-xR1Km9PePxpLUOKwXsqW" },
        responseHeaders: { "cf-ray": "9f72c2a5a959778a-IAD" },
      }),
    ]);

    expect(extractRetryAttempts(err)?.[0].request_id).toBe(
      "req-1778016347-xR1Km9PePxpLUOKwXsqW",
    );
  });

  it("parses gen-id out of responseBody string when data is missing", () => {
    const err = retryError([
      apiCallError({
        responseBody: JSON.stringify({
          id: "gen-9999999999-abcdefabcdef",
          error: { message: "Internal Server Error" },
        }),
        responseHeaders: { "cf-ray": "9f72c2a5a959778a-IAD" },
      }),
    ]);

    expect(extractRetryAttempts(err)?.[0].request_id).toBe(
      "gen-9999999999-abcdefabcdef",
    );
  });

  it("prefers x-generation-id header over cf-ray when no body id is present", () => {
    const err = retryError([
      apiCallError({
        responseHeaders: {
          "x-generation-id": "gen-1778028118-8p4SD1KZJCPm5JpEOwtC",
          "cf-ray": "9f72bbfae8f83b5c-IAD",
        },
      }),
    ]);

    expect(extractRetryAttempts(err)?.[0].request_id).toBe(
      "gen-1778028118-8p4SD1KZJCPm5JpEOwtC",
    );
  });

  it("falls back to cf-ray header when neither body nor x-generation-id is present", () => {
    const err = retryError([
      apiCallError({
        responseHeaders: { "cf-ray": "9f72bbfae8f83b5c-IAD" },
      }),
    ]);

    expect(extractRetryAttempts(err)?.[0].request_id).toBe(
      "9f72bbfae8f83b5c-IAD",
    );
  });

  it("falls back to cf-ray when responseBody is malformed JSON", () => {
    const err = retryError([
      apiCallError({
        responseBody: "<html>upstream 502</html>",
        responseHeaders: { "cf-ray": "9f72bbfae8f83b5c-IAD" },
      }),
    ]);

    expect(extractRetryAttempts(err)?.[0].request_id).toBe(
      "9f72bbfae8f83b5c-IAD",
    );
  });

  it("returns one attempt per inner error and preserves order", () => {
    const err = retryError([
      apiCallError({
        data: { id: "gen-aaa" },
        responseHeaders: { "cf-ray": "ray-1" },
      }),
      apiCallError({
        data: { id: "gen-bbb" },
        responseHeaders: { "cf-ray": "ray-2" },
      }),
      apiCallError({
        responseHeaders: { "cf-ray": "ray-3" },
      }),
    ]);

    const ids = extractRetryAttempts(err)?.map((a) => a.request_id);
    expect(ids).toEqual(["gen-aaa", "gen-bbb", "ray-3"]);
  });

  it("adds provider name to retry attempts when OpenRouter exposes it", () => {
    const err = retryError([
      apiCallError({
        data: {
          error: {
            metadata: {
              provider_name: "Google",
            },
          },
        },
      }),
    ]);

    expect(extractRetryAttempts(err)?.[0].provider_name).toBe("Google");
  });

  it("returns undefined when error has no errors[] array", () => {
    expect(extractRetryAttempts(new Error("nope"))).toBeUndefined();
  });
});

describe("extractErrorDetails -> wrapped provider errors", () => {
  it("extracts nested OpenRouter details from generic provider wrappers", () => {
    const nested = apiCallError({
      statusCode: 400,
      responseBody: JSON.stringify({
        id: "gen-400-wrapper",
        error: {
          code: 400,
          message: "Provider returned error",
          metadata: {
            provider_name: "Anthropic",
            raw: "tool_result without corresponding tool_use",
          },
        },
      }),
      requestBodyValues: {
        messages: [{ role: "user", content: "SECRET_PROMPT_TEXT" }],
      },
    });
    const err = {
      message: "Provider returned error",
      code: 400,
      error: nested,
    };

    const details = extractErrorDetails(err);

    expect(details).toMatchObject({
      errorName: "AI_APICallError",
      errorMessage: "Provider returned error",
      errorCode: 400,
      statusCode: 400,
      providerName: "Anthropic",
      providerErrorCode: 400,
      providerErrorMessage: "Provider returned error",
      providerRawError: "tool_result without corresponding tool_use",
      openrouterGenerationId: "gen-400-wrapper",
    });
    expect(getProviderStatusCode(details)).toBe(400);
    expect(getProviderErrorCategory(details)).toBe("provider_4xx");
    expect(JSON.stringify(details)).not.toContain("SECRET_PROMPT_TEXT");
  });

  it("omits opaque provider payloads while retaining bounded diagnostics", () => {
    const privateAttachmentText = "PRIVATE_ATTACHMENT_TEXT";
    const inlineImage = "data:image/png;base64,PRIVATE_INLINE_IMAGE";
    const responseBody = JSON.stringify({
      id: "gen-private-provider-payload",
      error: {
        code: 400,
        message: "The document could not be downloaded from the provided URL.",
        metadata: {
          provider_name: "DeepSeek",
          file_annotations: [
            { parsed_content: privateAttachmentText, preview: inlineImage },
          ],
        },
      },
    });
    const err = apiCallError({
      statusCode: 400,
      responseBody,
      data: {
        id: "gen-private-provider-payload",
        error: {
          code: 400,
          message:
            "The document could not be downloaded from the provided URL.",
          metadata: {
            provider_name: "DeepSeek",
            file_annotations: [
              { parsed_content: privateAttachmentText, preview: inlineImage },
            ],
          },
        },
      },
    });

    const details = extractErrorDetails(err);
    const serialized = JSON.stringify(details);

    expect(details).toMatchObject({
      statusCode: 400,
      responseBodyPresent: true,
      responseBodyLength: responseBody.length,
      providerDataPresent: true,
      providerName: "DeepSeek",
      providerErrorCode: 400,
      providerErrorMessage:
        "The document could not be downloaded from the provided URL.",
      openrouterGenerationId: "gen-private-provider-payload",
    });
    expect(details).not.toHaveProperty("responseBody");
    expect(details).not.toHaveProperty("providerData");
    expect(serialized).not.toContain(privateAttachmentText);
    expect(serialized).not.toContain(inlineImage);
  });

  it("redacts credential flag assignments from the message, stack and cause", () => {
    const cause = new Error(
      "child exited 1: login --password='FAKE_CAUSE_PASSWORD' --retries=3",
    );
    const err = Object.assign(
      new Error(
        'scanner --api-key=FAKE_API_KEY --token="FAKE QUOTED TOKEN" --max_tokens=4096 failed',
        { cause },
      ),
      { statusCode: 401, code: "EAUTH" },
    );

    const details = extractErrorDetails(err);
    const serialized = JSON.stringify(details);

    for (const secret of [
      "FAKE_API_KEY",
      "FAKE QUOTED TOKEN",
      "FAKE_CAUSE_PASSWORD",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(details).toMatchObject({
      errorMessage:
        'scanner --api-key="[Redacted]" --token="[Redacted]" --max_tokens=4096 failed',
      cause: 'child exited 1: login --password="[Redacted]" --retries=3',
      statusCode: 401,
      errorCode: "EAUTH",
    });
    expect(details.errorStack).toContain(
      'scanner --api-key="[Redacted]" --token="[Redacted]" --max_tokens=4096 failed',
    );
    expect(getProviderErrorCategory(details)).toBe("provider_4xx");
  });

  it("omits malformed response bodies and circular provider data", () => {
    const privateAttachmentText = "PRIVATE_ATTACHMENT_TEXT";
    const responseBody = `<html>${privateAttachmentText}</html>`;
    const providerData: Record<string, unknown> = {
      annotation: privateAttachmentText,
    };
    providerData.circular = providerData;
    const err = apiCallError({ responseBody, data: providerData });

    const details = extractErrorDetails(err);
    const serialized = JSON.stringify(details);

    expect(details).toMatchObject({
      responseBodyPresent: true,
      responseBodyLength: responseBody.length,
      providerDataPresent: true,
    });
    expect(details).not.toHaveProperty("responseBody");
    expect(details).not.toHaveProperty("providerData");
    expect(serialized).not.toContain(privateAttachmentText);
  });
});

describe("provider error classification", () => {
  it("maps content-filter finish reasons to the existing content-blocked classification and copy", () => {
    const err = createProviderContentBlockedFinishReasonError();

    expect(isProviderContentFilterFinishReason(err.finishReason)).toBe(true);
    expect(isProviderContentBlockedFinishReasonError(err)).toBe(true);
    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe(
      "content_blocked",
    );
    expect(getUserFriendlyProviderError(err)).toBe(
      "The model provider blocked this request because the conversation content was flagged by its safety system. Edit your last message or remove sensitive or raw tool output, then try again.",
    );
  });

  it("classifies undici terminated errors as provider stream termination", () => {
    const cause = Object.assign(new Error("other side closed"), {
      code: "UND_ERR_SOCKET",
    });
    const err = Object.assign(new TypeError("terminated"), {
      cause,
    });

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe(
      "stream_terminated",
    );
    expect(extractErrorDetails(err)).toMatchObject({
      cause: "other side closed",
      errorCode: "UND_ERR_SOCKET",
    });
    expect(isProviderStreamTerminatedError(err)).toBe(true);
  });

  it("classifies ECONNRESET provider socket closures as stream termination", () => {
    const err = Object.assign(new TypeError("terminated"), {
      cause: Object.assign(new Error("read ECONNRESET"), {
        code: "ECONNRESET",
      }),
    });

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe(
      "stream_terminated",
    );
    expect(extractErrorDetails(err)).toMatchObject({ errorCode: "ECONNRESET" });
  });

  it("recognizes expired provider image URLs as user-correctable input", () => {
    const err = apiCallError({
      statusCode: 400,
      message:
        "Failed to download the provided image because the image host returned HTTP status 404.",
    });

    expect(isInvalidImageInputError(err)).toBe(true);
    expect(getUserFriendlyProviderError(err)).toBe(
      "An attached image is no longer available at its source URL. Reattach the image and try again.",
    );
  });

  it("explains a PDF page rejection without changing provider recovery", () => {
    const message =
      "image processing failed: processing failed: PDF pages exceed the remaining conversation image limit";
    const error = new APICallError({
      message: "Provider returned error",
      url: "https://us.openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 400,
      data: {
        error: {
          code: 400,
          metadata: { provider_name: "Amazon Bedrock", raw: message },
        },
      },
      isRetryable: false,
    });
    const guidance =
      "The PDF pages exceed this chat’s remaining image limit. Start a new chat and attach only the pages you need.";

    expect(getUserFriendlyProviderError(error)).toBe(guidance);
    expect(
      getUserFriendlyProviderError({ error: { code: 400, message } }),
    ).toBe(guidance);
    expect(
      getUserFriendlyProviderError(
        Object.assign(new Error("Provider terminal error", { cause: error }), {
          statusCode: 400,
        }),
      ),
    ).toBe(guidance);
    expect(
      getUserFriendlyProviderError(apiCallError({ statusCode: 429, message })),
    ).toContain("temporarily rate limited");
    expect(classifyProviderOverflowError(error)).toBeNull();
    expect(isProviderRequestRejectionError(error)).toBe(true);
  });

  it("keeps other PDF and image processing failures on their existing paths", () => {
    const error = apiCallError({
      statusCode: 400,
      message: "image processing failed: PDF pages could not be read",
    });
    expect(getUserFriendlyProviderError(error)).toContain(
      "The model could not process this request.",
    );
  });

  it("redacts signed image URLs from every extracted telemetry field", () => {
    const signedUrl =
      "https://bucket.s3.amazonaws.com/user-files/user_123/private-image.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=access-key&X-Amz-Signature=signature-secret";
    const err = Object.assign(
      new Error(
        `Failed to download the provided image at ${signedUrl} because the image host returned HTTP status 404.`,
      ),
      {
        statusCode: 400,
        url: signedUrl,
        responseBody: JSON.stringify({
          error: { message: `Image unavailable at ${signedUrl}` },
        }),
        cause: new Error(`Upstream rejected ${signedUrl}`),
      },
    );

    const details = extractErrorDetails(err);
    const attempts = extractRetryAttempts({ errors: [err] });
    const serialized = JSON.stringify({ details, attempts });

    expect(isInvalidImageInputError(err)).toBe(true);
    expect(attempts).toHaveLength(1);
    expect(details).toMatchObject({
      statusCode: 400,
      providerUrl: "[Redacted signed URL]",
    });
    expect(serialized).toContain("[Redacted signed URL]");
    expect(serialized).not.toContain("user-files");
    expect(serialized).not.toContain("access-key");
    expect(serialized).not.toContain("signature-secret");
  });

  it("classifies network-loss messages as provider stream termination", () => {
    const err = new Error("Network connection lost.");

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe(
      "stream_terminated",
    );
    expect(isProviderStreamTerminatedError(err)).toBe(true);
    expect(isRetriableProviderStreamDisconnectError(err)).toBe(true);
  });

  it("recognizes the Node read-reset cause without retrying generic fetch failures", () => {
    const error = new TypeError("fetch failed", {
      cause: new Error("read ECONNRESET"),
    });

    expect(getProviderErrorCategory(extractErrorDetails(error))).toBe(
      "stream_terminated",
    );
    expect(isRetriableProviderStreamDisconnectError(error)).toBe(true);
    expect(
      isRetriableProviderStreamDisconnectError(new TypeError("fetch failed")),
    ).toBe(false);
    expect(
      isRetriableProviderStreamDisconnectError(
        apiCallError({ statusCode: 400, cause: error }),
      ),
    ).toBe(false);
    expect(
      isRetriableProviderStreamDisconnectError(
        new DOMException("The operation was aborted", "AbortError"),
      ),
    ).toBe(false);
  });

  it.each([400, 401, 403, 429])(
    "keeps numeric %s codes ahead of disconnect wording",
    (code) => {
      const error = { code, message: "read ECONNRESET" };
      expect(getProviderErrorCategory(extractErrorDetails(error))).toBe(
        code === 429 ? "rate_limited" : "provider_4xx",
      );
      expect(isRetriableProviderStreamDisconnectError(error)).toBe(false);
    },
  );

  it("allows transient 5xx failures without requiring provider-specific wording", () => {
    expect(
      isRetriableProviderStreamDisconnectError(
        apiCallError({ statusCode: 502, message: "Network connection lost." }),
      ),
    ).toBe(true);
    expect(
      isRetriableProviderStreamDisconnectError(
        apiCallError({
          statusCode: 502,
          message: "Internal error during token generation",
        }),
      ),
    ).toBe(true);
    expect(
      isRetriableProviderStreamDisconnectError(
        apiCallError({ statusCode: 400, message: "Invalid request" }),
      ),
    ).toBe(false);
  });

  it("allows upstream idle timeouts to use replay-safe continuation", () => {
    expect(
      isRetriableProviderStreamDisconnectError({
        message: "Upstream idle timeout exceeded",
      }),
    ).toBe(true);
    expect(
      isRetriableProviderStreamDisconnectError({
        code: 502,
        message: "Bad Gateway",
      }),
    ).toBe(true);
  });

  it("classifies provider status codes before message patterns", () => {
    const err = apiCallError({
      statusCode: 503,
      message: "terminated",
    });

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe(
      "provider_5xx",
    );
  });

  it("uses top-level numeric provider error codes as status codes", () => {
    const err = {
      code: 400,
      message: "Provider returned error",
    };

    const details = extractErrorDetails(err);
    expect(getProviderStatusCode(details)).toBe(400);
    expect(getProviderErrorCategory(details)).toBe("provider_4xx");
  });

  it("classifies upstream idle timeouts without an HTTP status as provider timeouts", () => {
    const err = {
      code: 502,
      message: "Upstream idle timeout exceeded",
    };

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe("timeout");
  });

  it("uses nested provider status codes when direct HTTP status is missing", () => {
    const err = apiCallError({
      statusCode: undefined,
      responseBody: JSON.stringify({
        error: {
          code: 502,
          message: "Provider overloaded",
        },
      }),
    });

    const details = extractErrorDetails(err);
    expect(getProviderStatusCode(details)).toBe(502);
    expect(getProviderErrorCategory(details)).toBe("provider_5xx");
  });

  it("uses numeric string provider status codes when direct HTTP status is missing", () => {
    const err = apiCallError({
      statusCode: undefined,
      responseBody: JSON.stringify({
        error: {
          code: "502",
          message: "Provider overloaded",
        },
      }),
    });

    const details = extractErrorDetails(err);
    expect(getProviderStatusCode(details)).toBe(502);
    expect(getProviderErrorCategory(details)).toBe("provider_5xx");
  });

  it("classifies provider safety blocks separately from generic 403s", () => {
    const err = apiCallError({
      statusCode: 403,
      message: "PROHIBITED_CONTENT",
    });

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe(
      "content_blocked",
    );
    expect(isProviderContentBlockedError(err)).toBe(true);
    expect(getUserFriendlyProviderError(err)).toBe(
      "The model provider blocked this request because the conversation content was flagged by its safety system. Edit your last message or remove sensitive or raw tool output, then try again.",
    );
  });

  it("keeps non-safety 403s as provider 4xx errors", () => {
    const err = apiCallError({
      statusCode: 403,
      message: "Access denied for this model",
    });

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe(
      "provider_4xx",
    );
    expect(isProviderContentBlockedError(err)).toBe(false);
  });

  it("classifies explicit content policy block messages", () => {
    const err = apiCallError({
      statusCode: 403,
      message: "Request was rejected for a safety policy violation.",
    });

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe(
      "content_blocked",
    );
    expect(isProviderContentBlockedError(err)).toBe(true);
  });

  it("classifies output blocks from content filtering policy", () => {
    const err = apiCallError({
      statusCode: 403,
      message: "Output blocked by content filtering policy",
    });

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe(
      "content_blocked",
    );
    expect(isProviderContentBlockedError(err)).toBe(true);
  });

  it("does not classify moderation service failures as content blocks", () => {
    const err = apiCallError({
      statusCode: 503,
      message: "moderation service unavailable",
    });

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe(
      "provider_5xx",
    );
    expect(isProviderContentBlockedError(err)).toBe(false);
  });

  it("classifies provider-specific messages when the top-level message is generic", () => {
    const err = apiCallError({
      statusCode: undefined,
      message: "Provider request failed",
      responseBody: JSON.stringify({
        error: {
          message: "Upstream idle timeout exceeded",
        },
      }),
    });

    expect(getProviderErrorCategory(extractErrorDetails(err))).toBe("timeout");
  });

  it("classifies provider context overflow errors", () => {
    const err = apiCallError({
      statusCode: 400,
      data: {
        error: {
          message:
            "context_length_exceeded: maximum context length is 128000 tokens",
        },
      },
    });

    expect(classifyProviderOverflowError(err)).toBe("context");
    expect(getUserFriendlyProviderError(err)).toContain("context limit");
  });

  it("classifies provider media overflow errors", () => {
    const err = apiCallError({
      statusCode: 413,
      responseBody: JSON.stringify({
        error: {
          message: "image file too large; reduce the attachment size",
        },
      }),
    });

    expect(classifyProviderOverflowError(err)).toBe("media");
    expect(getUserFriendlyProviderError(err)).toContain("attached media");
  });

  it("classifies OpenRouter downloaded image size failures as media overflow", () => {
    const err = apiCallError({
      statusCode: 413,
      responseBody: JSON.stringify({
        error: {
          message: "Downloaded image content cannot exceed 30MB",
        },
      }),
    });

    expect(classifyProviderOverflowError(err)).toBe("media");
    expect(getUserFriendlyProviderError(err)).toContain("attached media");
  });

  it("does not classify generic payload overflow as media-only", () => {
    const err = apiCallError({
      statusCode: 413,
      message: "payload too large",
    });

    expect(classifyProviderOverflowError(err)).toBe("context");
    expect(getUserFriendlyProviderError(err)).toContain("context limit");
  });
});

describe("provider error details shown in chat", () => {
  const detailFor = (message: string) =>
    getUserFriendlyProviderError(
      apiCallError({ statusCode: 502, data: { error: { message } } }),
    ).split("Details: HTTP 502 — ")[1];

  it("drops an emoji that straddles the length cap instead of leaving half of it", () => {
    const detail = detailFor(`${"a".repeat(299)}😀 rest of provider error`);

    expect(detail).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(detail).toBe(`${"a".repeat(299)}…`);
  });

  it("still cuts plain text exactly at the length cap", () => {
    expect(detailFor("b".repeat(300))).toBe("b".repeat(300));
    expect(detailFor("b".repeat(301))).toBe(`${"b".repeat(300)}…`);
  });
});

describe("SSE upstream abort recovery", () => {
  it.each([502, 503, 504, "504"])(
    "recovers code=%s even with aborted wording",
    (code) => {
      const error = { code, message: "The operation was aborted" };
      expect(getProviderStatusCode(extractErrorDetails(error))).toBe(
        Number(code),
      );
      expect(isRetriableProviderStreamDisconnectError(error)).toBe(true);
    },
  );
  it("keeps bare cancellation and HTTP 400 terminal", () => {
    expect(
      isRetriableProviderStreamDisconnectError(
        new DOMException("The operation was aborted", "AbortError"),
      ),
    ).toBe(false);
    expect(
      isRetriableProviderStreamDisconnectError({
        code: 400,
        message: "The operation was aborted",
      }),
    ).toBe(false);
  });
  it("normalizes allowlisted error parameter paths without logging arbitrary values", () => {
    const error = (param: string) => ({
      responseBody: JSON.stringify({
        error: { code: "invalid_request", message: "Invalid request", param },
      }),
    });
    expect(
      extractErrorDetails(error("messages[123].tool_calls")),
    ).toHaveProperty("providerErrorParam", "messages[].tool_calls");
    expect(extractErrorDetails(error("private prompt"))).not.toHaveProperty(
      "providerErrorParam",
    );
    expect(
      extractErrorDetails(error("messages[1].private_payload")),
    ).not.toHaveProperty("providerErrorParam");
  });
});

describe("trusted browser read failures are not provider disconnects", () => {
  const disconnect = (cause: unknown = new Error("read ECONNRESET")) =>
    Object.assign(new TypeError("fetch failed"), { cause });
  const brand = <T extends object>(error: T): T => {
    try {
      rethrowBrowserHandoffReadError(error);
    } catch {
      // Branded by identity, exactly as the browser safety read does.
    }
    return error;
  };
  const auxiliaryTimeout = () =>
    Object.assign(new Error("Image analysis timed out after 20000ms"), {
      name: "AuxiliaryVisionTimeoutError",
      origin: "auxiliary_vision",
    });

  it("declines direct, wrapped and retry-history local reads without reclassifying them", () => {
    const local = Object.freeze(brand(disconnect()));
    for (const failure of [
      local,
      new Error("terminated", { cause: local }),
      retryError([local]),
    ]) {
      expect(isRetriableProviderStreamDisconnectError(failure)).toBe(false);
    }
    expect(isRetriableProviderStreamDisconnectError(disconnect())).toBe(true);
    expect(getProviderErrorCategory(extractErrorDetails(local))).toBe(
      "stream_terminated",
    );
    expect(Object.isFrozen(local)).toBe(true);
  });

  it("declines a local read whose diagnostic origin is masked by a nested auxiliary wrapper", () => {
    const masked = brand(disconnect(auxiliaryTimeout()));
    // The computed origin is diagnostic only and names the wrong owner here.
    expect(extractErrorDetails(masked).errorOrigin).toBe("auxiliary_vision");
    expect(isRetriableProviderStreamDisconnectError(masked)).toBe(false);
    expect(
      isRetriableProviderStreamDisconnectError(disconnect(auxiliaryTimeout())),
    ).toBe(true);
  });

  it("keeps spoofed origin strings on genuine provider failures retriable", () => {
    for (const spoofed of [
      {
        code: 503,
        message: "terminated",
        origin: "browser_handoff_read",
        errorOrigin: "browser_handoff_read",
      },
      Object.assign(disconnect(), { origin: "browser_handoff_read" }),
    ]) {
      expect(isRetriableProviderStreamDisconnectError(spoofed)).toBe(true);
    }
  });
});

describe("isCancellationError", () => {
  it("preserves unrelated failures after cancellation", () => {
    const controller = new AbortController();
    const reason = new Error("Stopped");
    const abort = Object.assign(new Error("Aborted"), { name: "AbortError" });
    expect(isCancellationError(abort, controller.signal)).toBe(false);
    controller.abort(reason);
    expect(isCancellationError(reason, controller.signal)).toBe(true);
    expect(isCancellationError(abort, controller.signal)).toBe(true);
    expect(
      isCancellationError(new Error("Database failed"), controller.signal),
    ).toBe(false);
    expect(
      isCancellationError(new TypeError("terminated"), controller.signal),
    ).toBe(false);
  });
});

describe("provider request rejections", () => {
  // The Nov 29 Max failure: Bedrock refused the request's tool definitions.
  const bedrockSchemaRejection = () =>
    new APICallError({
      message:
        "[Amazon Bedrock] tools[8].parameters: 'maxLength' must not exceed 10000.",
      url: "https://us.openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
    });

  it("recognizes a refused request, which is not a disconnect", () => {
    const error = bedrockSchemaRejection();
    expect(isProviderRequestRejectionError(error)).toBe(true);
    expect(isRetriableProviderStreamDisconnectError(error)).toBe(false);
    expect(
      isProviderRequestRejectionError(
        apiCallError({ statusCode: 404, message: "No endpoints found" }),
      ),
    ).toBe(true);
  });

  it("leaves size, media, content, rate-limit, auth, server and local failures to their own handling", () => {
    for (const error of [
      apiCallError({ statusCode: 400, message: "context_length_exceeded" }),
      apiCallError({
        statusCode: 400,
        message: "Downloaded image content cannot exceed 10MB",
      }),
      apiCallError({ statusCode: 413, message: "Payload too large" }),
      apiCallError({ statusCode: 429, message: "Rate limited" }),
      apiCallError({ statusCode: 401, message: "Unauthorized" }),
      apiCallError({ statusCode: 403, message: "Forbidden" }),
      apiCallError({ statusCode: 500 }),
      createProviderContentBlockedFinishReasonError(),
      apiCallError({
        statusCode: 400,
        message: "Request too large for the local guard",
        responseHeaders: {
          "x-hackerai-openrouter-request-size-guard": "rejected",
        },
      }),
      Object.assign(new Error("Image analysis failed"), {
        statusCode: 400,
        origin: "auxiliary_vision",
      }),
    ])
      expect(isProviderRequestRejectionError(error)).toBe(false);
  });
});

/**
 * @jest-environment node
 */
jest.mock("../utils/sandbox-file-uploader", () => ({
  getSandboxUploadedFileUrl: jest.fn(),
  uploadSandboxFileToConvex: jest.fn(),
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn() },
}));

jest.mock("@/lib/logger", () => ({
  logger: { error: jest.fn() },
}));

import { stepCountIs, streamText, type ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createFile } from "../file";
import {
  getSandboxUploadedFileUrl,
  uploadSandboxFileToConvex,
} from "../utils/sandbox-file-uploader";
import { phLogger } from "@/lib/posthog/server";
import type { ToolContext } from "@/types";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";
const PREVIEW_URL = "https://s3.example/shot.png?signature=fresh";
const VIEW_INPUT = {
  action: "view",
  path: "/tmp/shot.png",
  brief: "Inspect the screenshot",
};
const TEXT_BLOCK = {
  type: "text",
  text: "Viewing image file: shot.png (image/png, 68 bytes).",
};
const PREVIEW_IMAGE = { type: "image-url", url: PREVIEW_URL };
const INLINE_IMAGE = {
  type: "image-data",
  data: PNG_BASE64,
  mediaType: "image/png",
};

const mockUpload = jest.mocked(uploadSandboxFileToConvex);
const mockPreviewUrl = jest.mocked(getSandboxUploadedFileUrl);

const capturedOutcomes = () =>
  jest
    .mocked(phLogger.event)
    .mock.calls.filter(([event]) => event === "file_view_image_used")
    .map(([, properties]) => properties?.outcome);

function createViewTool() {
  const readImage = jest.fn(async () =>
    new Blob([Buffer.from(PNG_BASE64, "base64")]).stream(),
  );
  const sandbox = {
    commands: {
      run: jest.fn(async () => ({
        stdout: JSON.stringify({
          path: "/tmp/shot.png",
          resolvedPath: "/tmp/shot.png",
          mediaType: "image/png",
          sizeBytes: 68,
          kind: "image",
        }),
        stderr: "",
        exitCode: 0,
      })),
    },
    files: { read: readImage },
  };
  const tool = createFile({
    sandboxManager: {
      getSandbox: async () => ({ sandbox }),
      getSandboxInfo: () => null,
      getEffectivePreference: () => "e2b",
      recordHealthFailure: () => false,
      resetHealthFailures: () => {},
      isSandboxUnavailable: () => false,
    },
    ptySessionManager: { waitForLateSaves: async () => {} },
    userID: "user-1",
    chatId: "chat-1",
    mode: "agent",
    modelName: "model-grok-4.6",
    subscription: "pro",
    isE2BSandbox: () => true,
  } as unknown as ToolContext);
  return { tool, readImage };
}

/** Converts one saved view result, as the AI SDK does for each model step. */
const convertView = (tool: ReturnType<typeof createFile>) =>
  tool.toModelOutput!({
    toolCallId: "view-1",
    input: VIEW_INPUT as never,
    output: {
      action: "view",
      content: TEXT_BLOCK.text,
      path: "/tmp/shot.png",
      filename: "shot.png",
      mediaType: "image/png",
      sizeBytes: 68,
      kind: "image",
      previewFiles: [
        { fileId: "file-1", name: "shot.png", mediaType: "image/png" },
      ],
    } as never,
  });

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

/** Calls the file tool once per ID, one step each, then finishes. */
function createViewingModel(toolCallIds: string[]) {
  const pending = [...toolCallIds];
  return new MockLanguageModelV3({
    // Keep preview URLs as URLs instead of downloading them.
    supportedUrls: { "image/*": [/^https:/] },
    doStream: async () => {
      const toolCallId = pending.shift();
      return {
        stream: new ReadableStream({
          start(controller) {
            if (toolCallId)
              controller.enqueue({
                type: "tool-call",
                toolCallId,
                toolName: "file",
                input: JSON.stringify(VIEW_INPUT),
              });
            controller.enqueue({
              type: "finish",
              finishReason: toolCallId
                ? { unified: "tool-calls", raw: "tool-calls" }
                : { unified: "stop", raw: "stop" },
              usage,
            });
            controller.close();
          },
        }),
      };
    },
  });
}

const toolResults = (messages: Array<{ role: string; content: unknown }>) =>
  messages
    .filter(({ role }) => role === "tool")
    .flatMap(
      ({ content }) =>
        content as Array<{ toolCallId: string; output: { value: unknown } }>,
    )
    .map(({ toolCallId, output }) => [toolCallId, output.value]);

beforeEach(() => {
  mockUpload.mockReset();
  mockPreviewUrl.mockReset();
});

describe("file view success event", () => {
  test.each([
    { site: "preview URL", uploads: true, image: PREVIEW_IMAGE },
    { site: "inline fallback", uploads: false, image: INLINE_IMAGE },
  ])(
    "is captured once per call when the AI SDK converts each $site result twice",
    async ({ uploads, image }) => {
      if (uploads)
        mockUpload.mockResolvedValue({
          url: PREVIEW_URL,
          fileId: "file-1" as never,
          name: "shot.png",
          mediaType: "image/png",
          sizeBytes: 68,
          tokens: 0,
        });
      else mockUpload.mockRejectedValue(new Error("upload unavailable"));
      const { tool } = createViewTool();
      const convert = jest.spyOn(tool, "toModelOutput");
      const model = createViewingModel(["view-1", "view-2"]);

      const result = streamText({
        model,
        tools: { file: tool },
        prompt: "Look at the screenshot twice",
        stopWhen: stepCountIs(3),
      });
      await result.consumeStream();

      // Without this double conversion the count below would prove nothing.
      expect(convert.mock.calls.map(([args]) => args.toolCallId)).toEqual([
        "view-1",
        "view-1",
        "view-2",
        "view-2",
      ]);
      const bothImages = [
        ["view-1", [TEXT_BLOCK, image]],
        ["view-2", [TEXT_BLOCK, image]],
      ];
      // One conversion is recorded on the step, the other goes to the model.
      const recorded = (await result.steps).flatMap(({ response }) =>
        toolResults(response.messages as ModelMessage[]),
      );
      expect(recorded).toEqual(expect.arrayContaining(bothImages));
      expect(toolResults(model.doStreamCalls[2].prompt)).toEqual(bothImages);
      expect(capturedOutcomes()).toEqual(["success", "success"]);
    },
  );

  test.each([
    { site: "preview URL", refresh: true, image: PREVIEW_IMAGE },
    { site: "inline fallback", refresh: false, image: INLINE_IMAGE },
  ])(
    "still sends the $site image when its capture throws, then retries the capture",
    async ({ refresh, image }) => {
      if (refresh) mockPreviewUrl.mockResolvedValue(PREVIEW_URL);
      else mockPreviewUrl.mockRejectedValue(new Error("refresh unavailable"));
      const { tool } = createViewTool();
      const event = jest.mocked(phLogger.event);
      event.mockImplementationOnce(() => {
        throw new Error("PostHog unavailable");
      });

      const captures: number[] = [];
      for (let conversion = 0; conversion < 3; conversion++) {
        await expect(convertView(tool)).resolves.toMatchObject({
          value: [TEXT_BLOCK, image],
        });
        captures.push(event.mock.calls.length);
      }

      // The thrown capture is attempted again once, then never repeated.
      expect(captures).toEqual([1, 2, 2]);
    },
  );

  test("keeps every failure and shares one success across both image sources", async () => {
    const { tool, readImage } = createViewTool();
    const convert = () => convertView(tool);
    mockPreviewUrl.mockRejectedValue(new Error("URL refresh unavailable"));
    readImage
      .mockRejectedValueOnce(new Error("read failed"))
      .mockRejectedValueOnce(new Error("read failed"));

    await expect(convert()).resolves.toMatchObject({ type: "text" });
    await expect(convert()).resolves.toMatchObject({ type: "text" });
    await expect(convert()).resolves.toMatchObject({
      value: [TEXT_BLOCK, INLINE_IMAGE],
    });
    mockPreviewUrl.mockResolvedValue(PREVIEW_URL);
    await expect(convert()).resolves.toMatchObject({
      value: [TEXT_BLOCK, PREVIEW_IMAGE],
    });

    expect(capturedOutcomes()).toEqual([
      "inspection_failed",
      "inspection_failed",
      "success",
    ]);
  });
});

import { randomUUID } from "node:crypto";
import {
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";

type StreamOptions = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0];
type StreamResult = Awaited<ReturnType<StreamOptions["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer T> ? T : never;

const DEFAULT_WAIT_REASON =
  "Waiting for active background checks before finishing.";

async function resolveShouldWait(
  shouldWait: (signal?: AbortSignal) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const lookup = Promise.resolve().then(() => shouldWait(signal));
  if (!signal) return lookup;
  // Keep an eventual rejection handled if abort wins the race.
  void lookup.catch(() => undefined);
  return new Promise<boolean>((resolve, reject) => {
    const onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
    lookup.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(signal.aborted ? false : value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) resolve(false);
        else reject(error);
      },
    );
  });
}

/**
 * Turn a normal text-only completion into a `wait_for_agents` tool call when
 * background checks (such as automatic finding checks) are still active or
 * have unconsumed results. Ordinary tool steps pass through untouched so the
 * Agent keeps working while those checks run.
 */
export function waitForPendingSubagentsOnFinish(
  model: LanguageModel,
  options: {
    shouldWait: (signal?: AbortSignal) => Promise<boolean>;
    reason?: string;
  },
): LanguageModel {
  if (typeof model === "string" || model.specificationVersion !== "v3")
    return model;
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v3",
      wrapStream: async ({ doStream, params }) => {
        const result = await doStream();
        if (
          !params.tools?.some(
            (tool) =>
              tool.type === "function" && tool.name === "wait_for_agents",
          ) ||
          params.toolChoice?.type === "none" ||
          (params.toolChoice?.type === "tool" &&
            params.toolChoice.toolName !== "wait_for_agents")
        )
          return result;
        let hasToolOrError = false;
        return {
          ...result,
          stream: result.stream.pipeThrough(
            new TransformStream<StreamPart, StreamPart>({
              async transform(part, controller) {
                if (part.type.startsWith("tool-") || part.type === "error")
                  hasToolOrError = true;
                if (
                  part.type === "finish" &&
                  part.finishReason.unified === "stop" &&
                  !hasToolOrError &&
                  !params.abortSignal?.aborted &&
                  (await resolveShouldWait(
                    options.shouldWait,
                    params.abortSignal,
                  )) &&
                  !params.abortSignal?.aborted
                ) {
                  controller.enqueue({
                    type: "tool-call",
                    toolCallId: `subagent_wait_${randomUUID()}`,
                    toolName: "wait_for_agents",
                    input: JSON.stringify({
                      reason: options.reason ?? DEFAULT_WAIT_REASON,
                    }),
                  });
                  controller.enqueue({
                    ...part,
                    finishReason: {
                      unified: "tool-calls",
                      raw: part.finishReason.raw,
                    },
                  });
                  return;
                }
                controller.enqueue(part);
              },
            }),
          ),
        };
      },
    },
  });
}

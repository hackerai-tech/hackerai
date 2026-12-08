import type { ToolSet, UIMessageStreamWriter } from "ai";
import type { RedactionStream, SavedLoginRedactor } from "./redactor";

type TerminalPart = {
  type: "data-terminal";
  id?: string;
  data: { terminal: string; toolCallId: string };
};

const isTerminalPart = (part: unknown): part is TerminalPart => {
  const candidate = part as Partial<TerminalPart> | null;
  return (
    candidate?.type === "data-terminal" &&
    typeof candidate.data?.terminal === "string" &&
    typeof candidate.data?.toolCallId === "string"
  );
};

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" &&
  value !== null &&
  Symbol.asyncIterator in (value as object);

/**
 * Applies the run's saved login redaction to what tools send out: every part
 * a tool writes to the UI stream (terminal text through a per-call carry, so
 * a value split across chunks is still masked) and every tool result the
 * model and the saved message receive.
 */
export function guardSavedLoginOutput(
  writer: UIMessageStreamWriter,
  redactor: SavedLoginRedactor,
) {
  const streams = new Map<string, RedactionStream>();

  const guardedWriter = Object.assign(Object.create(writer), {
    write(part: Parameters<UIMessageStreamWriter["write"]>[0]) {
      if (!redactor.active && !streams.size) return writer.write(part);
      if (isTerminalPart(part)) {
        const { toolCallId } = part.data;
        let stream = streams.get(toolCallId);
        if (!stream) {
          stream = redactor.stream();
          streams.set(toolCallId, stream);
        }
        const terminal = stream.push(part.data.terminal);
        if (!terminal) return;
        return writer.write({
          ...part,
          data: { ...redactor.redactValue(part.data), terminal },
        } as typeof part);
      }
      return writer.write(redactor.redactValue(part));
    },
  }) as UIMessageStreamWriter;

  /** Emits what a call's terminal carry still holds once the call returns. */
  const flush = (toolCallId: string | undefined) => {
    const stream = toolCallId ? streams.get(toolCallId) : undefined;
    if (!stream || !toolCallId) return;
    streams.delete(toolCallId);
    const terminal = stream.flush();
    if (terminal)
      writer.write({
        type: "data-terminal",
        id: `${toolCallId}-redaction-flush`,
        data: { terminal, toolCallId },
      } as Parameters<UIMessageStreamWriter["write"]>[0]);
  };

  /**
   * A thrown error reaches the model and the saved message like a result. An
   * Error keeps its identity and class (callers test instanceof); only its
   * text is masked.
   */
  const redactError = (error: unknown) => {
    if (!(error instanceof Error)) return redactor.redactValue(error);
    error.message = redactor.redact(error.message);
    if (error.stack) error.stack = redactor.redact(error.stack);
    return error;
  };

  /** A streamed call ends when its iteration does, not when execute returns. */
  async function* redactIterable(
    source: AsyncIterable<unknown>,
    toolCallId: string | undefined,
  ) {
    try {
      for await (const value of source) yield redactor.redactValue(value);
    } catch (error) {
      throw redactError(error);
    } finally {
      flush(toolCallId);
    }
  }

  const guardTools = (tools: ToolSet): ToolSet =>
    Object.fromEntries(
      Object.entries(tools).map(([name, definition]) => {
        const execute = definition.execute;
        if (!execute) return [name, definition];
        return [
          name,
          {
            ...definition,
            execute: async (...args: Parameters<typeof execute>) => {
              const toolCallId = args[1]?.toolCallId;
              let result: unknown;
              try {
                result = await execute(...args);
              } catch (error) {
                flush(toolCallId);
                throw redactError(error);
              }
              if (isAsyncIterable(result))
                return redactIterable(result, toolCallId);
              flush(toolCallId);
              return redactor.redactValue(result);
            },
          },
        ];
      }),
    ) as ToolSet;

  return { writer: guardedWriter, guardTools };
}

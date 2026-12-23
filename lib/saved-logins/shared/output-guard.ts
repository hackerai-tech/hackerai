import type { ToolSet, UIMessageStreamWriter } from "ai";
import { copyBrowserHandoffReadBrand } from "@/lib/ai/browser-handoff/read-error";
import { isScreenshotPng } from "@/lib/utils/image-validation";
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
        const {
          terminal: _rawTerminal,
          toolCallId: _rawToolCallId,
          ...extra
        } = part.data;
        return writer.write({
          ...part,
          data: {
            ...(Object.keys(extra).length ? redactor.redactValue(extra) : {}),
            terminal,
            toolCallId,
          },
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
   * A masked copy of what a tool threw. An Error becomes an object with the
   * same prototype (instanceof and the class still hold) whose own fields,
   * message, stack, cause, errors, stdout and the like, are masked, through
   * nested and cyclic causes. The original is never written, so a frozen or
   * read-only error cannot make masking throw.
   */
  const redactThrown = (
    value: unknown,
    seen: WeakMap<object, unknown>,
  ): unknown => {
    if (typeof value === "string") return redactor.redact(value);
    if (typeof value !== "object" || value === null) return value;
    if (seen.has(value)) return seen.get(value);
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      seen.set(value, copy);
      for (const item of value) copy.push(redactThrown(item, seen));
      return copy;
    }
    const prototype = Object.getPrototypeOf(value);
    if (value instanceof Error) {
      const copy = Object.create(prototype) as Error;
      copyBrowserHandoffReadBrand(value, copy);
      seen.set(value, copy);
      const keys = new Set<string | symbol>(Reflect.ownKeys(value));
      // A class may define these on its prototype; the copy holds its own.
      for (const key of ["message", "stack"]) if (key in value) keys.add(key);
      for (const key of keys) {
        let field: unknown;
        try {
          field = Reflect.get(value, key);
        } catch {
          continue;
        }
        Object.defineProperty(copy, key, {
          value: redactThrown(field, seen),
          enumerable:
            Object.getOwnPropertyDescriptor(value, key)?.enumerable ?? false,
          writable: true,
          configurable: true,
        });
      }
      return copy;
    }
    if (prototype === Object.prototype || prototype === null) {
      const copy = Object.create(prototype) as Record<string, unknown>;
      seen.set(value, copy);
      // defineProperty, so a "__proto__" key stays a plain field.
      for (const [key, item] of Object.entries(value))
        Object.defineProperty(copy, redactor.redact(key), {
          value: redactThrown(item, seen),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      return copy;
    }
    return value;
  };

  /** A thrown error reaches the model and the saved message like a result. */
  const redactError = (error: unknown) =>
    redactor.active ? redactThrown(error, new WeakMap()) : error;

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
              if (
                redactor.active &&
                name === "protected_browser" &&
                args[0]?.action === "screenshot" &&
                result &&
                typeof result === "object" &&
                "ok" in result &&
                result.ok === true &&
                "imageBase64" in result &&
                isScreenshotPng(result.imageBase64)
              ) {
                const { imageBase64, ...text } = result;
                return { ...redactor.redactValue(text), imageBase64 };
              }
              return redactor.redactValue(result);
            },
          },
        ];
      }),
    ) as ToolSet;

  return { writer: guardedWriter, guardTools };
}

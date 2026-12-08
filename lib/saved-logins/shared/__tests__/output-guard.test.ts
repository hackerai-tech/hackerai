import { describe, expect, it, jest } from "@jest/globals";
import type { ToolSet, UIMessageStreamWriter } from "ai";
import { guardSavedLoginOutput } from "../output-guard";
import { SAVED_LOGIN_REDACTION, SavedLoginRedactor } from "../redactor";

const SIX = "q7Zp2x";
const FOUR = "k9W1";
const TOKEN = "synthetic-session-token-5c1d";

function setup(values: string[] = [TOKEN, SIX, FOUR]) {
  const parts: unknown[] = [];
  const writer = {
    write: (part: unknown) => {
      parts.push(part);
    },
    merge: jest.fn(),
    onError: undefined,
  } as unknown as UIMessageStreamWriter;
  const redactor = new SavedLoginRedactor();
  redactor.add(values);
  return { parts, redactor, ...guardSavedLoginOutput(writer, redactor) };
}

const terminal = (text: string, toolCallId = "call_1") => ({
  type: "data-terminal",
  id: `t-${Math.random()}`,
  data: { terminal: text, toolCallId },
});
const terminalText = (parts: unknown[], toolCallId = "call_1") =>
  parts
    .filter(
      (p) =>
        (p as { data?: { toolCallId?: string } }).data?.toolCallId ===
        toolCallId,
    )
    .map((p) => (p as { data: { terminal: string } }).data.terminal)
    .join("");

const toolCall = (toolCallId: string) =>
  [{}, { toolCallId, messages: [] }] as unknown as [never, never];

describe("saved login output guard", () => {
  it("masks values split across terminal chunks once the call returns", async () => {
    const { parts, writer, guardTools } = setup();
    const text = `eval: ${TOKEN} and ${SIX} and ${FOUR}\n`;
    const tools = guardTools({
      run_terminal_cmd: {
        execute: async () => {
          for (let i = 0; i < text.length; i += 3)
            writer.write(terminal(text.slice(i, i + 3)) as never);
          return { result: { output: text } };
        },
      },
    } as unknown as ToolSet);
    const result = await tools.run_terminal_cmd.execute!(...toolCall("call_1"));
    const masked = `eval: ${SAVED_LOGIN_REDACTION} and ${SAVED_LOGIN_REDACTION} and ${SAVED_LOGIN_REDACTION}\n`;
    expect(terminalText(parts)).toBe(masked);
    expect(result).toEqual({ result: { output: masked } });
  });

  it("keeps separate carries per tool call", async () => {
    const { parts, writer } = setup();
    writer.write(terminal(TOKEN.slice(0, 10), "a") as never);
    writer.write(terminal(TOKEN.slice(0, 10), "b") as never);
    writer.write(terminal(TOKEN.slice(10), "a") as never);
    writer.write(terminal(" done", "a") as never);
    expect(terminalText(parts, "a")).not.toContain(TOKEN.slice(10));
  });

  it("masks other tool parts and streamed results", async () => {
    const { parts, writer, guardTools } = setup();
    writer.write({
      type: "data-file",
      data: { preview: `token=${TOKEN}` },
    } as never);
    expect(JSON.stringify(parts)).not.toContain(TOKEN);
    const tools = guardTools({
      stream: {
        execute: async function* () {
          yield { status: "running", output: TOKEN };
          yield { status: "done", output: `x ${TOKEN}` };
        },
      },
    } as unknown as ToolSet);
    const out: unknown[] = [];
    const iterable = (await tools.stream.execute!(
      ...toolCall("call_2"),
    )) as AsyncIterable<unknown>;
    for await (const value of iterable) out.push(value);
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it("masks a thrown tool error like a result and keeps its class", async () => {
    class ToolFailure extends Error {}
    const { guardTools } = setup();
    const tools = guardTools({
      t: {
        execute: async () => {
          throw new ToolFailure(`request failed with cookie ${TOKEN}`);
        },
      },
      s: {
        execute: async () => {
          throw `plain ${TOKEN}`;
        },
      },
    } as unknown as ToolSet);
    const thrown = (await tools.t.execute!(...toolCall("c")).catch(
      (error: unknown) => error,
    )) as Error;
    expect(thrown).toBeInstanceOf(ToolFailure);
    expect(thrown.message).toBe(
      `request failed with cookie ${SAVED_LOGIN_REDACTION}`,
    );
    expect(thrown.stack).not.toContain(TOKEN);
    await expect(tools.s.execute!(...toolCall("d"))).rejects.toBe(
      `plain ${SAVED_LOGIN_REDACTION}`,
    );
  });

  it("flushes a streamed call's terminal carry when iteration ends, not when it starts", async () => {
    const { parts, writer, guardTools } = setup();
    const text = `out ${TOKEN} done`;
    const tools = guardTools({
      stream: {
        execute: async function* () {
          for (let i = 0; i < text.length; i += 4) {
            writer.write(terminal(text.slice(i, i + 4), "call_3") as never);
            yield { status: "running" };
          }
          yield { status: "done" };
        },
      },
    } as unknown as ToolSet);
    const iterable = (await tools.stream.execute!(
      ...toolCall("call_3"),
    )) as AsyncIterable<unknown>;
    for await (const _ of iterable) {
      // Consume like the SDK does.
    }
    expect(terminalText(parts, "call_3")).toBe(
      `out ${SAVED_LOGIN_REDACTION} done`,
    );
  });

  it("masks an error thrown while a streamed result is iterated, and still flushes", async () => {
    const { parts, writer, guardTools } = setup();
    const tools = guardTools({
      stream: {
        execute: async function* () {
          writer.write(
            terminal(`partial ${TOKEN.slice(0, 12)}`, "call_4") as never,
          );
          yield { status: "running" };
          writer.write(terminal(TOKEN.slice(12), "call_4") as never);
          throw new Error(`lost ${TOKEN}`);
        },
      },
    } as unknown as ToolSet);
    const iterable = (await tools.stream.execute!(
      ...toolCall("call_4"),
    )) as AsyncIterable<unknown>;
    let thrown: Error | undefined;
    try {
      for await (const _ of iterable) {
        // Consume like the SDK does.
      }
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown?.message).toBe(`lost ${SAVED_LOGIN_REDACTION}`);
    expect(terminalText(parts, "call_4")).toBe(
      `partial ${SAVED_LOGIN_REDACTION}`,
    );
  });

  it("passes everything through untouched before any login is known", async () => {
    const { parts, writer, guardTools } = setup([]);
    const part = terminal(`plain ${TOKEN}`);
    writer.write(part as never);
    expect(parts).toEqual([part]);
    const result = { output: TOKEN };
    const tools = guardTools({
      t: { execute: async () => result },
    } as unknown as ToolSet);
    expect(await tools.t.execute!(...toolCall("c"))).toBe(result);
  });
});

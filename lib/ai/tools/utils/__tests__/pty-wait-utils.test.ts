import {
  capOutput,
  peekExited,
  stripAnsi,
  terminalModelResult,
  terminalOutputFields,
  waitForOutput,
} from "../pty-wait-utils";
import type { PtySession } from "../pty-session-manager";

type FakeSession = PtySession & {
  emit: (text: string) => void;
  resolveExit: (exitCode: number | null) => void;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function makeSession(initialOutput = ""): FakeSession {
  const listeners = new Set<(bytes: Uint8Array) => void>();
  let resolveExit!: (value: { exitCode: number | null }) => void;
  const exited = new Promise<{ exitCode: number | null }>((resolve) => {
    resolveExit = resolve;
  });
  const buffer = initialOutput ? [encoder.encode(initialOutput)] : [];

  const session = {
    sessionId: "session-1",
    chatId: "chat-1",
    pid: 123,
    cols: 120,
    rows: 30,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    handle: {
      pid: 123,
      sendInput: jest.fn(),
      resize: jest.fn(),
      kill: jest.fn(),
      exited,
      onData: (cb: (bytes: Uint8Array) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
    buffer,
    readCursor: 0,
    bufferTruncated: false,
    emit: (text: string) => {
      const bytes = encoder.encode(text);
      session.buffer.push(bytes);
      for (const listener of Array.from(listeners)) listener(bytes);
    },
    resolveExit: (exitCode: number | null) => resolveExit({ exitCode }),
  } as FakeSession;

  return session;
}

function consume(session: PtySession): Uint8Array {
  const joined = concat(session.buffer);
  const start = Math.min(session.readCursor, joined.byteLength);
  const out = joined.slice(start);
  session.readCursor = joined.byteLength;
  return out;
}

/** What the agent reads of a saved result. */
const agentText = (text: string) =>
  terminalModelResult(terminalOutputFields(text)).output;

describe("pty-wait-utils", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("streams and returns output buffered before subscription", async () => {
    jest.useFakeTimers();
    const session = makeSession("already buffered\n");
    const chunks: string[] = [];

    const pending = waitForOutput(
      session,
      50,
      undefined,
      (chunk) => chunks.push(decoder.decode(chunk)),
      consume,
    );

    await jest.advanceTimersByTimeAsync(50);
    await expect(pending).resolves.toEqual(
      encoder.encode("already buffered\n"),
    );
    expect(chunks).toEqual(["already buffered\n"]);
  });

  it("resolves on quiet time after the first chunk", async () => {
    jest.useFakeTimers();
    const session = makeSession();
    const chunks: string[] = [];
    let resolved = false;

    const pending = waitForOutput(
      session,
      1_000,
      undefined,
      (chunk) => chunks.push(decoder.decode(chunk)),
      consume,
      { quietMs: 20 },
    ).then((result) => {
      resolved = true;
      return result;
    });

    session.emit("first chunk");
    await jest.advanceTimersByTimeAsync(19);
    expect(resolved).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual(encoder.encode("first chunk"));
    expect(chunks).toEqual(["first chunk"]);
  });

  it.each([
    "before waiting",
    "while emitting buffered output",
    "after subscribing",
  ])(
    "settles immediately and preserves output when aborted %s",
    async (timing) => {
      jest.useFakeTimers();
      const session = makeSession("buffered output\n");
      const controller = new AbortController();
      const onChunk = jest.fn(() => {
        if (timing === "while emitting buffered output") controller.abort();
      });
      if (timing === "before waiting") controller.abort();
      let settled = false;
      const pending = waitForOutput(
        session,
        1_000,
        controller.signal,
        onChunk,
        consume,
        { quietMs: 20 },
      ).then((output) => {
        settled = true;
        return output;
      });
      if (timing === "after subscribing") controller.abort();

      try {
        await jest.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
        await expect(pending).resolves.toEqual(
          encoder.encode("buffered output\n"),
        );
        expect(jest.getTimerCount()).toBe(0);
        onChunk.mockClear();
        session.emit("later output\n");
        expect(onChunk).not.toHaveBeenCalled();
        expect(consume(session)).toEqual(encoder.encode("later output\n"));
      } finally {
        await jest.runAllTimersAsync();
      }
    },
  );

  it("strips ANSI sequences and caps long output", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m \x1b]0;title\x07plain")).toBe(
      "red plain",
    );

    const capped = capOutput("a".repeat(200) + "b".repeat(200), 256);
    expect(capped).toBe(
      `${"a".repeat(179)}\n...[truncated 208 bytes]...\n${"b".repeat(13)}`,
    );
  });

  // OpenRouter rejects request JSON containing a lone surrogate, so a cut
  // through an emoji must drop the whole character, and the marker must count it.
  it.each([
    ["head", "a".repeat(5733) + "🔥".repeat(3000)],
    ["tail", "a".repeat(5734) + "🔥".repeat(3000) + "b"],
  ])("never splits an emoji at the %s cut", (_cut, text) => {
    const capped = capOutput(text);
    expect(capped.isWellFormed()).toBe(true);

    const [, dropped] = capped.match(/\[truncated (\d+) bytes\]/)!;
    const marker = `\n...[truncated ${dropped} bytes]...\n`;
    expect(Number(dropped)).toBe(text.length - (capped.length - marker.length));
  });

  // Expected values are the text a terminal displays for the same bytes.
  it.each([
    ["a BEL-terminated title", "ok\x1b]0;title\x07red", "okred"],
    ["an ESC-backslash-terminated title", "ok\x1b]0;title\x1b\\red", "okred"],
    [
      "a title cancelled by repeated ESC before a color",
      "ok\x1b]0;title\x1b\x1b[31mred\x1b[0m",
      "okred",
    ],
    ["a title cancelled by CAN", "ok\x1b]0;title\x18red", "okred"],
    ["a title cancelled by SUB", "ok\x1b]0;title\x1ared", "okred"],
    ["a complete multiline title", "ok\x1b]0;title\ncontinued\x07red", "okred"],
    ["a character-set designation", "a\x1b(Bb", "ab"],
    ["a title cut off at the end of the excerpt", "ok\n\x1b]0;tit", "ok\n"],
    ["a color cut off at the end of the excerpt", "ok\x1b[3", "ok"],
    ["a lone trailing ESC", "ok\x1b", "ok"],
  ])("strips %s without leaking control text", (_label, input, expected) => {
    expect(stripAnsi(input)).toBe(expected);
    expect(agentText(input)).toBe(expected);
  });

  it.each([
    ["an inline image", "ok\x1bPq#0;2;0;0;0~~@@\n-vv\x1b\\red", "okred"],
    [
      "a chunked image",
      "ok\x1b_Gm=1;QUJD\x1b\\\x1b_Gm=0;REVG\x1b\\red",
      "okred",
    ],
    ["a privacy message", "ok\x1b^note\x1b\\red", "okred"],
    ["a start-of-string message", "ok\x1bXnote\x1b\\red", "okred"],
    ["a device string holding BEL", "ok\x1bPa\x07b\x1b\\red", "okred"],
    ["a device string cancelled by CAN", "ok\x1bPq~~\x18red", "okred"],
    [
      "a wrapped clipboard sequence",
      "ok\x1bPtmux;\x1b\x1b]52;c;QUJD\x07\x1b\\red",
      "okred",
    ],
    ["an image cut off at the end of the excerpt", "ok\n\x1b_Gm=1;QUJ", "ok\n"],
    // Output after the string must survive.
    [
      "a string ended by U+009C",
      "\x1bPq~~\u009cline1\nline2\x1b\\",
      "line1\nline2",
    ],
    [
      "an unterminated string",
      "\x1bPq~~\noutput \x1b[31mred",
      "q~~\noutput red",
    ],
  ])("drops %s from output the agent reads", (_label, input, expected) => {
    expect(agentText(input)).toBe(expected);
  });

  it("saves the full output with positions the model's copy leaves out", () => {
    const saved = terminalOutputFields("ok\x1bPq~~\x1b\\done");
    expect(saved).toEqual({ output: "okq~~done", agentCuts: [9, 2, 5] });
    expect(terminalModelResult({ ...saved, exitCode: 0 })).toEqual({
      output: "okdone",
      exitCode: 0,
    });
    // Positions for other text must not cut this one.
    expect(
      terminalModelResult({ ...saved, output: "rewritten" + "!" }),
    ).toEqual({ output: "rewritten!" });
    expect(terminalOutputFields("\x1b[31mred\x1b[0m")).toEqual({
      output: "red",
    });
  });

  it("cuts an image on both sides of the truncation marker", () => {
    const text = `before\x1bPq${"~".repeat(20_000)}\x1b\\after`;
    const saved = terminalOutputFields(text);
    expect(saved.output).toBe(capOutput(stripAnsi(text)));
    expect(agentText(text)).toMatch(
      /^before\n\.\.\.\[truncated \d+ bytes\]\.\.\.\nafter$/,
    );
  });

  // History, storage and evidence limits count saved results, so a second copy
  // of the text could push a user's instruction out of the reviewer's history.
  it("adds only a few bytes to a saved result with many device strings", () => {
    const text = "\x1bP+q544e\x1b\\line\n".repeat(600);
    const { output, ...positions } = terminalOutputFields(text);
    expect(output).toBe(capOutput(stripAnsi(text)));
    expect(JSON.stringify(positions).length).toBeLessThan(300);
    expect(agentText(text)).toMatch(/^line\nline\n/);
    // Chunks of one image sit next to each other and need one pair.
    const chunk = "\x1b_Gm=1;QUJD\x1b\\";
    expect(terminalOutputFields(chunk.repeat(50)).agentCuts).toHaveLength(3);
  });

  it("does not cut when a saved login is in the text or a cut would form one", () => {
    const redact = (text: string) => text.replaceAll("hunter2", "[hidden]");
    expect(terminalOutputFields("\x1bPq~\x1b\\hunter2", redact)).toEqual({
      output: "q~[hidden]",
    });
    expect(terminalOutputFields("hunt\x1bPq~\x1b\\er2", redact)).toEqual({
      output: "huntq~er2",
    });
  });

  it("keeps printed text that only resembles terminal controls", () => {
    // A decoded U+009C is a printable code point in UTF-8 output, not ST.
    expect(stripAnsi("\x1b[1mé\u009c→\x1b[0m\nnext\r\n")).toBe(
      "é\u009c→\nnext\r\n",
    );
    // An unterminated title must not hide later lines of command output.
    expect(stripAnsi("\x1b]0;title\ncommand output")).toBe(
      "0;title\ncommand output",
    );
  });

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])(
    "keeps a colored line after an unterminated title ending at %s",
    (_label, eol) => {
      expect(
        stripAnsi(`\x1b]0;title${eol}command output \x1b[31mred\x1b[0m`),
      ).toBe(`0;title${eol}command output red`);
    },
  );

  it("peeks resolved exits without waiting on live processes", async () => {
    const live = makeSession();
    await expect(peekExited(live)).resolves.toBeNull();

    const exited = makeSession();
    exited.resolveExit(7);
    await expect(peekExited(exited)).resolves.toEqual({ exitCode: 7 });
  });
});

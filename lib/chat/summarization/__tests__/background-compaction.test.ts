/** @jest-environment node */
import type { ModelMessage, UIMessage } from "ai";
import { BackgroundCompaction } from "../background-compaction";
import type { InRunModelCompactionResult } from "../index";

jest.mock("@/lib/db/actions", () => ({}));

const user = (content: string): ModelMessage => ({ role: "user", content });
const assistant = (content: string): ModelMessage => ({
  role: "assistant",
  content,
});

const summary = (text: string): InRunModelCompactionResult => ({
  summaryMessage: {
    id: `summary-${text}`,
    role: "user",
    parts: [{ type: "text", text }],
  } as UIMessage,
  summaryText: text,
  summarizationUsage: undefined,
  userMessageContextTokens: 0,
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const ROUTE = "model-a";

const setup = () => {
  const parent = new AbortController();
  const bg = new BackgroundCompaction(parent.signal);
  const raw = [user("u1"), assistant("a1"), user("u2")];
  return { parent, bg, raw };
};

describe("BackgroundCompaction", () => {
  it("returns the summary with the snapshot cursor after post-cut appends", async () => {
    const { bg, raw } = setup();
    const result = summary("s1");
    expect(bg.start(raw, ROUTE, async () => result)).toBe(true);
    expect(bg.active).toBe(true);

    // The SDK appends later steps to the same array after the cut.
    raw.push(assistant("a2"), user("u3"));
    await expect(bg.take(raw, ROUTE)).resolves.toEqual({ result, cursor: 3 });
    expect(bg.active).toBe(false);
  });

  it("waits for in-flight work and rejects concurrent starts and takes", async () => {
    const { bg, raw } = setup();
    const pending = deferred<InRunModelCompactionResult | null>();
    const generate = jest.fn(() => pending.promise);
    const second = jest.fn(async () => summary("other"));

    expect(bg.start(raw, ROUTE, generate)).toBe(true);
    expect(bg.start(raw, ROUTE, second)).toBe(false);

    const first = bg.take(raw, ROUTE);
    await expect(bg.take(raw, ROUTE)).resolves.toBeNull();
    // Still occupied while the first take waits.
    expect(bg.start(raw, ROUTE, second)).toBe(false);

    const result = summary("s1");
    pending.resolve(result);
    await expect(first).resolves.toEqual({ result, cursor: 3 });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(bg.start(raw, ROUTE, second)).toBe(true);
  });

  it("rejects a replaced or truncated prefix and aborts the work", async () => {
    const { bg, raw } = setup();
    let signal: AbortSignal | undefined;
    bg.start(raw, ROUTE, async (s) => {
      signal = s;
      return summary("s1");
    });
    // Mutating the caller's array must not change the snapshot.
    raw[1] = assistant("rewritten");
    await expect(bg.take(raw, ROUTE)).resolves.toBeNull();
    expect(signal?.aborted).toBe(true);
    expect(bg.active).toBe(false);

    const { bg: bg2, raw: raw2 } = setup();
    bg2.start(raw2, ROUTE, async () => summary("s2"));
    await expect(bg2.take(raw2.slice(0, 2), ROUTE)).resolves.toBeNull();
  });

  it("rejects a prefix edited in place", async () => {
    const { bg, raw } = setup();
    bg.start(raw, ROUTE, async () => summary("outdated"));
    raw[0].content = "updated";
    await expect(bg.take(raw, ROUTE)).resolves.toBeNull();
  });

  it("accepts structurally equal messages with new identities", async () => {
    const { bg, raw } = setup();
    const result = summary("s1");
    bg.start(raw, ROUTE, async () => result);
    const rebuilt = raw.map((message) => ({ ...message }) as ModelMessage);
    await expect(bg.take(rebuilt, ROUTE)).resolves.toEqual({
      result,
      cursor: 3,
    });
  });

  it("rejects a result started for another route", async () => {
    const { bg, raw } = setup();
    let signal: AbortSignal | undefined;
    bg.start(raw, ROUTE, async (s) => {
      signal = s;
      return summary("s1");
    });
    await expect(bg.take(raw, "model-b")).resolves.toBeNull();
    expect(signal?.aborted).toBe(true);
    expect(bg.active).toBe(false);
  });

  it("returns null on parent abort even if generate ignores the signal", async () => {
    const { parent, bg, raw } = setup();
    const pending = deferred<InRunModelCompactionResult | null>();
    let signal: AbortSignal | undefined;
    bg.start(raw, ROUTE, (s) => {
      signal = s;
      return pending.promise;
    });

    const taken = bg.take(raw, ROUTE);
    parent.abort(new Error("stopped"));
    await expect(taken).resolves.toBeNull();
    expect(signal?.aborted).toBe(true);

    pending.resolve(summary("late"));
    await bg.close();
    expect(bg.start(raw, ROUTE, async () => summary("x"))).toBe(false);
  });

  it("refuses to start once the parent is aborted", () => {
    const { parent, bg, raw } = setup();
    parent.abort();
    const generate = jest.fn(async () => summary("s1"));
    expect(bg.start(raw, ROUTE, generate)).toBe(false);
    expect(generate).not.toHaveBeenCalled();
  });

  it.each([
    [
      "rejects",
      () => Promise.reject(new Error("provider down")) as Promise<null>,
    ],
    [
      "throws synchronously",
      (): Promise<null> => {
        throw new Error("bad config");
      },
    ],
    ["returns null", async () => null],
  ])(
    "stays occupied after generate %s until take, without retrying",
    async (_label, generate) => {
      const { bg, raw } = setup();
      const retry = jest.fn(async () => summary("retry"));
      expect(bg.start(raw, ROUTE, generate)).toBe(true);
      await Promise.resolve();
      expect(bg.active).toBe(true);
      expect(bg.start(raw, ROUTE, retry)).toBe(false);
      expect(retry).not.toHaveBeenCalled();

      await expect(bg.take(raw, ROUTE)).resolves.toBeNull();
      expect(bg.active).toBe(false);
    },
  );

  it("close aborts, drains work and a concurrent take, and is idempotent", async () => {
    const { bg, raw } = setup();
    const pending = deferred<InRunModelCompactionResult | null>();
    let signal: AbortSignal | undefined;
    bg.start(raw, ROUTE, (s) => {
      signal = s;
      return pending.promise;
    });
    const taken = bg.take(raw, ROUTE);

    let closed = false;
    const closing = bg.close().then(() => {
      closed = true;
    });
    expect(bg.close()).toBe(bg.close());
    expect(signal?.aborted).toBe(true);
    await expect(taken).resolves.toBeNull();

    // Work that ignores abort is still drained before close resolves.
    await Promise.resolve();
    expect(closed).toBe(false);
    pending.reject(new Error("late failure"));
    await closing;
    expect(closed).toBe(true);
    expect(bg.active).toBe(false);
    expect(bg.start(raw, ROUTE, async () => summary("x"))).toBe(false);
    await expect(bg.take(raw, ROUTE)).resolves.toBeNull();
  });

  it("detaches its parent abort listener after take and close", async () => {
    const parent = new AbortController();
    const add = jest.spyOn(parent.signal, "addEventListener");
    const remove = jest.spyOn(parent.signal, "removeEventListener");
    const bg = new BackgroundCompaction(parent.signal);
    const raw = [user("u1")];

    for (let i = 0; i < 3; i++) {
      bg.start(raw, ROUTE, async () => summary(`s${i}`));
      await bg.take(raw, ROUTE);
    }
    bg.start(raw, ROUTE, async () => summary("last"));
    await bg.close();

    expect(add).toHaveBeenCalledTimes(4);
    expect(remove).toHaveBeenCalledTimes(4);
    expect(remove.mock.calls.map((c) => c[1])).toEqual(
      add.mock.calls.map((c) => c[1]),
    );
  });
});

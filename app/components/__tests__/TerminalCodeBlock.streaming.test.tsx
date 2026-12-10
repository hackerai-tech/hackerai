import "@testing-library/jest-dom";
import { act, render, screen } from "@testing-library/react";
import {
  HOUSTON_ANSI_PALETTE,
  renderAnsiToHtml,
} from "@/lib/utils/ansi-to-html";
import { TerminalCodeBlock } from "../TerminalCodeBlock";

jest.mock("next/dynamic", () => ({
  __esModule: true,
  default: () => () => null,
}));

jest.mock("@/lib/utils/ansi-to-html", () => {
  const actual = jest.requireActual("@/lib/utils/ansi-to-html");
  return {
    ...actual,
    renderAnsiToHtml: jest.fn((input: string) =>
      actual.renderAnsiToHtml(input),
    ),
  };
});

const terminal = (
  output: string,
  overrides: Partial<React.ComponentProps<typeof TerminalCodeBlock>> = {},
) => (
  <TerminalCodeBlock
    command="synthetic-stream"
    output={output}
    isExecuting
    status="streaming"
    variant="sidebar"
    {...overrides}
  />
);

const advance = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

describe("TerminalCodeBlock streaming progress and pure-JS ANSI rendering", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("shows fresh output during a continuous stream and retains the final chunk", async () => {
    const { container, rerender } = render(terminal("chunk 0"));
    for (let chunk = 1; chunk <= 2; chunk++) {
      await advance(50);
      rerender(terminal(`chunk ${chunk}`));
    }
    await advance(50);
    expect(container.querySelector("code")).toHaveTextContent("chunk 2");

    for (let chunk = 3; chunk <= 8; chunk++) {
      rerender(terminal(`chunk ${chunk}`));
      await advance(50);
    }
    await advance(150);
    expect(container.querySelector("code")).toHaveTextContent("chunk 8");
    expect(screen.queryByText("Processing output...")).not.toBeInTheDocument();
  });

  it("does not render queued output after the terminal unmounts", async () => {
    const { unmount } = render(terminal("unmounted output"));
    await advance(50);
    unmount();
    await advance(200);
    expect(renderAnsiToHtml).not.toHaveBeenCalled();
  });

  it("renders ANSI colors with Houston palette and escapes XSS without WebAssembly", () => {
    const originalWasm = globalThis.WebAssembly;
    Object.defineProperty(globalThis, "WebAssembly", {
      configurable: true,
      value: undefined,
      writable: true,
    });

    try {
      const { container } = render(
        terminal("\x1b[32mPASS\x1b[0m <script>alert(1)</script>", {
          isExecuting: false,
          status: "ready",
        }),
      );

      const code = container.querySelector("code");
      expect(code).not.toBeNull();
      expect(code?.innerHTML).toContain(`color:${HOUSTON_ANSI_PALETTE[2]}`);
      expect(code?.innerHTML).not.toContain("<script>");
      expect(code).toHaveTextContent("PASS <script>alert(1)</script>");
    } finally {
      Object.defineProperty(globalThis, "WebAssembly", {
        configurable: true,
        value: originalWasm,
        writable: true,
      });
    }
  });

  it("updates cleanly when output is replaced between streaming batches", async () => {
    const { container, rerender } = render(terminal("initial line"));
    await advance(150);
    expect(container.querySelector("code")).toHaveTextContent("initial line");

    rerender(terminal("replacement line"));
    await advance(150);
    expect(container.querySelector("code")).toHaveTextContent(
      "replacement line",
    );
    expect(container.querySelector("code")).not.toHaveTextContent(
      "initial line",
    );
  });

  it("retains rendered output when switching from immediate mode back to streaming with unchanged text", async () => {
    // 1. Stream output A so streamedHtml holds A.
    const { container, rerender } = render(terminal("output A"));
    await advance(150);
    expect(container.querySelector("code")).toHaveTextContent("output A");

    // 2. Switch to immediate (completed) mode with output B.
    rerender(
      terminal("output B", {
        isExecuting: false,
        status: "ready",
      }),
    );
    expect(container.querySelector("code")).toHaveTextContent("output B");

    // 3. Switch back to streaming mode with identical output B.
    rerender(
      terminal("output B", {
        isExecuting: true,
        status: "streaming",
      }),
    );
    expect(container.querySelector("code")).toHaveTextContent("output B");
    expect(container.querySelector("code")).not.toHaveTextContent("output A");
    expect(screen.queryByText("Processing output...")).not.toBeInTheDocument();

    await advance(150);
    expect(container.querySelector("code")).toHaveTextContent("output B");
  });

  it("recovers output B when switching immediate -> streaming even after cache eviction", async () => {
    const { container, rerender } = render(
      terminal("evictable output B", {
        isExecuting: false,
        status: "ready",
      }),
    );
    expect(container.querySelector("code")).toHaveTextContent(
      "evictable output B",
    );

    // Evict "evictable output B" from the 100-entry FIFO cache via separate renders.
    for (let i = 0; i < 105; i++) {
      const filler = render(
        terminal(`cache-filler-${i}`, {
          isExecuting: false,
          status: "ready",
        }),
      );
      filler.unmount();
    }

    // Switching the mounted block to streaming mode with the same text must not
    // stall on shimmer because lastRenderedCodeRef did not claim streamedHtml had it.
    rerender(
      terminal("evictable output B", {
        isExecuting: true,
        status: "streaming",
      }),
    );
    await advance(150);
    expect(container.querySelector("code")).toHaveTextContent(
      "evictable output B",
    );
    expect(screen.queryByText("Processing output...")).not.toBeInTheDocument();
  });

  it("does not populate ansiCache while streaming and enforces bounded LRU eviction", async () => {
    const streamUnique = "unique-streaming-only-output-v1";
    const { rerender, unmount } = render(terminal(streamUnique));
    await advance(150);
    expect(renderAnsiToHtml).toHaveBeenCalledTimes(1);

    // Settling the exact same text must re-render because streaming chunks are
    // not inserted into ansiCache; a subsequent settled render hits the cache.
    jest.mocked(renderAnsiToHtml).mockClear();
    rerender(
      terminal(streamUnique, {
        isExecuting: false,
        status: "ready",
      }),
    );
    expect(renderAnsiToHtml).toHaveBeenCalledTimes(1);
    unmount();

    jest.mocked(renderAnsiToHtml).mockClear();
    const cachedHit = render(
      terminal(streamUnique, {
        isExecuting: false,
        status: "ready",
      }),
    );
    expect(renderAnsiToHtml).not.toHaveBeenCalled();
    cachedHit.unmount();

    // Inserting 40 distinct settled entries evicts the oldest entry (MAX_CACHE_ENTRIES = 40).
    for (let i = 0; i < 40; i += 1) {
      const filler = render(
        terminal(`lru-entry-${i}`, {
          isExecuting: false,
          status: "ready",
        }),
      );
      filler.unmount();
    }

    jest.mocked(renderAnsiToHtml).mockClear();
    const evicted = render(
      terminal(streamUnique, {
        isExecuting: false,
        status: "ready",
      }),
    );
    expect(renderAnsiToHtml).toHaveBeenCalledTimes(1);
    evicted.unmount();

    // Large settled outputs exceeding the ~2 MiB char cap evict prior entries.
    const largeChunk = "A".repeat(700 * 1024);
    for (let i = 0; i < 3; i += 1) {
      const large = render(
        terminal(`${i}:${largeChunk}`, {
          isExecuting: false,
          status: "ready",
        }),
      );
      large.unmount();
    }

    jest.mocked(renderAnsiToHtml).mockClear();
    const evictedBySize = render(
      terminal(streamUnique, {
        isExecuting: false,
        status: "ready",
      }),
    );
    expect(renderAnsiToHtml).toHaveBeenCalledTimes(1);
    evictedBySize.unmount();
  });
});

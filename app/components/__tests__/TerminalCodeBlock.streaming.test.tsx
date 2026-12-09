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
});

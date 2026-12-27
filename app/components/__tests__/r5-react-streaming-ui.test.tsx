import "@testing-library/jest-dom";
import React, { useRef } from "react";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { FileUrlCacheProvider } from "@/app/contexts/FileUrlCacheContext";
import { FilePartRenderer } from "@/app/components/FilePartRenderer";
import { TodoBlockProvider } from "@/app/contexts/TodoBlockContext";
import { TodoBlock } from "@/components/ui/todo-block";
import {
  DataStreamProvider,
  useDataStream,
} from "@/app/components/DataStreamProvider";
import { useAutoContinue } from "@/app/hooks/useAutoContinue";
import { FileToolsHandler } from "@/app/components/tools/FileToolsHandler";
import { HttpRequestToolHandler } from "@/app/components/tools/HttpRequestToolHandler";
import type { Todo } from "@/types";
import type { UIMessage } from "@ai-sdk/react";

jest.mock("@/lib/utils/file-download", () => ({
  startBlobDownload: jest.fn(),
}));
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));
jest.mock("next/image", () => ({
  __esModule: true,
  default: ({ alt, src, ...props }: any) =>
    React.createElement("img", { alt, src, ...props }),
}));
jest.mock("@/app/hooks/useToolSidebar", () => ({
  useToolSidebar: () => ({
    handleOpenInSidebar: jest.fn(),
    handleKeyDown: jest.fn(),
  }),
}));

describe("Round 5 React streaming and files UI optimizations", () => {
  it("preserves FilePartRenderer DOM node identity across parent re-renders", () => {
    const part = {
      name: "report.pdf",
      mediaType: "application/pdf",
      url: "https://files.example/report.pdf",
    };

    const { rerender } = render(
      <FileUrlCacheProvider getCachedUrl={() => null} setCachedUrl={jest.fn()}>
        <FilePartRenderer
          part={part}
          partIndex={0}
          messageId="msg-1"
          totalFileParts={1}
        />
      </FileUrlCacheProvider>,
    );

    const buttonBefore = screen.getByRole("button", {
      name: /Download report\.pdf/i,
    });

    rerender(
      <FileUrlCacheProvider getCachedUrl={() => null} setCachedUrl={jest.fn()}>
        <FilePartRenderer
          part={{ ...part }}
          partIndex={0}
          messageId="msg-1"
          totalFileParts={2}
        />
      </FileUrlCacheProvider>,
    );

    const buttonAfter = screen.getByRole("button", {
      name: /Download report\.pdf/i,
    });
    expect(buttonAfter).toBe(buttonBefore);
  });

  it("isolates TodoBlock toggle updates so sibling trees and other messages do not re-render", () => {
    const siblingRenders = jest.fn();
    const otherMessageProfiler = jest.fn();

    const SiblingProbe = React.memo(function SiblingProbe() {
      siblingRenders();
      return <div data-testid="sibling-probe" />;
    });

    const todosA: Todo[] = [
      {
        id: "1",
        content: "Task A",
        status: "in_progress",
        sourceMessageId: "msg-a",
      },
    ];
    const todosB: Todo[] = [
      {
        id: "2",
        content: "Task B",
        status: "pending",
        sourceMessageId: "msg-b",
      },
    ];

    render(
      <TodoBlockProvider>
        <SiblingProbe />
        <TodoBlock todos={todosA} blockId="block-a" messageId="msg-a" />
        <React.Profiler id="todo-b" onRender={otherMessageProfiler}>
          <TodoBlock todos={todosB} blockId="block-b" messageId="msg-b" />
        </React.Profiler>
      </TodoBlockProvider>,
    );

    const siblingBaseline = siblingRenders.mock.calls.length;
    const otherBaseline = otherMessageProfiler.mock.calls.length;
    expect(siblingBaseline).toBe(1);
    expect(otherBaseline).toBeGreaterThanOrEqual(1);

    const [toggleA] = screen.getAllByRole("button", {
      name: /(Collapse|Expand) todos/i,
    });
    const initialLabel = toggleA.getAttribute("aria-label");
    expect(initialLabel).toMatch(/^(Collapse|Expand) todos$/);

    fireEvent.click(toggleA);
    expect(toggleA.getAttribute("aria-label")).not.toBe(initialLabel);

    fireEvent.click(toggleA);
    expect(toggleA.getAttribute("aria-label")).toBe(initialLabel);

    expect(siblingRenders).toHaveBeenCalledTimes(siblingBaseline);
    expect(otherMessageProfiler).toHaveBeenCalledTimes(otherBaseline);
  });

  it("scans only newly appended dataStream parts in useAutoContinue and resets on clear", () => {
    jest.useFakeTimers();
    try {
      const sendMessage = jest.fn();
      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <DataStreamProvider>{children}</DataStreamProvider>
      );

      const { result } = renderHook(
        () => {
          const hook = useAutoContinue({
            chatId: "chat-1",
            status: "ready",
            chatMode: "agent",
            sendMessage,
            hasManuallyStoppedRef: useRef(false),
            todos: [],
            sandboxPreference: "e2b",
            agentPermissionMode: "full_access",
            selectedModel: "auto",
          });
          const { setDataStream } = useDataStream();
          return { ...hook, setDataStream };
        },
        { wrapper },
      );

      let oldPartReads = 0;
      const oldParts = Array.from({ length: 50 }, (_, index) => {
        const entry: Record<string, unknown> = { data: { index } };
        Object.defineProperty(entry, "type", {
          enumerable: true,
          get() {
            oldPartReads++;
            return "data-terminal";
          },
        });
        return entry;
      });

      act(() => {
        result.current.setDataStream(oldParts as any);
      });
      const readsAfterInitial = oldPartReads;
      expect(readsAfterInitial).toBe(50);

      // Appending a new auto-continue event must not re-read prior parts.
      act(() => {
        result.current.setDataStream([
          ...oldParts,
          { type: "data-auto-continue", data: {} },
        ] as any);
      });
      expect(oldPartReads).toBe(readsAfterInitial);

      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(sendMessage).toHaveBeenCalledTimes(1);

      // Reset lifecycle and replace with a fresh stream (including same-length replacement).
      act(() => {
        result.current.resetAutoContinueCount();
        result.current.setDataStream([
          { type: "data-terminal", data: {} },
        ] as any);
      });
      act(() => {
        result.current.setDataStream([
          { type: "data-auto-continue", data: {} },
        ] as any);
      });
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(sendMessage).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("skips re-scanning message.parts in FileToolsHandler and HttpRequestToolHandler when completed", () => {
    const readPart = {
      type: "tool-read_file",
      toolCallId: "read-1",
      state: "output-available",
      input: { target_file: "/tmp/example.ts" },
      output: { result: "1|const a = 1;" },
    };
    const httpPart = {
      type: "tool-http_request",
      toolCallId: "http-1",
      state: "output-available",
      input: { url: "https://example.com", method: "GET" },
      output: { success: true, output: "HTTP/1.1 200 OK" },
    };

    let scannedElementCount = 0;
    let partsPropertyReads = 0;
    const makeMessage = (id: string): UIMessage => {
      const sentinelPart: Record<string, unknown> = {
        data: { toolCallId: "other" },
      };
      Object.defineProperty(sentinelPart, "type", {
        enumerable: true,
        get() {
          scannedElementCount++;
          return "data-terminal";
        },
      });
      const parts = [sentinelPart, readPart, httpPart];
      const msg: any = { id, role: "assistant" };
      Object.defineProperty(msg, "parts", {
        enumerable: true,
        get() {
          partsPropertyReads++;
          return parts;
        },
      });
      return msg;
    };

    const { rerender } = render(
      <>
        <FileToolsHandler
          message={makeMessage("m-1")}
          part={readPart}
          status="streaming"
        />
        <HttpRequestToolHandler
          message={makeMessage("m-1")}
          part={httpPart}
          status="streaming"
        />
      </>,
    );

    // Neither completed handler scans message.parts elements.
    expect(scannedElementCount).toBe(0);
    const readsAfterMount = partsPropertyReads;

    // Streaming updates that pass a new message object with unchanged parts
    // must bypass both memoized handlers completely.
    rerender(
      <>
        <FileToolsHandler
          message={makeMessage("m-2")}
          part={readPart}
          status="streaming"
        />
        <HttpRequestToolHandler
          message={makeMessage("m-2")}
          part={httpPart}
          status="streaming"
        />
      </>,
    );

    expect(scannedElementCount).toBe(0);
    expect(partsPropertyReads).toBe(readsAfterMount);
  });
});

import { detectTextDirection } from "@/lib/chat/markdown-direction";
import { splitTextBySearchTerm } from "@/lib/utils/message-search";
import { processMessageFiles } from "@/lib/utils/file-transform-utils";
import { prepareLocalDesktopAttachmentsForTrigger } from "@/lib/utils/sandbox-file-utils";
import type { UIMessage } from "ai";

describe("Round 4 turn hot-path optimizations", () => {
  it("detectTextDirection skips split() on pure-LTR and symbol-only inputs while matching RTL/mixed", () => {
    const splitSpy = jest.spyOn(String.prototype, "split");
    try {
      expect(detectTextDirection("Found reflected XSS in /api/search.")).toBe(
        "ltr",
      );
      expect(detectTextDirection("12345 --- ... ()")).toBeNull();
      expect(splitSpy).not.toHaveBeenCalled();

      expect(detectTextDirection("مرحبا بالعالم. اختبار جديد.")).toBe("rtl");
      expect(detectTextDirection("Hello world. مرحبا بالعالم. More LTR.")).toBe(
        "ltr",
      );
      expect(splitSpy).toHaveBeenCalled();
    } finally {
      splitSpy.mockRestore();
    }
  });

  it("splitTextBySearchTerm preserves case-insensitive ASCII and Unicode matching", () => {
    expect(splitTextBySearchTerm("Alpha beta ALPHA", "alpha")).toEqual([
      { text: "Alpha", isMatch: true },
      { text: " beta ", isMatch: false },
      { text: "ALPHA", isMatch: true },
    ]);
    expect(splitTextBySearchTerm("Café résumé CAFÉ", "café")).toEqual([
      { text: "Café", isMatch: true },
      { text: " résumé ", isMatch: false },
      { text: "CAFÉ", isMatch: true },
    ]);
    expect(splitTextBySearchTerm("No hit here", "missing")).toEqual([
      { text: "No hit here", isMatch: false },
    ]);
  });

  it("processMessageFiles avoids JSON.stringify when messages contain no file parts", async () => {
    const messages = Array.from({ length: 20 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      parts: [{ type: "text", text: `message body ${i} ${"x".repeat(500)}` }],
    })) as UIMessage[];

    const stringifySpy = jest.spyOn(JSON, "stringify");
    try {
      const result = await processMessageFiles(messages, "agent", "user-1");
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(result.messages).toBe(messages);
      expect(result.hasMediaFiles).toBe(false);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("prepareLocalDesktopAttachmentsForTrigger skips structuredClone and production JSON.stringify while preserving immutability", () => {
    const origEnv = process.env.NODE_ENV;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    const assistantMsg = {
      id: "a-1",
      role: "assistant",
      parts: [{ type: "text", text: "big assistant output".repeat(200) }],
    } as UIMessage;
    const userMsg = {
      id: "u-1",
      role: "user",
      parts: [
        { type: "text", text: "analyze this" },
        {
          type: "file",
          storage: "local-desktop",
          name: "dump.txt",
          localPath: "/Users/test/dump.txt",
          mediaType: "text/plain",
        },
      ],
    } as unknown as UIMessage;

    const stringifySpy = jest.spyOn(JSON, "stringify");
    const cloneSpy =
      typeof globalThis.structuredClone === "function"
        ? jest.spyOn(globalThis, "structuredClone")
        : undefined;
    try {
      const result = prepareLocalDesktopAttachmentsForTrigger([
        assistantMsg,
        userMsg,
      ]);
      expect(stringifySpy).not.toHaveBeenCalled();
      if (cloneSpy) expect(cloneSpy).not.toHaveBeenCalled();
      // Assistant message without local-desktop attachments stays referentially shared.
      expect(result.messages[0]).toBe(assistantMsg);
      // Original user message is not mutated and localPath is scrubbed in preparedMessages.
      expect((userMsg.parts[1] as { localPath?: string }).localPath).toBe(
        "/Users/test/dump.txt",
      );
      expect(
        (result.messages[1].parts[1] as { localPath?: string }).localPath,
      ).toBeUndefined();
      expect(result.sandboxFiles).toHaveLength(1);
      expect(result.attachmentTags).toHaveLength(1);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = origEnv;
      stringifySpy.mockRestore();
      cloneSpy?.mockRestore();
    }
  });

  it("formatUrlContentPageWithStats reuses prepared tokens across continuation pages with lossless reconstruction", () => {
    const content = Array.from(
      { length: 2400 },
      (_, i) => `Line ${i}: café 漏洞 😀 payload token-${i}\n`,
    ).join("");
    const url = "https://example.test/advisory";

    let encodeCalls = 0;
    jest.isolateModules(() => {
      const actualTokenUtils =
        jest.requireActual<typeof import("@/lib/token-utils")>(
          "@/lib/token-utils",
        );
      jest.doMock("@/lib/token-utils", () => ({
        ...actualTokenUtils,
        safeEncode: (input: string) => {
          encodeCalls++;
          return actualTokenUtils.safeEncode(input);
        },
      }));
      const { formatUrlContentPageWithStats, parseUrlContentCursor } =
        require("@/lib/ai/tools/utils/url-content") as typeof import("@/lib/ai/tools/utils/url-content");

      const page1 = formatUrlContentPageWithStats(content, url, undefined, {
        includePrefixHash: true,
      });
      expect(page1.prepared).toBeDefined();
      expect(encodeCalls).toBe(1);

      let cursorMatch = page1.formatted.match(/cursor="([^"]+)"/);
      expect(cursorMatch).not.toBeNull();
      let reconstructed = page1.formatted
        .replace(/^\[Page content tokens [^\]]+\]\n\n/, "")
        .replace(/\n\n\[More page content available\.[\s\S]*$/, "");
      let pageCount = 1;

      while (cursorMatch) {
        const cursor = cursorMatch[1];
        expect(parseUrlContentCursor(cursor)).toBeDefined();
        const nextPage = formatUrlContentPageWithStats(content, url, cursor, {
          includePrefixHash: true,
          prepared: page1.prepared,
        });
        pageCount++;
        const nextMatch = nextPage.formatted.match(/cursor="([^"]+)"/);
        const body = nextPage.formatted
          .replace(/^\[Page content tokens [^\]]+\]\n\n/, "")
          .replace(
            /\n\n(\[More page content available\.[\s\S]*|\[End of page content\.\])$/,
            "",
          );
        reconstructed += body;
        cursorMatch = nextMatch;
      }

      expect(pageCount).toBeGreaterThanOrEqual(3);
      // Reusing `prepared` avoids re-tokenizing the document on every subsequent page.
      expect(encodeCalls).toBe(1);
      expect(reconstructed).toBe(content);
    });
  });

  it("checkAndSummarizeIfNeeded skips full-history BPE on authoritative turns and avoids double-encoding Ask turns", async () => {
    let countMessagesCalls = 0;
    let checkAndSummarizeIfNeeded!: typeof import("@/lib/chat/summarization/index").checkAndSummarizeIfNeeded;

    jest.isolateModules(() => {
      const actualTokenUtils =
        jest.requireActual<typeof import("@/lib/token-utils")>(
          "@/lib/token-utils",
        );
      jest.doMock("@/lib/token-utils", () => ({
        ...actualTokenUtils,
        countMessagesTokens: (
          ...args: Parameters<typeof actualTokenUtils.countMessagesTokens>
        ) => {
          countMessagesCalls++;
          return actualTokenUtils.countMessagesTokens(...args);
        },
      }));
      ({ checkAndSummarizeIfNeeded } =
        require("@/lib/chat/summarization/index") as typeof import("@/lib/chat/summarization/index"));
    });

    const messages = Array.from({ length: 6 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      parts: [{ type: "text", text: `turn ${i} payload` }],
    })) as UIMessage[];

    // 1. Authoritative Agent turn below threshold: 0 full-history tokenizations.
    countMessagesCalls = 0;
    const authResult = await checkAndSummarizeIfNeeded({
      uiMessages: messages,
      chatId: "chat-1",
      subscription: "pro",
      writer: { write: jest.fn() } as any,
      mode: "agent",
      preparedInputTokens: 50_000,
      preparedInputTokensAuthoritative: true,
      providerInputTokens: 40_000,
      maxTokensOverride: 200_000,
    });
    expect(authResult.needsSummarization).toBe(false);
    expect(countMessagesCalls).toBe(0);

    // 2. Non-authoritative Ask turn below threshold: 1 tokenization (down from 2).
    countMessagesCalls = 0;
    const askResult = await checkAndSummarizeIfNeeded({
      uiMessages: messages,
      chatId: "chat-1",
      subscription: "pro",
      writer: { write: jest.fn() } as any,
      mode: "ask",
      preparedInputTokens: 0,
      preparedInputTokensAuthoritative: false,
      providerInputTokens: 0,
      maxTokensOverride: 200_000,
    });
    expect(askResult.needsSummarization).toBe(false);
    expect(countMessagesCalls).toBe(1);
  });
});

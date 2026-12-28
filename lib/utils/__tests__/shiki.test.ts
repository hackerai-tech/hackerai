import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  isInlineCode,
  isLanguageSupported,
  isWebAssemblyAvailable,
  resolveShikiLanguage,
  shouldUseShikiHighlighter,
  SHIKI_SUPPORTED_LANGUAGES,
} from "../shiki";

const REPO_ROOT = resolve(__dirname, "../../..");

describe("shiki utilities", () => {
  const originalWebAssembly = globalThis.WebAssembly;

  afterEach(() => {
    Object.defineProperty(globalThis, "WebAssembly", {
      configurable: true,
      value: originalWebAssembly,
      writable: true,
    });
  });

  it("resolves curated canonical languages and aliases case-insensitively", () => {
    expect(SHIKI_SUPPORTED_LANGUAGES.length).toBeGreaterThanOrEqual(45);
    expect(resolveShikiLanguage("javascript")).toBe("javascript");
    expect(resolveShikiLanguage("JS")).toBe("javascript");
    expect(resolveShikiLanguage("  py  ")).toBe("python");
    expect(resolveShikiLanguage("bash")).toBe("shellscript");
    expect(resolveShikiLanguage("zsh")).toBe("shellscript");
    expect(resolveShikiLanguage("c++")).toBe("cpp");
    expect(resolveShikiLanguage("c#")).toBe("csharp");
    expect(resolveShikiLanguage("dockerfile")).toBe("docker");
    expect(resolveShikiLanguage("yml")).toBe("yaml");
    expect(resolveShikiLanguage("pwsh")).toBe("powershell");
    expect(resolveShikiLanguage("tf")).toBe("terraform");
    expect(resolveShikiLanguage("md")).toBe("markdown");
    expect(resolveShikiLanguage("solidity")).toBe("solidity");
    expect(resolveShikiLanguage("nginx")).toBe("nginx");
    expect(resolveShikiLanguage("http")).toBe("http");
  });

  it("falls back cleanly for unknown, empty, and plaintext languages", () => {
    for (const unsupported of [
      undefined,
      "",
      "   ",
      "plaintext",
      "text",
      "txt",
      "not-a-real-language",
      "__proto__",
      "constructor",
      "toString",
    ]) {
      expect(resolveShikiLanguage(unsupported)).toBeUndefined();
      expect(isLanguageSupported(unsupported)).toBe(false);
      expect(shouldUseShikiHighlighter(unsupported)).toBe(false);
    }
  });

  it("keeps JS-engine syntax highlighting enabled even when WebAssembly is unavailable", () => {
    Object.defineProperty(globalThis, "WebAssembly", {
      configurable: true,
      value: undefined,
      writable: true,
    });

    expect(isWebAssemblyAvailable()).toBe(false);
    expect(shouldUseShikiHighlighter("js")).toBe(true);
    expect(shouldUseShikiHighlighter("python")).toBe(true);
    expect(shouldUseShikiHighlighter("unknown")).toBe(false);
  });

  it("distinguishes inline code from multiline fenced code blocks", () => {
    expect(isInlineCode(undefined)).toBe(false);
    expect(isInlineCode({ children: [] })).toBe(true);
    expect(
      isInlineCode({ children: [{ type: "text", value: "/tmp/report.json" }] }),
    ).toBe(true);
    expect(
      isInlineCode({
        children: [{ type: "text", value: "line1\nline2" }],
      }),
    ).toBe(false);
  });

  it("highlights real code with shiki/core + JS regex engine when WebAssembly is removed", () => {
    const output = execFileSync(
      process.execPath,
      [
        "--unhandled-rejections=strict",
        "--input-type=module",
        "--eval",
        `
        import assert from "node:assert/strict";
        delete globalThis.WebAssembly;
        assert.equal(typeof globalThis.WebAssembly, "undefined");

        const { createHighlighterCore } = await import("shiki/core");
        const { createJavaScriptRegexEngine } = await import("shiki/engine/javascript");
        const houston = (await import("shiki/themes/houston.mjs")).default;
        const js = (await import("shiki/langs/javascript.mjs")).default;
        const py = (await import("shiki/langs/python.mjs")).default;
        const sh = (await import("shiki/langs/shellscript.mjs")).default;

        const hl = await createHighlighterCore({
          themes: [houston],
          langs: [js, py, sh],
          engine: createJavaScriptRegexEngine({ forgiving: true }),
        });

        const jsRes = hl.codeToTokens('const target = "https://example.com";', {
          lang: "javascript",
          theme: "houston",
        });
        assert.equal(jsRes.fg, "#eef0f9");
        assert.ok(jsRes.tokens[0].some((t) => t.content === "const" && t.color === "#54B9FF"));

        const pyRes = hl.codeToTokens("def scan(host):\\n    return host", {
          lang: "python",
          theme: "houston",
        });
        assert.equal(pyRes.tokens.length, 2);

        const shRes = hl.codeToTokens("curl -s https://example.com | jq .", {
          lang: "shellscript",
          theme: "houston",
        });
        assert.ok(shRes.tokens[0].length > 1);
        process.stdout.write("ok");
        `,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { NODE_ENV: "test" },
        timeout: 15_000,
      },
    );

    expect(output).toBe("ok");
  });

  it("keeps client highlighting and workspace-limit boundaries free of WASM, full Shiki, and Zod", () => {
    const shikiSource = readFileSync(
      resolve(REPO_ROOT, "lib/utils/shiki.tsx"),
      "utf8",
    );
    expect(shikiSource).not.toMatch(
      /(?:from\s+|import\s*\(\s*)["'](?:shiki(?:\/wasm|\/langs|\/engine\/oniguruma)?|@shikijs\/engine-oniguruma|react-shiki(?:\/[^"']+)?)["']/,
    );

    const terminalSource = readFileSync(
      resolve(REPO_ROOT, "app/components/TerminalCodeBlock.tsx"),
      "utf8",
    );
    expect(terminalSource).not.toMatch(/from\s+["']shiki/);
    expect(terminalSource).not.toMatch(/react-shiki/);

    const fileSaveLimitsSource = readFileSync(
      resolve(REPO_ROOT, "lib/utils/file-save-limits.ts"),
      "utf8",
    );
    expect(fileSaveLimitsSource).not.toMatch(
      /workspace-files|from\s+["']zod["']/,
    );
  });

  it("caches settled highlightCodeTokens results synchronously while skipping transient cacheable=false prefixes", async () => {
    const {
      clearShikiHighlightCache,
      getCachedHighlightedTokens,
      highlightCodeTokens,
    } = await import("../shiki");
    clearShikiHighlightCache();

    const transient = await highlightCodeTokens("const a = 1;", "ts", {
      cacheable: false,
    });
    expect(transient).not.toBeNull();
    expect(getCachedHighlightedTokens("const a = 1;", "ts")).toBeNull();

    const settled = await highlightCodeTokens("const b = 2;", "ts");
    expect(settled).not.toBeNull();
    const cached = getCachedHighlightedTokens("const b = 2;", "typescript");
    expect(cached).toBe(settled);

    const repeat = await highlightCodeTokens("const b = 2;", "ts");
    expect(repeat).toBe(settled);
    clearShikiHighlightCache();
  });
});

/**
 * @jest-environment node
 */
jest.mock("../utils/sandbox-file-uploader", () => ({
  getSandboxUploadedFileUrl: jest.fn(),
  uploadSandboxFileToConvex: jest.fn(),
}));
jest.mock("@/lib/posthog/server", () => ({ phLogger: { event: jest.fn() } }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() } }));

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CURRENT_TOOL_OUTPUT_LIMITS,
  LARGER_TOOL_OUTPUT_LIMITS,
  type ToolOutputLimits,
} from "@/lib/experiments/agent-output-limits";
import { safeCountTokens } from "@/lib/token-utils";
import {
  extractFileReadContent,
  isRangeTruncatedFileReadOutput,
} from "@/lib/utils/file-read-content";
import type { ToolContext } from "@/types";
import { createFile } from "../file";

let workDir: string;
beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), "hackerai-read-pages-"));
});
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

type Read = { content: string; originalContent?: string };
type Range = [number, number];

/**
 * Reads through the tool's real reader script, run by a local shell. With
 * `scriptFails`, the tool has to load the file and select the lines itself.
 */
function reader(
  text: string,
  limits?: ToolOutputLimits,
  { scriptFails = false } = {},
) {
  const path = join(workDir, "fixture.txt");
  writeFileSync(path, text);
  const run = async (
    command: string,
    opts?: { envs?: Record<string, string> },
  ) => {
    if (scriptFails && opts?.envs?.HACKERAI_FILE_READ_PATH)
      return { stdout: "", stderr: "transient failure", exitCode: 1 };
    const result = spawnSync("bash", ["-c", command], {
      env: { ...process.env, ...opts?.envs },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.status ?? 1,
    };
  };
  const recordLargeOutput = jest.fn();
  const context = {
    sandboxManager: {
      getSandbox: async () => ({
        sandbox: { commands: { run }, files: { read: async () => text } },
      }),
      setSandbox: jest.fn(),
      getSandboxType: jest.fn(),
      getSandboxInfo: () => null,
      getEffectivePreference: () => "e2b",
      recordHealthFailure: () => false,
      resetHealthFailures: jest.fn(),
      isSandboxUnavailable: () => false,
    },
    writer: { write: jest.fn() },
    ptySessionManager: { waitForLateSaves: async () => {} },
    userID: "user-1",
    chatId: "chat-1",
    mode: "agent",
    modelName: "openai/gpt-5",
    subscription: "pro",
    isE2BSandbox: () => true,
    ...(limits && {
      outputLimits: { resolve: async () => limits, recordLargeOutput },
    }),
  } as unknown as ToolContext;
  const execute = createFile(context).execute as unknown as (
    input: unknown,
    options: unknown,
  ) => Promise<Read>;
  const read = (range?: Range) =>
    execute(
      { action: "read", path, brief: "Read", ...(range && { range }) },
      { toolCallId: "call-1", messages: [] },
    );
  return { read, recordLargeOutput };
}

const nextRange = (content: string): Range | undefined => {
  const match = /To continue, read range \[(\d+), (-?\d+)\]\.\]$/.exec(content);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
};

const bodyOf = ({ content }: Read) => extractFileReadContent({ content })!;

/** Follows each page's own notice until a page has none. */
async function readAllPages(
  read: (range?: Range) => Promise<Read>,
  first?: Range,
) {
  const pages = [await read(first)];
  for (
    let range = nextRange(pages[0].content);
    range && pages.length < 50;
    range = nextRange(pages.at(-1)!.content)
  )
    pages.push(await read(range));
  return pages;
}

const numberedLines = (count: number, suffix = "") =>
  Array.from({ length: count }, (_, i) => `entry ${i + 1} value${suffix}`);

describe("paged file reads", () => {
  test.each([
    ["plain lines", numberedLines(2_500).join("\n")],
    ["a final newline", `${numberedLines(2_500).join("\n")}\n`],
    ["CRLF lines", `${numberedLines(2_500).join("\r\n")}\r\n`],
    // Progress output: a lone CR does not start a new numbered line.
    [
      "carriage returns inside lines",
      numberedLines(1_500, "\r50%\r100%").join("\n"),
    ],
    ["multi-byte text", numberedLines(1_500, " 日本語 😀").join("\n")],
  ])(
    "following each page's range returns every line exactly once for %s",
    async (_label, text) => {
      const pages = await readAllPages(reader(text).read);

      expect(pages.length).toBeGreaterThan(2);
      for (const page of pages)
        expect(safeCountTokens(page.content)).toBeLessThanOrEqual(
          CURRENT_TOOL_OUTPUT_LIMITS.fileReadTokens + 100,
        );
      expect(pages.map(bodyOf).join("\n").trimEnd()).toBe(text.trimEnd());
    },
  );

  test("a fallback read keeps an empty last line in the range it advertises", async () => {
    const lines = numberedLines(2_500);
    lines[1_999] = "";
    const { read } = reader(lines.join("\n"), undefined, { scriptFails: true });

    const pages = await readAllPages(read, [1, 2_000]);

    expect(pages.length).toBeGreaterThan(1);
    expect(nextRange(pages[0].content)?.[1]).toBe(2_000);
    expect(pages.at(-1)!.content).toContain(
      "\n  1999|entry 1999 value\n  2000|",
    );
  });

  test("a paged range stops at the requested end", async () => {
    const lines = numberedLines(3_000);
    const pages = await readAllPages(
      reader(lines.join("\n")).read,
      [500, 2_000],
    );

    expect(pages.length).toBeGreaterThan(1);
    expect(pages.map(bodyOf).join("\n").trimEnd()).toBe(
      lines.slice(499, 2_000).join("\n"),
    );
  });

  test("a line longer than a page shows its start and continues after it", async () => {
    const text = `first\n${"ab12 ".repeat(20_000)}\nlast\n`;
    const pages = await readAllPages(reader(text).read);

    expect(pages.map((page) => page.content.split("\n[").at(-1))).toEqual([
      expect.stringMatching(/^Showing lines 1-1 of 3\. .*\[2, 3\]\.\]$/),
      expect.stringMatching(
        /^Showing only the start of line 2 of 3, .*\[3, 3\]\.\]$/,
      ),
      expect.stringContaining("     3|last"),
    ]);
    expect(isRangeTruncatedFileReadOutput(pages[1])).toBe(true);
    expect("ab12 ".repeat(20_000).startsWith(bodyOf(pages[1]))).toBe(true);
  });

  test("the larger limit returns a file whole that the current limit pages", async () => {
    const text = numberedLines(
      400,
      " with enough ordinary words to pass the current limit",
    ).join("\n");
    const current = reader(text, CURRENT_TOOL_OUTPUT_LIMITS);
    const larger = reader(text, LARGER_TOOL_OUTPUT_LIMITS);

    expect(isRangeTruncatedFileReadOutput(await current.read())).toBe(true);
    const whole = await larger.read();
    expect(isRangeTruncatedFileReadOutput(whole)).toBe(false);
    expect(bodyOf(whole)).toBe(text);
    // Both variants count this read, so their costs can be compared.
    expect(current.recordLargeOutput).toHaveBeenCalledWith("file_read");
    expect(larger.recordLargeOutput).toHaveBeenCalledWith("file_read");

    const small = reader("one\ntwo\n", LARGER_TOOL_OUTPUT_LIMITS);
    await small.read();
    expect(small.recordLargeOutput).not.toHaveBeenCalled();
  });
});

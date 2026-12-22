import {
  STREAM_MAX_TOKENS,
  TOOL_DEFAULT_MAX_TOKENS,
  TRUNCATION_MESSAGE,
  TIMEOUT_MESSAGE,
  safeCountTokens,
  truncateContent,
  sliceByTokens,
} from "@/lib/token-utils";

export type TerminalResult = {
  output?: string; // New combined output format
  stdout?: string; // Legacy format for backward compatibility
  stderr?: string; // Legacy format for backward compatibility
  exitCode?: number | null;
};

// Max size for full output accumulation (5MB). Beyond this we stop buffering
// to avoid holding huge strings in memory. Output that exceeds this is lost.
const MAX_FULL_OUTPUT_CHARS = 5 * 1024 * 1024;

// Tokenization allocates token arrays before it can enforce a token limit.
// Bound its input independently of the larger buffer saved to the sandbox.
const MAX_TOKENIZER_INPUT_CHARS = 128 * 1024;

/** True when `index` falls between the two halves of a well-formed surrogate pair. */
const splitsSurrogatePair = (text: string, index: number): boolean => {
  if (index <= 0 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return (
    before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
  );
};

// Character caps drop a pair they would split, so the result stays within the
// cap and never gains a lone surrogate. Existing lone surrogates pass through.
export const sliceHead = (text: string, chars: number): string =>
  text.slice(0, splitsSurrogatePair(text, chars) ? chars - 1 : chars);

export const sliceTail = (text: string, chars: number): string => {
  const start = text.length - chars;
  return text.slice(splitsSurrogatePair(text, start) ? start + 1 : start);
};

/**
 * Simple terminal output handler with token limits and timeout.
 * If onOutput returns a Promise, it is awaited so the run yields (e.g. for real-time stream delivery).
 */
export const createTerminalHandler = (
  onOutput: (output: string) => void | Promise<void>,
  options: {
    maxTokens?: number;
    timeoutSeconds?: number;
    onTimeout?: () => void;
    /** Called once when the output passes the default limit. */
    onLargeOutput?: () => void;
  } = {},
) => {
  const {
    maxTokens = STREAM_MAX_TOKENS,
    timeoutSeconds,
    onTimeout,
    onLargeOutput,
  } = options;

  let totalTokens = 0;
  let truncated = false;
  let largeOutputReported = false;
  let timedOut = false;
  // Use chunks array instead of string concatenation to avoid
  // creating increasingly large intermediate strings on each append
  const outputChunks: string[] = [];
  let totalChars = 0;
  let fullOutputCapped = false;
  let timeoutId: NodeJS.Timeout | null = null;

  // Set timeout if specified
  if (timeoutSeconds && timeoutSeconds > 0 && onTimeout) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      onTimeout();
    }, timeoutSeconds * 1000);
  }

  const reportLargeOutput = () => {
    if (largeOutputReported) return;
    largeOutputReported = true;
    onLargeOutput?.();
  };

  const handleOutput = async (output: string) => {
    // Once the caller has timed out, ignore late output. Some sandbox command
    // transports can keep delivering bytes until the underlying process exits.
    if (timedOut) return;

    // Accumulate output in chronological order, up to the memory cap
    if (!fullOutputCapped) {
      if (totalChars + output.length > MAX_FULL_OUTPUT_CHARS) {
        const kept = sliceHead(output, MAX_FULL_OUTPUT_CHARS - totalChars);
        outputChunks.push(kept);
        totalChars += kept.length;
        fullOutputCapped = true;
      } else {
        outputChunks.push(output);
        totalChars += output.length;
      }
    }

    // Don't stream if truncated
    if (truncated) return;

    const preview = sliceHead(output, MAX_TOKENIZER_INPUT_CHARS);
    const tokens = safeCountTokens(preview);
    if (
      preview.length < output.length ||
      totalTokens + tokens > STREAM_MAX_TOKENS
    )
      reportLargeOutput();
    if (preview.length < output.length || totalTokens + tokens > maxTokens) {
      truncated = true;

      // Calculate how much content we can still fit
      const remainingTokens = maxTokens - totalTokens;
      const truncationTokens = safeCountTokens(TRUNCATION_MESSAGE);

      if (remainingTokens > truncationTokens) {
        // We can fit some content plus the truncation message
        const contentBudget = remainingTokens - truncationTokens;
        const truncatedOutput = sliceByTokens(preview, contentBudget);
        if (truncatedOutput.trim()) {
          await onOutput(truncatedOutput);
          totalTokens += safeCountTokens(truncatedOutput);
        }
      }

      await onOutput(TRUNCATION_MESSAGE);
      return;
    }

    totalTokens += tokens;
    await onOutput(output);
  };

  return {
    stdout: (output: string) => void handleOutput(output),
    stderr: (output: string) => void handleOutput(output),
    getResult: (
      pid?: number,
      opts?: {
        timeoutMessage?: string;
        maxTokens?: number;
        collapseRepeatedLines?: boolean;
      },
    ): TerminalResult => {
      const timeoutMsg = timedOut
        ? (opts?.timeoutMessage ?? TIMEOUT_MESSAGE(timeoutSeconds || 0, pid))
        : "";
      let finalOutput = outputChunks.join("");
      if (timeoutMsg) {
        finalOutput += timeoutMsg;
      }

      const truncatedResult = truncateTerminalOutput(finalOutput, {
        maxTokens: opts?.maxTokens ?? maxTokens,
        collapseRepeatedLines: opts?.collapseRepeatedLines,
      });
      return {
        output: truncatedResult.output,
      };
    },
    /** Returns true if the output exceeded the token limit and was truncated */
    wasTruncated: (): boolean => truncated,
    /** Returns the full buffered output (for saving to file). May be capped at 5MB. */
    getFullOutput: (): string => outputChunks.join(""),
    /** Returns buffered character count without joining chunks. */
    getBufferedCharCount: (): number => totalChars,
    /** Returns true if the full output exceeded the memory cap and was itself truncated */
    wasFullOutputCapped: (): boolean => fullOutputCapped,
    cleanup: () => {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    },
  };
};

const MIN_REPEATED_LINES_TO_COLLAPSE = 4;

/**
 * Collapses runs of >= 4 consecutive identical non-empty lines so noisy scanner
 * or WAF error floods do not crowd out useful head/tail output in model context.
 * Full verbatim output remains untouched in `handler.getFullOutput()`.
 */
export function collapseRepeatedOutputLines(output: string): string {
  if (!output.includes("\n")) return output;
  const lines = output.split("\n");
  if (lines.length < MIN_REPEATED_LINES_TO_COLLAPSE) return output;

  const out: string[] = [];
  let changed = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().length === 0) {
      out.push(line);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < lines.length && lines[j] === line) j++;
    const runLength = j - i;
    if (runLength >= MIN_REPEATED_LINES_TO_COLLAPSE) {
      out.push(line);
      out.push(
        `[... repeated ${runLength - 1} more identical lines omitted ...]`,
      );
      changed = true;
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }
  return changed ? out.join("\n") : output;
}

/**
 * Truncates terminal output to fit within token limits
 */
export function truncateTerminalOutput(
  output: string,
  options?: { maxTokens?: number; collapseRepeatedLines?: boolean },
): TerminalResult {
  const maxTokens = options?.maxTokens ?? TOOL_DEFAULT_MAX_TOKENS;
  // Preserve the same 25% head / 75% tail policy before expensive BPE work.
  // The marker makes this character bound explicit even for highly compressible output.
  let preview = output;
  if (output.length > MAX_TOKENIZER_INPUT_CHARS) {
    const contentChars = MAX_TOKENIZER_INPUT_CHARS - TRUNCATION_MESSAGE.length;
    const headChars = Math.floor(contentChars * 0.25);
    const tailChars = contentChars - headChars;
    preview =
      sliceHead(output, headChars) +
      TRUNCATION_MESSAGE +
      sliceTail(output, tailChars);
  }
  if (options?.collapseRepeatedLines) {
    preview = collapseRepeatedOutputLines(preview);
  }
  if (safeCountTokens(preview) <= maxTokens) {
    return { output: preview };
  }
  return { output: truncateContent(preview, TRUNCATION_MESSAGE, maxTokens) };
}

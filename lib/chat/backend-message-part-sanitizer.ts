/**
 * Pure, runtime-agnostic backend UI-field stripping shared between Convex
 * `getMessagesPageForBackend` and `lib/chat/chat-processor.ts`.
 *
 * CRITICAL PROMPT-CACHE INVARIANT:
 * - NEVER strip `*ProviderMetadata` (`providerMetadata`,
 *   `callProviderMetadata`, `resultProviderMetadata`, `providerOptions`) here:
 *   Anthropic/Gemini/OpenAI multi-turn prompt continuity requires them.
 * - NEVER strip `data-agent-steer`: steers become user turns in model history.
 * - Stripping shape MUST remain identical to `chat-processor.ts` so
 *   `lib/chat/model-history.ts` `canonicalSourceJson` digests never drift.
 */

export const BACKEND_UI_ONLY_PART_TYPES = new Set<string>([
  "data-agent-auto-review",
  "data-agent-auto-review-lifecycle",
  "data-context-usage",
  "data-summarization",
  "data-shared-finding",
  "data-finding-retest-reminder",
]);

export function isBackendUiOnlyPart(part: unknown): boolean {
  return (
    !!part &&
    typeof part === "object" &&
    typeof (part as { type?: unknown }).type === "string" &&
    BACKEND_UI_ONLY_PART_TYPES.has((part as { type: string }).type)
  );
}

/**
 * Strips bulky UI-only fields from one assistant tool part output while
 * preserving all model-visible fields and provider metadata untouched.
 */
export function stripBulkyUiToolOutputFieldsFromPart<T>(part: T): {
  part: T;
  changed: boolean;
} {
  if (!part || typeof part !== "object") {
    return { part, changed: false };
  }

  const candidate = part as Record<string, any>;

  // tool-file / tool-file_edit / tool-file_write: drop originalContent / modifiedContent
  if (
    (candidate.type === "tool-file" ||
      candidate.type === "tool-file_edit" ||
      candidate.type === "tool-file_write") &&
    (candidate.type === "tool-file_edit" ||
      candidate.input?.action === "read" ||
      candidate.input?.action === "edit" ||
      candidate.input?.action === "append") &&
    typeof candidate.output === "object" &&
    candidate.output !== null &&
    ("originalContent" in candidate.output ||
      "modifiedContent" in candidate.output)
  ) {
    const {
      originalContent: _originalContent,
      modifiedContent: _modifiedContent,
      ...restOutput
    } = candidate.output;
    return {
      part: {
        ...candidate,
        output: restOutput,
      } as T,
      changed: true,
    };
  }

  // tool-update_note: drop original / modified diff data
  if (
    candidate.type === "tool-update_note" &&
    typeof candidate.output === "object" &&
    candidate.output !== null &&
    ("original" in candidate.output || "modified" in candidate.output)
  ) {
    const {
      original: _original,
      modified: _modified,
      ...restOutput
    } = candidate.output;
    return {
      part: {
        ...candidate,
        output: restOutput,
      } as T,
      changed: true,
    };
  }

  // PTY terminal tools: drop rawSnapshot and sessionSnapshot (sidebar xterm
  // buffers) and callTiming (diagnostics only; already excluded by terminal
  // tools' toModelOutput).
  if (
    (candidate.type === "tool-run_terminal_cmd" ||
      candidate.type === "tool-interact_terminal_session") &&
    typeof candidate.output === "object" &&
    candidate.output !== null &&
    typeof candidate.output.result === "object" &&
    candidate.output.result !== null &&
    ("rawSnapshot" in candidate.output.result ||
      "sessionSnapshot" in candidate.output.result ||
      "callTiming" in candidate.output.result)
  ) {
    const {
      rawSnapshot: _rawSnapshot,
      sessionSnapshot: _sessionSnapshot,
      callTiming: _callTiming,
      ...restResult
    } = candidate.output.result;
    return {
      part: {
        ...candidate,
        output: { ...candidate.output, result: restResult },
      } as T,
      changed: true,
    };
  }

  return { part, changed: false };
}

/**
 * Strips UI-only `data-*` parts and (for assistant messages) bulky UI-only
 * tool output fields before backend HTTP transfer or model serialization.
 */
export function stripBackendUiOnlyParts<T extends unknown[]>(
  role: "user" | "assistant" | "system",
  parts: T,
): T {
  let changed = false;
  const nextParts: unknown[] = [];

  for (const part of parts) {
    if (isBackendUiOnlyPart(part)) {
      changed = true;
      continue;
    }

    if (role === "assistant") {
      const stripped = stripBulkyUiToolOutputFieldsFromPart(part);
      if (stripped.changed) changed = true;
      nextParts.push(stripped.part);
    } else {
      nextParts.push(part);
    }
  }

  return changed ? (nextParts as T) : parts;
}

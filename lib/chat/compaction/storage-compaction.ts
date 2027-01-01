import type { UIMessage } from "ai";
import { isAgentSteerPart } from "@/lib/chat/agent-steer";
import { collectSandboxDeliveryReceipts } from "@/lib/chat/sandbox-attachment-links";

/**
 * Tools whose outputs should never be pruned. These contain state
 * or instructions that the agent needs to reference throughout the
 * conversation regardless of age.
 */
export const PROTECTED_TOOLS = new Set([
  "todo_write",
  "create_note",
  "list_notes",
  "update_note",
  "delete_note",
  "create_vulnerability_report",
  "update_vulnerability_report",
  // User answers to wait_for_user can narrow authorized scope and must remain
  // intact when checks verify the full user-authored scope.
  "wait_for_user",
  // Delivery receipts are the model's record of what the user received and
  // resolve inline sandbox: links after reload. Each file adds a small receipt.
  "get_terminal_files",
]);

export const TOOL_TYPE_PREFIX = "tool-";

export interface PruneResult {
  messages: UIMessage[];
  prunedCount: number;
  tokensSaved: number;
  /** Total tokens across all eligible (non-protected, non-pruned) tool outputs */
  totalToolOutputTokens: number;
  /** Number of tool output parts evaluated */
  toolOutputCount: number;
  /** Why pruning was skipped (null if pruning occurred) */
  skipReason:
    "no-tool-outputs" | "within-budget" | "below-minimum-savings" | null;
}

export interface StorageCompactionResult<T extends UIMessage = UIMessage> {
  message: T;
  compacted: boolean;
  beforeSizeBytes: number;
  afterSizeBytes: number;
  strippedUiOnlyFields: boolean;
  prunedCount: number;
}

export const STORAGE_MESSAGE_SOFT_LIMIT_BYTES = 850 * 1024;
const STORAGE_TOOL_OUTPUT_TOKEN_BUDGET = 20_000;
const STORAGE_REASONING_CHAR_BUDGET = 32_000;
const STORAGE_REASONING_PART_CHAR_LIMIT = 8_000;
const STORAGE_TOOL_INPUT_STRING_LIMIT = 512;
const STORAGE_TOOL_INPUT_ARRAY_LIMIT = 20;
const STORAGE_TOOL_INPUT_OBJECT_KEY_LIMIT = 20;
const STORAGE_TOOL_INPUT_DEPTH_LIMIT = 3;
const STORAGE_NOTE_CONTENT_PREVIEW_LIMIT = 512;
const STORAGE_NOTE_TITLE_LIMIT = 200;
const STORAGE_NOTE_TAG_LIMIT = 20;
const STORAGE_COMPACTED_STRING_SUFFIX = "... [truncated for storage]";
const STORAGE_COMPACTED_REASONING_PREFIX =
  "[Earlier reasoning compacted for storage]\n\n";
const COMPACT_PLACEHOLDER_PATTERN =
  /^\[(Terminal|File|Match|Search|Files|URL|Tool): .+\]$/;

/** Left in an answer when storage dropped something the user wrote in it. */
const USER_WORDS_OMITTED_PART = { type: "data-user-words-omitted", data: {} };

export const isUserWordsOmittedPart = (part: { type: string }): boolean =>
  part?.type === USER_WORDS_OMITTED_PART.type;

/** The parts of an answer that tell what the user wrote while it was produced. */
export const isUserWordsPart = (part: { type: string }): boolean =>
  isAgentSteerPart(part) ||
  part?.type === "tool-wait_for_user" ||
  isUserWordsOmittedPart(part);

export const isShortenedForStorage = (text: string): boolean =>
  text.includes(STORAGE_COMPACTED_STRING_SUFFIX);

const utf8Encoder = new TextEncoder();

const utf8ByteLength = (value: string): number =>
  typeof Buffer === "function"
    ? Buffer.byteLength(value, "utf8")
    : utf8Encoder.encode(value).byteLength;

/**
 * Fast UTF-8 byte-based token estimator (~4 bytes/token) used by client-safe
 * storage compaction so browser Stop handling avoids loading `gpt-tokenizer`.
 */
export const estimateTokensFast = (content: string): number =>
  Math.ceil(utf8ByteLength(content) / 4);

export const estimateSerializedSizeBytes = (value: unknown): number => {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : utf8ByteLength(serialized);
};

export const isModelToolOutput = (
  output: unknown,
): output is { type: string; value?: unknown } =>
  typeof output === "object" &&
  output !== null &&
  !Array.isArray(output) &&
  typeof (output as { type?: unknown }).type === "string";

export const unwrapModelToolOutput = (output: unknown): unknown =>
  isModelToolOutput(output) && Object.hasOwn(output, "value")
    ? output.value
    : output;

// ---------------------------------------------------------------------------
// Placeholder builders per tool type
// ---------------------------------------------------------------------------

export interface ToolPart {
  type: string;
  toolCallId?: string;
  state?: string;
  input?: any;
  output?: any;
}

/** Keep mutation outcomes without retaining file contents or arbitrary error text. */
const fileMutationOutcome = (output: any, explicitFailure: boolean): string => {
  let value = output;
  let failed = explicitFailure;
  for (
    let depth = 0;
    depth < 4 && value && typeof value === "object";
    depth++
  ) {
    if (value.type === "error-text" || value.type === "error-json")
      failed = true;
    if (typeof value.error === "string" && value.error.length > 0) {
      failed = true;
      value = value.error;
      break;
    }
    if (value.success === false) failed = true;
    if (Object.hasOwn(value, "value")) value = value.value;
    else if (Object.hasOwn(value, "result")) value = value.result;
    else if (typeof value.content === "string") {
      value = value.content;
      break;
    } else break;
  }
  // file.toModelOutput emits this prefix for a structured tool error. A read
  // result is handled separately, so source contents are never classified here.
  if (typeof value === "string" && value.startsWith("Error:")) failed = true;
  if (failed) {
    const noChanges =
      typeof value === "string" && /No edits were applied\./.test(value);
    return `outcome failed${noChanges ? "; no changes applied" : ""}`;
  }
  if (
    typeof value === "string" &&
    /^(Multi-edit completed:|File (written|appended|created):)/.test(value)
  ) {
    return "outcome success";
  }
  return "outcome unknown";
};

type FileDeliveryOutput = {
  files?: unknown;
  fileUrls?: unknown;
  failedFiles?: unknown;
  deliveryReceipts?: unknown;
};

const asFileDeliveryOutput = (output: unknown): FileDeliveryOutput | null =>
  output && typeof output === "object" && !Array.isArray(output)
    ? (output as FileDeliveryOutput)
    : null;

const deliveryEntries = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> =>
          !!entry && typeof entry === "object",
      )
    : [];

const deliveryPath = (entry: Record<string, unknown>): string =>
  typeof entry.path === "string"
    ? entry.path.replace(/[\r\n]+/g, " ").slice(0, 512)
    : "unknown";

/**
 * Lists every delivered and failed path from a get_terminal_files result so a
 * compacted record still says exactly which files the user received.
 */
const summarizeFileDelivery = (output: unknown): string => {
  const delivery = asFileDeliveryOutput(output);
  if (!delivery) return "[Files: no delivery result; treat as not delivered]";
  const delivered = [
    ...deliveryEntries(delivery.files),
    // Legacy messages stored successful deliveries as fileUrls.
    ...deliveryEntries(delivery.fileUrls),
  ].map(deliveryPath);
  const failed = deliveryEntries(delivery.failedFiles).map(deliveryPath);
  const total = delivered.length + failed.length;
  const parts = [
    `delivered ${delivered.length} of ${total} file(s)${
      delivered.length ? `: ${delivered.join(", ")}` : ""
    }`,
    failed.length && `failed ${failed.length}: ${failed.join(", ")}`,
  ].filter(Boolean);
  return `[Files: ${parts.join("; ")}]`;
};

/** Keeps the fields the file card and inline sandbox links read after reload. */
const compactFileDeliveryForStorage = (output: unknown): unknown => {
  const delivery = asFileDeliveryOutput(output);
  if (!delivery) return compactToolInputForStorage(output);
  return {
    result: summarizeFileDelivery(delivery),
    files: deliveryEntries(delivery.files).map(({ path }) => ({ path })),
    failedFiles: deliveryEntries(delivery.failedFiles).map(
      ({ path, reason }) => ({
        path,
        ...(typeof reason === "string" && {
          reason: truncateStorageString(reason, 200),
        }),
      }),
    ),
    deliveryReceipts: deliveryEntries(delivery.deliveryReceipts),
    ...(Array.isArray(delivery.fileUrls) && {
      fileUrls: deliveryEntries(delivery.fileUrls).map(({ path }) => ({
        path,
      })),
    }),
    __hackeraiStorageCompacted: true,
  };
};

const splitsPairAt = (value: string, offset: number): boolean =>
  (value.codePointAt(offset - 1) ?? 0) > 0xffff;

// Move an edge inward if retaining it would split a UTF-16 surrogate pair.
const sliceStorageText = (
  value: string,
  start: number,
  end = value.length,
): string => {
  const safeStart = splitsPairAt(value, start) ? start + 1 : start;
  const safeEnd = splitsPairAt(value, end) ? end - 1 : end;
  return value.slice(safeStart, safeEnd);
};

/**
 * Builds a compact placeholder string given the tool name, its input args, and output.
 * Shared by both UIMessage and ModelMessage pruners.
 */
export const buildPlaceholderFromParts = (
  toolName: string,
  input: any,
  output: any,
  explicitFailure = false,
): string => {
  const mutationOutcome = fileMutationOutcome(output, explicitFailure);
  output = unwrapModelToolOutput(output);
  switch (toolName) {
    case "run_terminal_cmd":
    case "interact_terminal_session": {
      const rawCmd =
        input?.command ??
        (input?.action
          ? `${input.action} ${input.session ?? ""}`.trim()
          : "unknown");
      const cmd = String(rawCmd).replace(/[\r\n]+/g, " ");
      const shortCmd =
        cmd.length > 80 ? sliceStorageText(cmd, 0, 77) + "..." : cmd;
      const exitCode =
        output?.exitCode ??
        output?.exit_code ??
        output?.result?.exitCode ??
        output?.result?.exit_code ??
        "?";
      let terminalOutput = output;
      // The live model loop receives toModelOutput text, while persisted chat
      // parts carry objects. run_terminal_cmd prefixes its JSON with a status
      // line; interact_terminal_session emits plain JSON.
      if (typeof terminalOutput === "string") {
        const json = terminalOutput.startsWith("Process ")
          ? terminalOutput.slice(terminalOutput.indexOf("\n") + 1)
          : terminalOutput;
        try {
          terminalOutput = JSON.parse(json);
        } catch {
          terminalOutput = { output: terminalOutput };
        }
      }
      const result = terminalOutput?.result ?? terminalOutput ?? {};
      const session = result.session ?? input?.session;
      const status =
        result.status ??
        (result.exited
          ? "exited"
          : result.waitExpired || result.timedOut
            ? "wait_expired"
            : undefined);
      const references = [
        session && `session ${String(session).slice(0, 128)}`,
        status && `status ${String(status).slice(0, 64)}`,
        result.exitReason &&
          `reason ${String(result.exitReason).slice(0, 128)}`,
        result.recordPath &&
          `record ${String(result.recordPath).slice(0, 4096)}`,
        result.outputPath &&
          `output ${String(result.outputPath).slice(0, 4096)}`,
        result.recordPersistenceStatus === "pending" &&
          "record persistence pending",
        result.recordPersistenceFailed && "record persistence failed",
        result.resumable === false && "not resumable",
      ].filter(Boolean);
      if (Array.isArray(result.artifactPaths)) {
        for (const path of result.artifactPaths.slice(0, 8)) {
          if (typeof path === "string")
            references.push(`artifact ${path.slice(0, 512)}`);
        }
      }
      const savedPath =
        typeof result.output === "string"
          ? /\[(?:Full output \(\d+ chars\)|Output too large - first \d+ chars) saved to: ([^\]\n]+)\]/.exec(
              result.output,
            )?.[1]
          : undefined;
      if (savedPath)
        references.push(`saved output ${savedPath.slice(0, 4096)}`);
      return `[Terminal: ran '${shortCmd}', exit code ${result.exited?.exitCode ?? result.exitCode ?? exitCode}${references.length ? `; ${references.join("; ")}` : ""}]`;
    }

    case "file":
    case "file_edit":
    case "file_write": {
      const action =
        input?.action ?? (toolName === "file_edit" ? "edit" : "unknown");
      const path = input?.path ?? input?.file_path ?? "unknown";
      if (action === "read") {
        const content = output?.content ?? output ?? "";
        const lines =
          typeof content === "string" ? content.split("\n").length : "?";
        return `[File: read ${path} (${lines} lines)]`;
      }
      return `[File: ${action} ${path}; ${mutationOutcome}]`;
    }

    case "match": {
      let count = "?";
      let files = "";
      if (Array.isArray(output)) {
        count = String(output.length);
        const fileSet = new Set(
          output
            .map((m: any) => m.file ?? m.path ?? m.filename)
            .filter(Boolean),
        );
        files =
          fileSet.size > 0 ? ` in ${[...fileSet].slice(0, 5).join(", ")}` : "";
        if (fileSet.size > 5) files += ` (+${fileSet.size - 5} more)`;
      } else if (output && typeof output === "object") {
        const results = output.results ?? output.matches ?? [];
        count = Array.isArray(results) ? String(results.length) : "?";
      }
      return `[Match: ${count} results${files}]`;
    }

    case "web_search":
    case "web": {
      const query = input?.query ?? "unknown";
      return `[Search: '${query}']`;
    }

    case "get_terminal_files":
      return summarizeFileDelivery(output);

    case "open_url": {
      const url = input?.url ?? "unknown";
      return `[URL: opened ${url}]`;
    }

    default:
      return `[Tool: ${toolName} completed]`;
  }
};

/** Builds a placeholder from a UIMessage ToolPart */
export const buildPlaceholder = (part: ToolPart): string => {
  const toolName = part.type.slice(TOOL_TYPE_PREFIX.length);
  return buildPlaceholderFromParts(
    toolName,
    part.input,
    part.output,
    part.state === "output-error",
  );
};

export const isCompactPlaceholderOutput = (output: unknown): output is string =>
  typeof output === "string" && COMPACT_PLACEHOLDER_PATTERN.test(output);

/** Replaces a completed part's full result with its placeholder, once. */
export const withCompactOutput = (part: ToolPart): ToolPart =>
  isCompactPlaceholderOutput(part.output)
    ? part
    : { ...part, output: buildPlaceholder(part) };

const isPrunableToolPart = (part: ToolPart): boolean => {
  const toolName = part.type?.startsWith(TOOL_TYPE_PREFIX)
    ? part.type.slice(TOOL_TYPE_PREFIX.length)
    : null;

  return Boolean(toolName && !PROTECTED_TOOLS.has(toolName));
};

const isCompletedPrunableToolPart = (part: ToolPart): boolean =>
  isPrunableToolPart(part) &&
  (part.state === "output-available" || part.state === "output-error") &&
  part.output != null;

const isCompletedToolPart = (part: ToolPart): boolean =>
  part.type?.startsWith(TOOL_TYPE_PREFIX) &&
  (part.state === "output-available" || part.state === "output-error") &&
  part.output != null;

const truncateStorageString = (
  value: string,
  maxLength = STORAGE_TOOL_INPUT_STRING_LIMIT,
): string => {
  if (value.length <= maxLength) return value;
  if (maxLength <= STORAGE_COMPACTED_STRING_SUFFIX.length) {
    return sliceStorageText(value, 0, maxLength);
  }

  const contentBudget = maxLength - STORAGE_COMPACTED_STRING_SUFFIX.length;
  const headBudget = Math.ceil(contentBudget * 0.65);
  const tailBudget = contentBudget - headBudget;

  return `${sliceStorageText(value, 0, headBudget)}${STORAGE_COMPACTED_STRING_SUFFIX}${
    tailBudget > 0 ? sliceStorageText(value, value.length - tailBudget) : ""
  }`;
};

const compactToolInputForStorage = (value: unknown, depth = 0): unknown => {
  if (value == null) return value;
  if (typeof value === "string") return truncateStorageString(value);
  if (typeof value !== "object") return value;

  if (depth >= STORAGE_TOOL_INPUT_DEPTH_LIMIT) {
    if (Array.isArray(value)) {
      return value.length > STORAGE_TOOL_INPUT_ARRAY_LIMIT
        ? {
            type: "array",
            length: value.length,
            truncated: true,
          }
        : value;
    }

    return {
      type: "object",
      keys: Object.keys(value as Record<string, unknown>).slice(
        0,
        STORAGE_TOOL_INPUT_ARRAY_LIMIT,
      ),
      truncated: true,
    };
  }

  if (Array.isArray(value)) {
    const compacted = value
      .slice(0, STORAGE_TOOL_INPUT_ARRAY_LIMIT)
      .map((item) => compactToolInputForStorage(item, depth + 1));
    if (value.length > STORAGE_TOOL_INPUT_ARRAY_LIMIT) {
      compacted.push({
        truncated: true,
        remaining: value.length - STORAGE_TOOL_INPUT_ARRAY_LIMIT,
      });
    }
    return compacted;
  }

  const entries = Object.entries(value as Record<string, unknown>);
  const compacted: Record<string, unknown> = {};
  for (const [key, childValue] of entries.slice(
    0,
    STORAGE_TOOL_INPUT_OBJECT_KEY_LIMIT,
  )) {
    compacted[key] = compactToolInputForStorage(childValue, depth + 1);
  }
  if (entries.length > STORAGE_TOOL_INPUT_OBJECT_KEY_LIMIT) {
    compacted.__hackeraiStorageTruncatedFields =
      entries.length - STORAGE_TOOL_INPUT_OBJECT_KEY_LIMIT;
  }

  return compacted;
};

/**
 * The file card reads `input.files` as path strings, so storage compaction
 * keeps that list complete and string-only instead of appending a marker.
 */
const compactToolPartInputForStorage = (
  toolName: string | null,
  input: unknown,
): unknown => {
  if (
    toolName !== "get_terminal_files" ||
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    !Array.isArray((input as { files?: unknown }).files)
  ) {
    return compactToolInputForStorage(input);
  }
  const { files, ...rest } = input as { files: unknown[] };
  return {
    ...(compactToolInputForStorage(rest) as Record<string, unknown>),
    files: files
      .filter((path): path is string => typeof path === "string")
      .map((path) => truncateStorageString(path, 512)),
  };
};

const compactNoteForStorage = (value: unknown): unknown => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return compactToolInputForStorage(value);
  }

  const note = value as Record<string, unknown>;
  return {
    note_id: note.note_id,
    title:
      typeof note.title === "string"
        ? truncateStorageString(note.title, STORAGE_NOTE_TITLE_LIMIT)
        : note.title,
    content:
      typeof note.content === "string"
        ? truncateStorageString(
            note.content,
            STORAGE_NOTE_CONTENT_PREVIEW_LIMIT,
          )
        : note.content,
    category: note.category,
    tags: Array.isArray(note.tags)
      ? note.tags
          .slice(0, STORAGE_NOTE_TAG_LIMIT)
          .map((tag) =>
            typeof tag === "string" ? truncateStorageString(tag, 100) : tag,
          )
      : note.tags,
    _creationTime: note._creationTime,
    updated_at: note.updated_at,
    // Relevant-recall list outputs: bounded previews and metadata.
    ...(typeof note.preview === "string" && {
      preview: truncateStorageString(
        note.preview,
        STORAGE_NOTE_CONTENT_PREVIEW_LIMIT,
      ),
      preview_truncated: note.preview_truncated,
    }),
    ...(typeof note.target === "string" && {
      target: truncateStorageString(note.target, 200),
    }),
    ...(typeof note.observed_at === "number" && {
      observed_at: note.observed_at,
    }),
    ...(typeof note.recheck === "string" && { recheck: note.recheck }),
  };
};

const compactProtectedToolOutputForStorage = (
  toolName: string,
  output: unknown,
): unknown => {
  if (toolName === "get_terminal_files") {
    return compactFileDeliveryForStorage(output);
  }
  if (
    toolName !== "list_notes" ||
    !output ||
    typeof output !== "object" ||
    Array.isArray(output)
  ) {
    return compactToolInputForStorage(output);
  }

  const listOutput = output as Record<string, unknown>;
  return {
    success: listOutput.success,
    notes: Array.isArray(listOutput.notes)
      ? listOutput.notes.map(compactNoteForStorage)
      : listOutput.notes,
    total_count: listOutput.total_count,
    has_more: listOutput.has_more,
    next_cursor: listOutput.next_cursor,
    message: listOutput.message,
    error: listOutput.error,
    __hackeraiStorageCompacted: true,
  };
};

const compactToolPartForStorage = (
  part: ToolPart,
  { includeProtectedTools = false }: { includeProtectedTools?: boolean } = {},
): ToolPart => {
  const toolName = part.type?.startsWith(TOOL_TYPE_PREFIX)
    ? part.type.slice(TOOL_TYPE_PREFIX.length)
    : null;
  if (!toolName || (!includeProtectedTools && PROTECTED_TOOLS.has(toolName))) {
    return part;
  }

  return {
    ...(PROTECTED_TOOLS.has(toolName)
      ? {
          ...part,
          output: compactProtectedToolOutputForStorage(toolName, part.output),
        }
      : withCompactOutput(part)),
    input: compactToolPartInputForStorage(toolName, part.input),
  };
};

const countOutputTokensWith = (
  output: unknown,
  countTokens: (content: string) => number,
): number => {
  if (output == null) return 0;
  if (typeof output === "string") return countTokens(output);
  return countTokens(JSON.stringify(output));
};

/**
 * Shared UIMessage tool-output pruner parameterized by the token counter so
 * server callers can pass exact `safeCountTokens` while client storage
 * compaction uses `estimateTokensFast` with zero `gpt-tokenizer` dependency.
 */
export function pruneToolOutputsWithCounter(
  messages: UIMessage[],
  budget: number,
  minimumSavings: number,
  countTokens: (content: string) => number,
): PruneResult {
  let remainingBudget = budget;
  let prunedCount = 0;
  let tokensSaved = 0;

  // Collect all tool parts newest→oldest with their locations
  const toolEntries: Array<{
    msgIdx: number;
    partIdx: number;
    part: ToolPart;
    tokens: number;
  }> = [];

  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const msg = messages[mi];
    // Walk parts in reverse so newest tool calls within a message come first
    for (let pi = msg.parts.length - 1; pi >= 0; pi--) {
      const part = msg.parts[pi] as ToolPart;
      const toolName = part.type?.startsWith(TOOL_TYPE_PREFIX)
        ? part.type.slice(TOOL_TYPE_PREFIX.length)
        : null;
      if (
        toolName &&
        !PROTECTED_TOOLS.has(toolName) &&
        (part.state === "output-available" || part.state === "output-error") &&
        part.output != null &&
        !isCompactPlaceholderOutput(part.output)
      ) {
        toolEntries.push({
          msgIdx: mi,
          partIdx: pi,
          part,
          tokens: countOutputTokensWith(part.output, countTokens),
        });
      }
    }
  }

  // Nothing to prune
  if (toolEntries.length === 0) {
    return {
      messages,
      prunedCount: 0,
      tokensSaved: 0,
      totalToolOutputTokens: 0,
      toolOutputCount: 0,
      skipReason: "no-tool-outputs",
    };
  }

  const totalToolOutputTokens = toolEntries.reduce((s, e) => s + e.tokens, 0);

  // Determine which entries to prune (beyond budget)
  const toPrune = new Set<string>(); // "msgIdx:partIdx"

  for (const entry of toolEntries) {
    // Budget already exhausted by previous entries — prune this one
    if (remainingBudget <= 0) {
      toPrune.add(`${entry.msgIdx}:${entry.partIdx}`);
      prunedCount++;
      const placeholderTokens = countTokens(buildPlaceholder(entry.part));
      tokensSaved += entry.tokens - placeholderTokens;
      continue;
    }
    // Deduct from budget; if this entry causes overshoot, keep it but
    // subsequent entries will be pruned
    remainingBudget -= entry.tokens;
  }

  if (prunedCount === 0 || tokensSaved < minimumSavings) {
    return {
      messages,
      prunedCount: 0,
      tokensSaved: 0,
      totalToolOutputTokens,
      toolOutputCount: toolEntries.length,
      skipReason: prunedCount === 0 ? "within-budget" : "below-minimum-savings",
    };
  }

  // Build new messages array with pruned parts
  const newMessages: UIMessage[] = messages.map((msg, mi) => {
    // Check if any parts in this message need pruning
    const hasPartsToPrune = msg.parts.some((_, pi) =>
      toPrune.has(`${mi}:${pi}`),
    );
    if (!hasPartsToPrune) return msg;

    const newParts = msg.parts.map((part, pi) => {
      if (!toPrune.has(`${mi}:${pi}`)) return part;

      return withCompactOutput(part as ToolPart) as typeof part;
    });

    return { ...msg, parts: newParts } as typeof msg;
  });

  return {
    messages: newMessages,
    prunedCount,
    tokensSaved,
    totalToolOutputTokens,
    toolOutputCount: toolEntries.length,
    skipReason: null,
  };
}

const stripReportSnapshotsForStorage = (part: ToolPart): ToolPart => {
  // Report bodies belong to Findings, not duplicate private snapshots in chat history.
  // Current-step model output still receives the complete get_report result.
  if (
    part.type === "tool-update_vulnerability_report" &&
    isCompletedToolPart(part)
  ) {
    const input = part.input as Record<string, unknown> | undefined;
    if (
      !Object.keys(input ?? {}).some(
        (key) => key !== "finding_id" && key !== "expected_updated_at",
      )
    )
      return part;
    return {
      ...part,
      input: {
        finding_id: input?.finding_id,
        expected_updated_at: input?.expected_updated_at,
      },
    };
  }
  if (part.type === "tool-get_report" && isCompletedToolPart(part)) {
    const output = part.output as
      { success?: boolean; report?: Record<string, unknown> } | undefined;
    if (
      output?.report &&
      Object.keys(output.report).some(
        (key) =>
          ![
            "finding_id",
            "title",
            "target",
            "endpoint",
            "severity",
            "cvss_score",
            "updated_at",
          ].includes(key),
      )
    ) {
      const {
        finding_id,
        title,
        target,
        endpoint,
        severity,
        cvss_score,
        updated_at,
      } = output.report;
      return {
        ...part,
        output: {
          success: output.success,
          report: {
            finding_id,
            title,
            target,
            endpoint,
            severity,
            cvss_score,
            updated_at,
          },
        },
      };
    }
  }
  return part;
};

const stripBulkyOutputFields = (part: ToolPart): ToolPart => {
  if (!part || typeof part !== "object") return part;
  const output = part.output;
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return part;
  }

  if (
    part.type === "tool-file" ||
    part.type === "tool-file_edit" ||
    part.type === "tool-file_write"
  ) {
    const { originalContent, modifiedContent, ...restOutput } =
      output as Record<string, unknown>;

    if (originalContent !== undefined || modifiedContent !== undefined) {
      return { ...part, output: restOutput };
    }
  }

  if (part.type === "tool-update_note") {
    const { original, modified, ...restOutput } = output as Record<
      string,
      unknown
    >;

    if (original !== undefined || modified !== undefined) {
      return { ...part, output: restOutput };
    }
  }

  if (
    part.type === "tool-run_terminal_cmd" ||
    part.type === "tool-interact_terminal_session" ||
    part.type === "tool-shell"
  ) {
    const outputRecord = output as Record<string, unknown>;
    let changed = false;
    let nextOutput: Record<string, unknown> = outputRecord;

    if (
      "rawSnapshot" in outputRecord &&
      outputRecord.rawSnapshot !== undefined
    ) {
      const { rawSnapshot: _rawSnapshot, ...rest } = nextOutput;
      nextOutput = rest;
      changed = true;
    }

    if (
      nextOutput.result &&
      typeof nextOutput.result === "object" &&
      !Array.isArray(nextOutput.result)
    ) {
      const resultRecord = nextOutput.result as Record<string, unknown>;
      if (
        "rawSnapshot" in resultRecord &&
        resultRecord.rawSnapshot !== undefined
      ) {
        const { rawSnapshot: _nestedRawSnapshot, ...restResult } = resultRecord;
        nextOutput = { ...nextOutput, result: restResult };
        changed = true;
      }
    }

    if (changed) {
      return { ...part, output: nextOutput };
    }
  }

  return part;
};

const compactReasoningParts = (
  parts: UIMessage["parts"],
): UIMessage["parts"] => {
  let remainingReasoningChars = STORAGE_REASONING_CHAR_BUDGET;

  const compacted = parts
    .slice()
    .reverse()
    .map((part) => {
      if (part?.type !== "reasoning") return part;

      const text = typeof part.text === "string" ? part.text : "";
      if (!text.trim()) return null;
      if (remainingReasoningChars <= 0) return null;

      const charLimit = Math.min(
        remainingReasoningChars,
        STORAGE_REASONING_PART_CHAR_LIMIT,
      );
      remainingReasoningChars -= Math.min(text.length, charLimit);

      if (text.length <= charLimit) return part;

      const prefixBudget = Math.min(
        STORAGE_COMPACTED_REASONING_PREFIX.length,
        charLimit,
      );
      const tailBudget = Math.max(0, charLimit - prefixBudget);

      return {
        ...part,
        text: `${STORAGE_COMPACTED_REASONING_PREFIX.slice(
          0,
          prefixBudget,
        )}${tailBudget > 0 ? sliceStorageText(text, text.length - tailBudget) : ""}`,
      };
    })
    .filter((part): part is UIMessage["parts"][number] => part !== null)
    .reverse();

  return compacted;
};

const stripStorageOnlyParts = (parts: UIMessage["parts"]): UIMessage["parts"] =>
  // step-start is a provider serialization boundary, not just UI metadata.
  // Removing it merges every tool call in a saved turn into one request batch.
  parts.filter((part) => part?.type !== "data-summarization");

const compactToolPartsToByteLimit = (
  parts: UIMessage["parts"],
  softLimitBytes: number,
  {
    includeProtectedTools = false,
    estimateSizeBytes = estimateSerializedSizeBytes,
  }: {
    includeProtectedTools?: boolean;
    estimateSizeBytes?: (value: unknown) => number;
  } = {},
): {
  parts: UIMessage["parts"];
  compactedCount: number;
  afterSizeBytes: number;
} => {
  let afterSizeBytes = estimateSizeBytes(parts);
  if (afterSizeBytes <= softLimitBytes) {
    return { parts, compactedCount: 0, afterSizeBytes };
  }

  const isAdditiveJsonEstimator =
    estimateSizeBytes === estimateSerializedSizeBytes;
  let compactedCount = 0;
  let workingParts: UIMessage["parts"] | null = null;

  for (
    let index = 0;
    index < parts.length && afterSizeBytes > softLimitBytes;
    index++
  ) {
    const currentParts = workingParts ?? parts;
    const part = currentParts[index] as ToolPart;
    if (
      !(includeProtectedTools
        ? isCompletedToolPart(part)
        : isCompletedPrunableToolPart(part))
    ) {
      continue;
    }

    const compactedPart = compactToolPartForStorage(part, {
      includeProtectedTools,
    });
    const prevPartBytes = estimateSizeBytes(part);
    const nextPartBytes = estimateSizeBytes(compactedPart);
    if (nextPartBytes >= prevPartBytes) {
      continue;
    }

    if (!workingParts) {
      workingParts = parts.slice();
    }
    workingParts[index] = compactedPart as UIMessage["parts"][number];
    compactedCount++;
    afterSizeBytes = isAdditiveJsonEstimator
      ? afterSizeBytes + nextPartBytes - prevPartBytes
      : estimateSizeBytes(workingParts);
  }

  return {
    parts: workingParts ?? parts,
    compactedCount,
    afterSizeBytes,
  };
};

const compactNonCompletedPartForStorage = (
  part: UIMessage["parts"][number],
): UIMessage["parts"][number] => {
  const toolPart = part as ToolPart;
  if (toolPart.type?.startsWith(TOOL_TYPE_PREFIX)) {
    return {
      ...toolPart,
      // Failed tools can carry their entire result in errorText without an
      // output. Bound it before the prefix eviction can discard file receipts.
      ...(toolPart.state === "output-error" &&
        "errorText" in part &&
        typeof part.errorText === "string" && {
          errorText: truncateStorageString(part.errorText),
        }),
      input: compactToolPartInputForStorage(
        toolPart.type.slice(TOOL_TYPE_PREFIX.length),
        toolPart.input,
      ),
    } as UIMessage["parts"][number];
  }

  if ("data" in part) {
    return {
      ...part,
      data: compactToolInputForStorage(part.data),
    } as UIMessage["parts"][number];
  }

  return part;
};

type TextPart = Extract<
  UIMessage["parts"][number],
  { type: "text" | "reasoning" }
>;

const isTextPart = (part: UIMessage["parts"][number]): part is TextPart =>
  (part.type === "text" || part.type === "reasoning") &&
  typeof part.text === "string";

/** Keeps the longest truncation of a text part that `fits` accepts. */
const truncateTextPartToFit = (
  part: TextPart,
  fits: (candidate: UIMessage["parts"][number]) => boolean,
): UIMessage["parts"][number] | null => {
  const truncatedTo = (length: number) =>
    ({
      ...part,
      text: truncateStorageString(part.text, length),
    }) as UIMessage["parts"][number];
  let best = truncatedTo(0);
  if (!fits(best)) return null;

  let low = 1;
  let high = part.text.length;
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const candidate = truncatedTo(midpoint);
    if (fits(candidate)) {
      best = candidate;
      low = midpoint + 1;
    } else {
      high = midpoint - 1;
    }
  }
  return best;
};

const fitSinglePartToByteLimit = (
  part: UIMessage["parts"][number],
  byteLimit: number,
  estimateSizeBytes: (value: unknown) => number,
): UIMessage["parts"][number] | null => {
  if (isTextPart(part)) {
    return truncateTextPartToFit(
      part,
      (candidate) => estimateSizeBytes([candidate]) <= byteLimit,
    );
  }

  const toolPart = part as ToolPart;
  if (toolPart.type?.startsWith(TOOL_TYPE_PREFIX)) {
    const minimalToolPart = {
      type: toolPart.type,
      toolCallId: toolPart.toolCallId,
      state: toolPart.state,
      input: { __hackeraiStorageTruncated: true },
      ...(isCompletedToolPart(toolPart)
        ? {
            output: compactProtectedToolOutputForStorage(
              toolPart.type.slice(TOOL_TYPE_PREFIX.length),
              toolPart.output,
            ),
          }
        : {}),
    } as UIMessage["parts"][number];
    if (estimateSizeBytes([minimalToolPart]) <= byteLimit) {
      return minimalToolPart;
    }

    return null;
  }

  const minimalPart = { type: part.type } as UIMessage["parts"][number];
  return estimateSizeBytes([minimalPart]) <= byteLimit ? minimalPart : null;
};

const enforceStorageByteLimit = (
  parts: UIMessage["parts"],
  byteLimit: number,
  estimateSizeBytes: (value: unknown) => number,
): {
  parts: UIMessage["parts"];
  compactedCount: number;
  afterSizeBytes: number;
} => {
  const isAdditiveJsonEstimator =
    estimateSizeBytes === estimateSerializedSizeBytes;
  const protectedCompaction = compactToolPartsToByteLimit(parts, byteLimit, {
    includeProtectedTools: true,
    estimateSizeBytes,
  });
  let compactedParts = protectedCompaction.parts;
  let compactedCount = protectedCompaction.compactedCount;
  let afterSizeBytes = protectedCompaction.afterSizeBytes;

  let nonCompletedWorkingParts: UIMessage["parts"] | null = null;
  for (
    let index = 0;
    index < compactedParts.length && afterSizeBytes > byteLimit;
    index++
  ) {
    const currentParts = nonCompletedWorkingParts ?? compactedParts;
    const currentPart = currentParts[index];
    const compactedPart = compactNonCompletedPartForStorage(currentPart);
    if (compactedPart === currentPart) {
      continue;
    }
    const prevPartBytes = estimateSizeBytes(currentPart);
    const nextPartBytes = estimateSizeBytes(compactedPart);
    if (nextPartBytes >= prevPartBytes) {
      continue;
    }

    if (!nonCompletedWorkingParts) {
      nonCompletedWorkingParts = compactedParts.slice();
    }
    nonCompletedWorkingParts[index] = compactedPart;
    compactedCount++;
    afterSizeBytes = isAdditiveJsonEstimator
      ? afterSizeBytes + nextPartBytes - prevPartBytes
      : estimateSizeBytes(nonCompletedWorkingParts);
  }
  if (nonCompletedWorkingParts) {
    compactedParts = nonCompletedWorkingParts;
  }

  // Fit the largest text first. If it cannot make enough space on its own,
  // continue with the next largest part before giving up the receipt.
  let maxTextReduction: number | null = null;
  const fitTextAroundReceipt = (): boolean => {
    const textParts = compactedParts
      .flatMap((part, index) =>
        isTextPart(part) && part.text.length > 0
          ? [{ part, index, sizeBytes: estimateSizeBytes(part) }]
          : [],
      )
      .sort((a, b) => b.sizeBytes - a.sizeBytes);
    const fittedParts = compactedParts.slice();
    let fittedSizeBytes = afterSizeBytes;
    let shortenedCount = 0;

    for (const { part, index, sizeBytes } of textParts) {
      const fittedPart = truncateTextPartToFit(part, (candidate) => {
        if (isAdditiveJsonEstimator) {
          return (
            fittedSizeBytes - sizeBytes + estimateSizeBytes(candidate) <=
            byteLimit
          );
        }
        fittedParts[index] = candidate;
        return estimateSizeBytes(fittedParts) <= byteLimit;
      });
      shortenedCount++;
      if (fittedPart) {
        fittedParts[index] = fittedPart;
        compactedParts = fittedParts;
        compactedCount += shortenedCount;
        afterSizeBytes = isAdditiveJsonEstimator
          ? fittedSizeBytes - sizeBytes + estimateSizeBytes(fittedPart)
          : estimateSizeBytes(compactedParts);
        return true;
      }
      const emptyPart = { ...part, text: "" };
      fittedParts[index] = emptyPart;
      if (isAdditiveJsonEstimator) {
        fittedSizeBytes += estimateSizeBytes(emptyPart) - sizeBytes;
      }
    }

    if (isAdditiveJsonEstimator) {
      maxTextReduction = afterSizeBytes - fittedSizeBytes;
    }
    return false;
  };

  let startIndex = 0;
  while (compactedParts.length - startIndex > 1 && afterSizeBytes > byteLimit) {
    // Inline sandbox links resolve only through stored delivery receipts, so
    // shorten text rather than drop a receipt while that alone meets the cap.
    if (
      collectSandboxDeliveryReceipts([compactedParts[startIndex]]).length > 0 &&
      (maxTextReduction === null ||
        afterSizeBytes - maxTextReduction <= byteLimit)
    ) {
      if (startIndex > 0) {
        compactedParts = compactedParts.slice(startIndex);
        startIndex = 0;
      }
      if (fitTextAroundReceipt()) {
        break;
      }
    }
    const droppedPart = compactedParts[startIndex];
    startIndex++;
    compactedCount++;
    if (isAdditiveJsonEstimator) {
      if (maxTextReduction !== null && isTextPart(droppedPart)) {
        maxTextReduction = null;
      }
      const droppedSerialized = JSON.stringify(droppedPart);
      const droppedBytes =
        droppedSerialized === undefined ? 4 : utf8ByteLength(droppedSerialized);
      afterSizeBytes -= droppedBytes + 1;
    } else {
      compactedParts = compactedParts.slice(startIndex);
      startIndex = 0;
      afterSizeBytes = estimateSizeBytes(compactedParts);
    }
  }
  if (startIndex > 0) {
    compactedParts = compactedParts.slice(startIndex);
  }

  if (compactedParts.length === 1 && afterSizeBytes > byteLimit) {
    const fittedPart = fitSinglePartToByteLimit(
      compactedParts[0],
      byteLimit,
      estimateSizeBytes,
    );
    compactedParts = fittedPart ? [fittedPart] : [];
    compactedCount++;
    afterSizeBytes = estimateSizeBytes(compactedParts);
  }

  return { parts: compactedParts, compactedCount, afterSizeBytes };
};

/**
 * Compacts a single assistant UIMessage before database storage.
 *
 * Convex documents are capped at 1 MiB, so long agent runs can fail when a
 * single assistant message accumulates many tool outputs. This preserves normal
 * messages, then progressively removes UI-only bulk and old tool output detail
 * once the serialized parts payload approaches the document limit.
 */
export function compactMessageForStorage<T extends UIMessage>(
  message: T,
  {
    softLimitBytes = STORAGE_MESSAGE_SOFT_LIMIT_BYTES,
    toolOutputTokenBudget = STORAGE_TOOL_OUTPUT_TOKEN_BUDGET,
    estimateSizeBytes = estimateSerializedSizeBytes,
    countTokens = estimateTokensFast,
  }: {
    softLimitBytes?: number;
    toolOutputTokenBudget?: number;
    /** Use the destination's value encoding when it differs from JSON. */
    estimateSizeBytes?: (value: unknown) => number;
    /** Token estimator for rolling tool-output pruning; defaults to UTF-8 bytes/4. */
    countTokens?: (content: string) => number;
  } = {},
): StorageCompactionResult<T> {
  const beforeSizeBytes = estimateSizeBytes(message.parts);
  let strippedReportSnapshots = false;
  const snapshotParts =
    message.role === "assistant"
      ? message.parts.map((part) => {
          const stripped = stripReportSnapshotsForStorage(part as ToolPart);
          if (stripped !== part) strippedReportSnapshots = true;
          return stripped as UIMessage["parts"][number];
        })
      : message.parts;

  if (
    message.role !== "assistant" ||
    (beforeSizeBytes <= softLimitBytes && !strippedReportSnapshots)
  ) {
    return {
      message,
      compacted: false,
      beforeSizeBytes,
      afterSizeBytes: beforeSizeBytes,
      strippedUiOnlyFields: false,
      prunedCount: 0,
    };
  }

  let strippedUiOnlyFields = strippedReportSnapshots;
  let parts = snapshotParts.map((part) => {
    const stripped =
      beforeSizeBytes > softLimitBytes
        ? stripBulkyOutputFields(part as ToolPart)
        : part;
    if (stripped !== part) strippedUiOnlyFields = true;
    return stripped as UIMessage["parts"][number];
  });

  let afterSizeBytes = estimateSizeBytes(parts);
  let prunedCount = 0;

  if (afterSizeBytes > softLimitBytes) {
    const pruneResult = pruneToolOutputsWithCounter(
      [{ ...message, parts }],
      toolOutputTokenBudget,
      0,
      countTokens,
    );
    parts = pruneResult.messages[0]?.parts ?? parts;
    prunedCount += pruneResult.prunedCount;
    afterSizeBytes = estimateSizeBytes(parts);
  }

  if (afterSizeBytes > softLimitBytes) {
    const pruneResult = pruneToolOutputsWithCounter(
      [{ ...message, parts }],
      0,
      0,
      countTokens,
    );
    parts = pruneResult.messages[0]?.parts ?? parts;
    prunedCount += pruneResult.prunedCount;
    afterSizeBytes = estimateSizeBytes(parts);
  }

  if (afterSizeBytes > softLimitBytes) {
    parts = compactReasoningParts(parts);
    afterSizeBytes = estimateSizeBytes(parts);
  }

  if (afterSizeBytes > softLimitBytes) {
    parts = stripStorageOnlyParts(parts);
    afterSizeBytes = estimateSizeBytes(parts);
  }

  if (afterSizeBytes > softLimitBytes) {
    const byteCompactionResult = compactToolPartsToByteLimit(
      parts,
      softLimitBytes,
      { estimateSizeBytes },
    );
    parts = byteCompactionResult.parts;
    prunedCount += byteCompactionResult.compactedCount;
    afterSizeBytes = byteCompactionResult.afterSizeBytes;
  }

  if (afterSizeBytes > softLimitBytes) {
    const omittedPart = USER_WORDS_OMITTED_PART as UIMessage["parts"][number];
    const userWordsCount = parts.filter(isUserWordsPart).length;
    const hardLimitResult = enforceStorageByteLimit(
      parts,
      userWordsCount > 0
        ? softLimitBytes - estimateSizeBytes([omittedPart])
        : softLimitBytes,
      estimateSizeBytes,
    );
    parts = hardLimitResult.parts;
    prunedCount += hardLimitResult.compactedCount;
    afterSizeBytes = hardLimitResult.afterSizeBytes;
    if (parts.filter(isUserWordsPart).length < userWordsCount) {
      parts = [omittedPart, ...parts];
      afterSizeBytes = estimateSizeBytes(parts);
    }
  }

  const compacted =
    strippedUiOnlyFields || prunedCount > 0 || afterSizeBytes < beforeSizeBytes;

  return {
    message: compacted ? ({ ...message, parts } as T) : message,
    compacted,
    beforeSizeBytes,
    afterSizeBytes,
    strippedUiOnlyFields,
    prunedCount,
  };
}

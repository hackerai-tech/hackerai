import {
  SidebarContent,
  SidebarFile,
  SidebarTerminal,
  WebSearchResult,
} from "@/types/chat";
import {
  buildNotesSidebarContent,
  NOTES_TOOL_NAMES,
  type NotesToolName,
} from "@/app/components/tools/notes-tool-utils";
import {
  formatSendInput,
  getTerminalExecutionPhase,
  getShellExitCode,
  isInteractiveShellAction,
  stripAgentOnlyTerminalGuidance,
  type ShellToolInput,
} from "@/app/components/tools/shell-tool-utils";
import {
  createFindingFailureContent,
  createReportToolFailureContent,
  createToolInputErrorContent,
  isToolInputValidationError,
} from "@/lib/chat/tool-error-display";
import { isInterruptedToolError } from "@/lib/chat/tool-abort-utils";
import { getWebToolFailure } from "@/lib/chat/web-tool-failure";
import { parseAgentAutoReviewLifecycle } from "@/types";
import { extractFileReadContent } from "@/lib/utils/file-read-content";
import {
  buildBrowserHandoffSidebarContent,
  buildProtectedBrowserSidebarContent,
} from "@/lib/utils/protected-browser-display";

interface MessagePart {
  type: string;
  toolCallId?: string;
  input?: any;
  output?: any;
  state?: string;
  [key: string]: any;
}

export interface Message {
  role: string;
  parts?: MessagePart[];
  [key: string]: any;
}

// Tool types that intentionally render during input-streaming for progressive UI
// (e.g. file write/append showing content as the LLM generates it). All other
// tool types are held back until input-available — see the gate inside the
// per-part forEach below.
const STREAMS_DURING_INPUT = new Set<string>([
  "tool-file",
  "tool-file_edit",
  "tool-file_write",
]);

/**
 * Live terminal text: the command, then the brief, then the caller's label.
 * The source records which field was chosen; a label carries none.
 */
const terminalCommandText = (
  input: Pick<ShellToolInput, "command" | "brief">,
  interactive: boolean,
  label: string,
): Pick<SidebarTerminal, "command" | "commandSource"> =>
  input.command
    ? { command: input.command, commandSource: "command" }
    : input.brief
      ? {
          command: input.brief,
          commandSource: interactive ? "interactive_brief" : "brief",
        }
      : { command: label };

const getWebSearchQuery = (input: unknown): string => {
  if (!input || typeof input !== "object") return "";
  const { queries, query } = input as {
    queries?: unknown;
    query?: unknown;
  };
  if (Array.isArray(queries)) return queries.join(", ");
  if (typeof queries === "string") return queries;
  return typeof query === "string" ? query : "";
};

/**
 * Extract sidebar content from a single message. Exported for incremental processing
 * (e.g. only reprocess the last message during streaming).
 *
 * `isRunActive` is whether the run that owns this message is still going. When
 * it is known to be false, terminal calls that never received a result are
 * interrupted rather than executing. Leave it undefined when run state is unknown.
 */
type CachedSidebarExtraction = {
  parts: Message["parts"];
  partsLength: number;
  lastPart: unknown;
  result: SidebarContent[];
};

const settledSidebarContentCache = new WeakMap<
  Message,
  CachedSidebarExtraction
>();
const unknownRunSidebarContentCache = new WeakMap<
  Message,
  CachedSidebarExtraction
>();

export function extractSidebarContentFromMessage(
  message: Message,
  isRunActive?: boolean,
): SidebarContent[] {
  return extractSidebarContentFromMessageInternal(message, isRunActive, false);
}

function extractSidebarContentFromMessageInternal(
  message: Message,
  isRunActive: boolean | undefined,
  allowUnknownRunCache: boolean,
): SidebarContent[] {
  if (message.role !== "assistant" || !message.parts) return [];

  const cache =
    isRunActive === false
      ? settledSidebarContentCache
      : isRunActive === undefined && allowUnknownRunCache
        ? unknownRunSidebarContentCache
        : null;
  const parts = message.parts;
  const partsLength = parts.length;
  const lastPart = partsLength > 0 ? parts[partsLength - 1] : undefined;
  if (cache) {
    const cached = cache.get(message);
    if (
      cached &&
      cached.parts === parts &&
      cached.partsLength === partsLength &&
      cached.lastPart === lastPart
    ) {
      return cached.result;
    }
  }

  const contentList: SidebarContent[] = [];

  // Collect terminal output from data-terminal parts (for streaming)
  const terminalChunksMap = new Map<string, string[]>();
  const autoReviewStatusByToolCallId = new Map<
    string,
    NonNullable<ReturnType<typeof parseAgentAutoReviewLifecycle>>["status"]
  >();
  // Collect diff data from data-diff parts (for search_replace UI-only diff display)
  const diffDataMap = new Map<
    string,
    { originalContent: string; modifiedContent: string }
  >();
  // Index first data-subagent-lifecycle per parent tool call once (O(P)) instead
  // of scanning message.parts per subagent tool call (O(P^2)).
  const subagentLifecycleMap = new Map<string, any>();

  parts.forEach((part) => {
    if (part.type === "data-terminal" && part.data?.toolCallId) {
      const toolCallId = part.data.toolCallId;
      const terminalOutput = part.data?.terminal || "";
      let chunks = terminalChunksMap.get(toolCallId);
      if (!chunks) {
        chunks = [];
        terminalChunksMap.set(toolCallId, chunks);
      }
      if (terminalOutput) {
        chunks.push(terminalOutput);
      }
    }
    if (part.type === "data-agent-auto-review-lifecycle") {
      const lifecycle = parseAgentAutoReviewLifecycle(part.data);
      if (lifecycle) {
        autoReviewStatusByToolCallId.set(
          lifecycle.toolCallId,
          lifecycle.status,
        );
      }
    }
    if (part.type === "data-diff" && part.data?.toolCallId) {
      const toolCallId = part.data.toolCallId;
      diffDataMap.set(toolCallId, {
        originalContent: part.data.originalContent || "",
        modifiedContent: part.data.modifiedContent || "",
      });
    }
    if (
      part.type === "data-subagent-lifecycle" &&
      part.data?.parent_tool_call_id &&
      !subagentLifecycleMap.has(part.data.parent_tool_call_id)
    ) {
      subagentLifecycleMap.set(part.data.parent_tool_call_id, part);
    }
  });

  // Lazily join data-terminal chunks only for tool calls whose rendering branch
  // actually reads streaming output (completed non-interactive calls already
  // have final output or sessionSnapshot).
  const terminalDataCache = new Map<string, string>();
  const getStreamingOutput = (toolCallId: string): string => {
    if (!toolCallId) return "";
    const cached = terminalDataCache.get(toolCallId);
    if (cached !== undefined) return cached;
    const chunks = terminalChunksMap.get(toolCallId);
    const joined = chunks && chunks.length > 0 ? chunks.join("") : "";
    terminalDataCache.set(toolCallId, joined);
    return joined;
  };

  message.parts.forEach((part) => {
    // Hold tool entries back until the LLM finishes generating tool input.
    // The AI SDK populates `part.input` from partial JSON during input-streaming,
    // which would otherwise push entries into contentList and trigger sidebar
    // auto-follow mid-stream. Tools listed in STREAMS_DURING_INPUT opt out for
    // progressive UI (e.g. file write/append showing content as it's generated).
    if (
      part.state === "input-streaming" &&
      typeof part.type === "string" &&
      part.type.startsWith("tool-") &&
      !STREAMS_DURING_INPUT.has(part.type)
    ) {
      return;
    }

    const validationToolType =
      typeof part.type === "string" && part.type.startsWith("tool-")
        ? part.type
        : part.type === "dynamic-tool" && typeof part.toolName === "string"
          ? `tool-${part.toolName}`
          : null;

    if (
      validationToolType &&
      part.state === "output-error" &&
      isToolInputValidationError(part.errorText)
    ) {
      contentList.push(
        createToolInputErrorContent({
          toolType: validationToolType,
          toolCallId: part.toolCallId || "",
          errorText: part.errorText,
        }),
      );
      return;
    }

    if (
      (part.type === "tool-delegate_task" ||
        part.type === "tool-create_agent" ||
        part.type === "tool-continue_agent" ||
        part.type === "tool-send_message_to_agent" ||
        part.type === "tool-wait_for_agents") &&
      part.toolCallId &&
      typeof message.id === "string"
    ) {
      const lifecycle = subagentLifecycleMap.get(part.toolCallId) as any;
      const selectedSubagentId =
        lifecycle?.data?.subagent_id ??
        part.output?.agent_id ??
        part.output?.target_agent_id ??
        part.input?.target_agent_id;
      contentList.push({
        kind: "subagents",
        parentMessageId: lifecycle?.data?.parent_message_id ?? message.id,
        toolCallId: part.toolCallId,
        ...(part.type !== "tool-create_agent" &&
        part.type !== "tool-delegate_task" &&
        selectedSubagentId
          ? { selectedSubagentId }
          : {}),
      });
      return;
    }

    // Terminal
    if (
      (part.type === "tool-run_terminal_cmd" ||
        part.type === "tool-interact_terminal_session") &&
      part.input
    ) {
      const action = part.input.action || "exec";
      const executionPhase = getTerminalExecutionPhase({
        toolState: part.state,
        errorText: part.errorText,
        autoReviewStatus: autoReviewStatusByToolCallId.get(
          part.toolCallId || "",
        ),
        isRunActive,
      });
      const isInteractive =
        isInteractiveShellAction(action) || !!part.input.interactive;
      // For action=send, format each token through formatSendInput (same
      // helper the main UI uses) so raw control bytes / escape sequences
      // render as readable tmux names and trailing newlines collapse to
      // "Enter", never landing verbatim in the sidebar label.
      const sendInput = part.input.input;
      const sendDisplay =
        action === "send" && sendInput
          ? Array.isArray(sendInput)
            ? sendInput.map((t) => formatSendInput(t)).join(" ")
            : formatSendInput(sendInput)
          : "";
      // Text and its diagnostic source are chosen together; formatted send
      // input and action labels carry no source.
      const { command, commandSource } = terminalCommandText(
        part.input,
        isInteractiveShellAction(action),
        sendDisplay || (action === "wait" ? "" : action),
      );

      // Get streaming output from data-terminal parts only if needed
      const readStreamingOutput = () =>
        getStreamingOutput(part.toolCallId || "");

      // Extract output from result object (handles both new and legacy formats)
      const result = part.output?.result;
      let output = "";

      if (result) {
        // New format: result.output
        if (typeof result.output === "string") {
          output = result.output;
        }
        // Legacy format: result.stdout + result.stderr
        else if (result.stdout !== undefined || result.stderr !== undefined) {
          output = (result.stdout || "") + (result.stderr || "");
        }
        // If result is a string directly (fallback)
        else if (typeof result === "string") {
          output = result;
        }
      }

      // sessionSnapshot is cleaned via xterm headless - prefer it when available.
      // For streaming, show live output for responsiveness.
      const sessionSnapshot = result?.sessionSnapshot || "";
      // Surface tool-level errors as the displayed output so e.g. action=view
      // on a killed session shows "Session ... not found." in the sidebar
      // instead of an empty panel — same pattern as `getShellOutput`.
      const resultError = typeof result?.error === "string" ? result.error : "";
      const finalOutput =
        // Prefer cleaned sessionSnapshot when available (works for all action types)
        sessionSnapshot ||
        // For interactive actions, prefer live streaming output
        (isInteractive ? readStreamingOutput() : null) ||
        // Fallback chain
        output ||
        readStreamingOutput() ||
        part.output?.output ||
        resultError ||
        "";

      // Only feed rawBytes (→ xterm renderer) for interactive PTY contexts.
      // Plain non-interactive exec output is line-oriented; the shiki ANSI
      // renderer handles it without dragging in xterm.js.
      const rawSnapshot = result?.rawSnapshot || "";
      const isComplete = part.state === "output-available";
      const effectiveRawBytes = isInteractive
        ? isComplete
          ? rawSnapshot ||
            (sessionSnapshot ? undefined : readStreamingOutput() || undefined)
          : readStreamingOutput() || rawSnapshot || undefined
        : undefined;
      contentList.push({
        command,
        ...(commandSource && { commandSource }),
        output: stripAgentOnlyTerminalGuidance(finalOutput),
        isExecuting: executionPhase === "executing",
        executionPhase,
        exitCode: isComplete ? getShellExitCode(part.output) : undefined,
        isBackground: part.input.is_background,
        toolCallId: part.toolCallId || "",
        rawBytes: effectiveRawBytes,
        ...(isInteractive
          ? {
              shellAction: action,
              pid: part.input.pid ?? part.output?.result?.pid,
              session: part.input.session ?? part.output?.result?.session,
              input: part.input.input,
            }
          : {}),
      });
    }

    if (part.type === "tool-protected_browser" && part.input) {
      const browserContent = buildProtectedBrowserSidebarContent(
        part,
        isRunActive,
      );
      if (browserContent) {
        contentList.push(browserContent);
      }
      return;
    }

    if (part.type === "tool-browser_handoff") {
      const handoffContent = buildBrowserHandoffSidebarContent(
        part,
        isRunActive,
      );
      if (handoffContent) {
        contentList.push(handoffContent);
      }
      return;
    }

    // Shell tool (new interactive PTY-based shell)
    if (part.type === "tool-shell" && part.input) {
      const { command, commandSource } = terminalCommandText(
        part.input,
        isInteractiveShellAction(part.input.action),
        "",
      );
      const executionPhase = getTerminalExecutionPhase({
        toolState: part.state,
        errorText: part.errorText,
        autoReviewStatus: autoReviewStatusByToolCallId.get(
          part.toolCallId || "",
        ),
        isRunActive,
      });

      // Skip if no command/brief available yet
      if (!command) return;

      // Get streaming output from data-terminal parts only if needed
      const readStreamingOutput = () =>
        getStreamingOutput(part.toolCallId || "");

      // Shell tool returns { output: string } directly (not nested in result)
      const directOutput =
        typeof part.output?.output === "string" ? part.output.output : "";

      const finalOutput = directOutput || readStreamingOutput() || "";

      // Only feed rawBytes (→ xterm renderer) for interactive PTY actions.
      // Plain `exec` output is line-oriented and renders fine via shiki.
      const isInteractiveShellPart = isInteractiveShellAction(
        part.input.action,
      );
      const rawSnapshot = part.output?.rawSnapshot || "";
      const isComplete = part.state === "output-available";
      const effectiveRawBytes = isInteractiveShellPart
        ? isComplete && rawSnapshot
          ? rawSnapshot
          : readStreamingOutput() || rawSnapshot || undefined
        : undefined;

      contentList.push({
        command,
        ...(commandSource && { commandSource }),
        output: stripAgentOnlyTerminalGuidance(finalOutput),
        isExecuting: executionPhase === "executing",
        executionPhase,
        exitCode: isComplete ? getShellExitCode(part.output) : undefined,
        isBackground: false,
        toolCallId: part.toolCallId || "",
        shellAction: part.input.action,
        pid: part.input.pid ?? part.output?.pid,
        session: part.input.session ?? part.output?.session,
        input: part.input.input,
        rawBytes: effectiveRawBytes,
      });
    }

    // HTTP Request
    if (part.type === "tool-http_request" && part.input?.url) {
      const method = part.input.method || "GET";
      const url = part.input.url;
      const command = `${method} ${url}`;

      // Extract output from result
      let output = "";
      if (part.output) {
        output = part.output.output || part.output.error || "";
      }

      const finalOutput =
        output || getStreamingOutput(part.toolCallId || "") || "";
      const executionPhase = getTerminalExecutionPhase({
        toolState: part.state,
        autoReviewStatus: autoReviewStatusByToolCallId.get(
          part.toolCallId || "",
        ),
      });

      contentList.push({
        command,
        output: finalOutput,
        isExecuting: executionPhase === "executing",
        executionPhase,
        isBackground: false,
        toolCallId: part.toolCallId || "",
      });
    }

    // Web Search - extract at input-available for auto-follow, and output-available for results
    if (part.type === "tool-web_search" && part.state === "input-available") {
      const query = getWebSearchQuery(part.input);
      if (query) {
        contentList.push({
          query,
          results: [],
          isSearching: true,
          toolCallId: part.toolCallId || "",
        });
      }
    }

    if (part.type === "tool-web_search" && part.state === "output-available") {
      const query = getWebSearchQuery(part.input);

      let results: WebSearchResult[] = [];
      if (part.output) {
        // Handle both formats: output as array directly, or output.result as array
        const rawResults = Array.isArray(part.output)
          ? part.output
          : part.output.result;
        if (Array.isArray(rawResults)) {
          results = rawResults.map((r: WebSearchResult) => ({
            title: r.title || "",
            url: r.url || "",
            content: r.content || "",
            date: r.date || null,
            lastUpdated: r.lastUpdated || null,
          }));
        }
      }

      contentList.push({
        query,
        results,
        isSearching: false,
        failure: getWebToolFailure(part.output),
        toolCallId: part.toolCallId || "",
      });
    }

    // File tool streaming - extract during input-streaming/input-available
    // so sidebar auto-follow works for file operations (like terminals)
    if (
      (part.type === "tool-file" ||
        part.type === "tool-file_edit" ||
        part.type === "tool-file_write") &&
      (part.state === "input-streaming" || part.state === "input-available")
    ) {
      const fileInput = part.input;
      if (fileInput?.path) {
        const fileAction =
          (fileInput.action as string | undefined) ??
          (part.type === "tool-file_edit" ? "edit" : undefined);
        if (fileAction === "write" || fileAction === "append") {
          contentList.push({
            path: fileInput.path,
            content: fileInput.text || "",
            action: fileAction === "write" ? "creating" : "appending",
            toolCallId: part.toolCallId || "",
            isExecuting: true,
          });
        } else if (
          part.state === "input-available" &&
          (fileAction === "view" ||
            fileAction === "read" ||
            fileAction === "edit")
        ) {
          const range =
            fileAction === "read" && fileInput.range
              ? {
                  start: fileInput.range[0],
                  end:
                    fileInput.range[1] === -1 ? undefined : fileInput.range[1],
                }
              : undefined;
          contentList.push({
            path: fileInput.path,
            content: "",
            range,
            action:
              fileAction === "view"
                ? "viewing"
                : fileAction === "read"
                  ? "reading"
                  : "editing",
            toolCallId: part.toolCallId || "",
            isExecuting: true,
          });
        }
      }
    }

    // File Operations - extract at input-available for early auto-follow
    if (
      (part.type === "tool-read_file" ||
        part.type === "tool-search_replace" ||
        part.type === "tool-multi_edit") &&
      part.state === "input-available"
    ) {
      const fileInput = part.input;
      const filePath =
        fileInput?.file_path || fileInput?.path || fileInput?.target_file || "";
      if (filePath) {
        const action: SidebarFile["action"] =
          part.type === "tool-read_file" ? "reading" : "editing";
        let range = undefined;
        if (
          part.type === "tool-read_file" &&
          fileInput.offset &&
          fileInput.limit
        ) {
          range = {
            start: fileInput.offset,
            end: fileInput.offset + fileInput.limit - 1,
          };
        }
        contentList.push({
          path: filePath,
          content: "",
          range,
          action,
          toolCallId: part.toolCallId || "",
          isExecuting: true,
        });
      }
    }

    // File Operations - extract when output is available with full content
    if (
      (part.type === "tool-read_file" ||
        part.type === "tool-write_file" ||
        part.type === "tool-search_replace" ||
        part.type === "tool-multi_edit" ||
        part.type === "tool-file" ||
        part.type === "tool-file_edit" ||
        part.type === "tool-file_write") &&
      part.state === "output-available"
    ) {
      const fileInput = part.input;
      if (!fileInput) return;

      const filePath =
        fileInput.file_path || fileInput.path || fileInput.target_file || "";
      if (!filePath) return;

      let action: SidebarFile["action"] = "reading";
      let content = "";
      let range = undefined;
      let originalContent: string | undefined;
      let modifiedContent: string | undefined;

      if (
        part.type === "tool-file" ||
        part.type === "tool-file_edit" ||
        part.type === "tool-file_write"
      ) {
        // New unified file tool
        const fileAction =
          (fileInput.action as string | undefined) ??
          (part.type === "tool-file_edit" ? "edit" : undefined);
        const actionMap: Record<string, SidebarFile["action"]> = {
          view: "viewing",
          read: "reading",
          write: "writing",
          append: "appending",
          edit: "editing",
        };
        action = (fileAction ? actionMap[fileAction] : undefined) || "reading";

        if (fileAction === "view") {
          const output = part.output;
          if (typeof output === "object" && output !== null) {
            content =
              typeof output.content === "string"
                ? output.content
                : "Viewed multimodal file.";
          }
        } else if (fileAction === "read") {
          content = extractFileReadContent(part.output) ?? "";

          if (fileInput.range) {
            const [start, end] = fileInput.range;
            range = {
              start,
              end: end === -1 ? undefined : end,
            };
          }
        } else if (fileAction === "write") {
          content = fileInput.text || "";
        } else if (fileAction === "append") {
          // Output is now an object with originalContent (modifiedContent computed from input.text)
          const output = part.output;
          const appendedText = fileInput.text || "";

          if (
            typeof output === "object" &&
            output !== null &&
            "originalContent" in output
          ) {
            // New format: object with originalContent, compute modifiedContent (no auto newline)
            originalContent = output.originalContent as string;
            const computedModified = originalContent + appendedText;
            modifiedContent = computedModified;
            content = computedModified;
          } else {
            // Fallback: no original content, just show appended text
            originalContent = "";
            modifiedContent = appendedText;
            content = appendedText;
          }
        } else if (fileAction === "edit") {
          // Output is now an object with originalContent and modifiedContent
          const output = part.output;

          if (
            typeof output === "object" &&
            output !== null &&
            "originalContent" in output &&
            "modifiedContent" in output
          ) {
            // New format: object with diff data
            originalContent = output.originalContent as string;
            modifiedContent = output.modifiedContent as string;
            content = modifiedContent || "";
          } else if (typeof output === "string") {
            // Fallback: old string format
            const lines = output.split("\n");
            const contentLines = lines
              .slice(2)
              .map((line: string) => line.replace(/^\d+\t/, ""));
            content = contentLines.join("\n");
          }
        }
      } else if (part.type === "tool-read_file") {
        action = "reading";
        // Extract result - handle both string and object formats
        const result = part.output?.result;
        let rawContent = "";

        if (typeof result === "string") {
          rawContent = result;
        } else if (result && typeof result === "object") {
          // If result is an object, try to extract content
          rawContent = result.content || result.text || result.result || "";
        }

        // Clean line numbers from read output (only if we have content)
        if (rawContent) {
          content = rawContent.replace(/^\s*\d+\|/gm, "");
        }

        if (fileInput.offset && fileInput.limit) {
          range = {
            start: fileInput.offset,
            end: fileInput.offset + fileInput.limit - 1,
          };
        }
      } else if (part.type === "tool-write_file") {
        action = "writing";
        content = fileInput.contents || fileInput.content || "";
      } else if (
        part.type === "tool-search_replace" ||
        part.type === "tool-multi_edit"
      ) {
        action = "editing";
        // Extract result - handle both string and object formats
        const result = part.output?.result;
        if (typeof result === "string") {
          content = result;
        } else if (result && typeof result === "object") {
          content = result.content || result.text || result.result || "";
        } else {
          content = "";
        }
      }

      // For search_replace, try to get diff data from data-diff parts (not persisted across reloads)
      if (part.type === "tool-search_replace" && part.toolCallId) {
        const streamedDiff = diffDataMap.get(part.toolCallId);
        if (streamedDiff) {
          originalContent = streamedDiff.originalContent;
          modifiedContent = streamedDiff.modifiedContent;
        }
      }

      contentList.push({
        path: filePath,
        content: modifiedContent || content,
        range,
        action,
        toolCallId: part.toolCallId || "",
        originalContent,
        modifiedContent,
        mediaType:
          part.type === "tool-file" &&
          typeof part.output === "object" &&
          part.output !== null &&
          typeof part.output.mediaType === "string"
            ? part.output.mediaType
            : undefined,
        sizeBytes:
          part.type === "tool-file" &&
          typeof part.output === "object" &&
          part.output !== null &&
          typeof part.output.sizeBytes === "number"
            ? part.output.sizeBytes
            : undefined,
        kind:
          part.type === "tool-file" &&
          typeof part.output === "object" &&
          part.output !== null &&
          (part.output.kind === "image" || part.output.kind === "pdf")
            ? part.output.kind
            : undefined,
        filename:
          part.type === "tool-file" &&
          typeof part.output === "object" &&
          part.output !== null &&
          typeof part.output.filename === "string"
            ? part.output.filename
            : undefined,
        previewFiles:
          part.type === "tool-file" &&
          typeof part.output === "object" &&
          part.output !== null &&
          Array.isArray(part.output.previewFiles)
            ? part.output.previewFiles
            : undefined,
        renderedPages:
          part.type === "tool-file" &&
          typeof part.output === "object" &&
          part.output !== null &&
          Array.isArray(part.output.renderedPages)
            ? part.output.renderedPages
            : undefined,
        renderedPageLimit:
          part.type === "tool-file" &&
          typeof part.output === "object" &&
          part.output !== null &&
          typeof part.output.renderedPageLimit === "number"
            ? part.output.renderedPageLimit
            : undefined,
        truncatedPages:
          part.type === "tool-file" &&
          typeof part.output === "object" &&
          part.output !== null &&
          typeof part.output.truncatedPages === "boolean"
            ? part.output.truncatedPages
            : undefined,
        pageCount:
          part.type === "tool-file" &&
          typeof part.output === "object" &&
          part.output !== null &&
          typeof part.output.pageCount === "number"
            ? part.output.pageCount
            : undefined,
        previewError:
          part.type === "tool-file" &&
          typeof part.output === "object" &&
          part.output !== null &&
          typeof part.output.previewError === "string"
            ? part.output.previewError
            : undefined,
        isExecuting: false,
      });
    }

    // Shared files (get_terminal_files)
    if (part.type === "tool-get_terminal_files") {
      const requestedPaths: string[] = part.input?.files || [];

      // Seed from persisted message.fileDetails so sidebar shows files after reload
      const persistedFiles = (message.fileDetails as any[] | undefined) || [];
      const files = persistedFiles.map((f: any) => ({
        name: f.name || "",
        mediaType: f.mediaType,
        fileId: f.fileId,
        s3Key: f.s3Key,
        sizeBytes: typeof f.sizeBytes === "number" ? f.sizeBytes : undefined,
      }));

      contentList.push({
        files,
        requestedPaths,
        isExecuting:
          part.state === "input-available" || part.state === "input-streaming",
        toolCallId: part.toolCallId || "",
      });
    }

    // Proxy tools
    const proxyToolTypes = [
      "tool-list_requests",
      "tool-view_request",
      "tool-send_request",
      "tool-scope_rules",
      "tool-list_sitemap",
      "tool-view_sitemap_entry",
    ];

    if (proxyToolTypes.includes(part.type)) {
      const toolName = part.type.replace("tool-", "");
      const proxyInput = part.input || {};
      const cmdParts: string[] = [toolName];
      if (proxyInput.request_id) cmdParts.push(`id:${proxyInput.request_id}`);
      if (proxyInput.method && proxyInput.url)
        cmdParts.push(`${proxyInput.method} ${proxyInput.url}`);
      if (proxyInput.httpql_filter)
        cmdParts.push(`filter:"${proxyInput.httpql_filter}"`);
      if (proxyInput.action) cmdParts.push(proxyInput.action);
      if (proxyInput.entry_id) cmdParts.push(`entry:${proxyInput.entry_id}`);
      const command = cmdParts.join(" ");

      let output = "";
      if (part.errorText) {
        output = `Error: ${part.errorText}`;
      } else if (part.output?.result?.error) {
        output = `Error: ${part.output.result.error}`;
      } else if (part.output?.result) {
        try {
          output = JSON.stringify(part.output.result, null, 2);
        } catch {
          output = String(part.output.result);
        }
      }

      contentList.push({
        proxyAction: toolName,
        command,
        output,
        isExecuting:
          part.state === "input-available" || part.state === "running",
        toolCallId: part.toolCallId || "",
      });
    }

    // Notes tools
    const notesToolName = part.type.replace("tool-", "") as NotesToolName;
    if (
      part.type.startsWith("tool-") &&
      NOTES_TOOL_NAMES.includes(notesToolName)
    ) {
      contentList.push(
        buildNotesSidebarContent({
          toolName: notesToolName,
          input: part.input || {},
          output: part.output,
          state: part.state,
          errorText: part.errorText,
          toolCallId: part.toolCallId,
        }),
      );
    }

    if (
      [
        "tool-list_reports",
        "tool-get_report",
        "tool-update_vulnerability_report",
      ].includes(part.type) &&
      (part.state === "output-available" || part.state === "output-error")
    ) {
      const operation =
        part.type === "tool-list_reports"
          ? "list"
          : part.type === "tool-get_report"
            ? "get"
            : "update";
      const result = part.output?.result ?? part.output;
      const report = operation === "get" ? result?.report : result;
      if (part.state === "output-available" && result?.success === true) {
        if (operation === "list") return;
        if (
          typeof report?.finding_id === "string" &&
          report.finding_id &&
          typeof report.title === "string" &&
          report.title &&
          typeof report.target === "string" &&
          report.target &&
          typeof report.severity === "string" &&
          report.severity &&
          typeof report.cvss_score === "number"
        ) {
          contentList.push({
            findingId: report.finding_id,
            title: report.title,
            target: report.target,
            endpoint: report.endpoint,
            severity: report.severity,
            cvssScore: report.cvss_score,
            isExecuting: false,
            toolCallId: part.toolCallId || "",
          });
          return;
        }
      }
      contentList.push(
        createReportToolFailureContent({
          toolCallId: part.toolCallId || "",
          operation,
          reason: isInterruptedToolError(part.errorText)
            ? "interrupted"
            : result?.validation_kind === "evidence"
              ? "evidence"
              : result?.error,
        }),
      );
      return;
    }

    if (
      part.type === "tool-create_vulnerability_report" &&
      (part.state === "output-available" || part.state === "output-error")
    ) {
      const result = part.output?.result ?? part.output;
      if (
        part.state === "output-available" &&
        result?.success === true &&
        typeof result.finding_id === "string" &&
        result.finding_id &&
        typeof result.title === "string" &&
        result.title &&
        typeof result.target === "string" &&
        result.target &&
        typeof result.severity === "string" &&
        result.severity &&
        typeof result.cvss_score === "number"
      ) {
        contentList.push({
          findingId: result.finding_id,
          title: result.title,
          target: result.target,
          endpoint: result.endpoint,
          severity: result.severity,
          cvssScore: result.cvss_score,
          isExecuting: false,
          toolCallId: part.toolCallId || "",
        });
      } else if (!(
        result?.success === false &&
        result.error === "duplicate" &&
        part.state === "output-available"
      )) {
        contentList.push(
          createFindingFailureContent({
            toolCallId: part.toolCallId || "",
            reason:
              part.state === "output-error"
                ? isInterruptedToolError(part.errorText)
                  ? "interrupted"
                  : "general"
                : result?.success === false
                  ? result.error === "validation" ||
                    result.error === "chat_not_found"
                    ? result.error
                    : "general"
                  : "invalid_result",
          }),
        );
      }
    }
  });

  if (cache) {
    cache.set(message, {
      parts,
      partsLength,
      lastPart,
      result: contentList,
    });
  }

  return contentList;
}

/**
 * Only the last message can belong to an active run, so earlier messages are
 * treated as ended whenever run state is known.
 */
export function extractAllSidebarContent(
  messages: Message[],
  isRunActive?: boolean,
): SidebarContent[] {
  return messages.flatMap((message, index) => {
    const isLastMessage = index === messages.length - 1;
    return extractSidebarContentFromMessageInternal(
      message,
      isRunActive === undefined ? undefined : isRunActive && isLastMessage,
      !isLastMessage,
    );
  });
}

const getToolCallId = (content: SidebarContent): string | undefined =>
  "toolCallId" in content && content.toolCallId
    ? content.toolCallId
    : undefined;

export const isSameSidebarContent = (
  left: SidebarContent,
  right: SidebarContent,
): boolean => {
  const leftToolCallId = getToolCallId(left);
  const rightToolCallId = getToolCallId(right);

  if (leftToolCallId && rightToolCallId) {
    return leftToolCallId === rightToolCallId;
  }

  // Findings opened outside a tool receipt can lack a tool-call selection.
  if ("findingId" in left && "findingId" in right) {
    return left.findingId === right.findingId;
  }

  if (leftToolCallId || rightToolCallId) return false;

  return (
    "path" in left &&
    "path" in right &&
    left.path === right.path &&
    left.action === right.action
  );
};

/**
 * Keeps an open tool sidebar aligned with the messages left after regeneration.
 * If the selected tool was removed, the latest surviving tool is the closest
 * previous execution in the transcript.
 */
export function reconcileSidebarContentAfterRegeneration(
  messages: Message[],
  sidebarContent: SidebarContent,
): SidebarContent | null {
  const remainingContent = extractAllSidebarContent(messages);
  const selectionStillExists = remainingContent.some((content) =>
    isSameSidebarContent(
      content,
      sidebarContent.origin?.returnContent ?? sidebarContent,
    ),
  );

  if (selectionStillExists) return sidebarContent;
  return remainingContent[remainingContent.length - 1] ?? null;
}

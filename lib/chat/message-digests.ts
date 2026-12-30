import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";

/** Exact digest: any change to the serialized value changes it. */
export function jsonDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const canonicalSourceJson = (input: unknown): string =>
  JSON.stringify(input, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );

// Terminal adapters serialize structural results into text, sometimes after a
// process-status line. Convex reorders that JSON when rebuilding UI history.
// Match its values without ever canonicalizing stdout strings.
function canonicalTerminalOutput(toolName: string, text: string): string {
  if (!["run_terminal_cmd", "interact_terminal_session"].includes(toolName))
    return text;
  const boundary = text.startsWith("Process ") ? text.indexOf("\n") + 1 : 0;
  try {
    const value: unknown = JSON.parse(text.slice(boundary));
    if (!value || typeof value !== "object") return text;
    return text.slice(0, boundary) + canonicalSourceJson(value);
  } catch {
    return text;
  }
}

// Ignore display/provider metadata and reasoning, which persisted UI history
// intentionally strips. These digests only identify a message.
export function sourceMessageDigests(messages: ModelMessage[]): string[] {
  return messages.flatMap((message) => {
    const content =
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : message.content
            .filter((part) => part.type !== "reasoning")
            .map((part) => {
              const { providerOptions: _options, ...rest } =
                part as typeof part & { providerOptions?: unknown };
              if (rest.type === "tool-result" && rest.output.type === "text") {
                return {
                  ...rest,
                  output: {
                    ...rest.output,
                    value: canonicalTerminalOutput(
                      rest.toolName,
                      rest.output.value,
                    ),
                  },
                };
              }
              return rest;
            });
    if (!content.length) return [];
    // Convex sorts object keys when it stores UI parts, so key order must not
    // change a digest. The order of content parts still does.
    const canonical = canonicalSourceJson({ role: message.role, content });
    return [createHash("sha256").update(canonical).digest("hex")];
  });
}

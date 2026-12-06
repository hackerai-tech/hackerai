import type { UIMessage } from "ai";
import { ChatSDKError } from "@/lib/errors";
import { AGENT_API_ENDPOINT } from "@/lib/api/agent-endpoints";

// Clients may send only user and assistant messages. System messages are
// built by the server (system prompt, trusted replay prefix); a client-sent
// system message would reach the model with system authority.
const CHAT_MESSAGE_ROLES = new Set(["user", "assistant"]);

/** Whether a client may send a message with this role (chat and Agent routes). */
export const isClientChatMessageRole = (role: unknown): boolean =>
  typeof role === "string" && CHAT_MESSAGE_ROLES.has(role);

const getValueKind = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const requireRetiredTemporaryFieldAbsent = (
  requestBody: unknown,
): void => {
  if (
    isRecord(requestBody) &&
    Object.prototype.hasOwnProperty.call(requestBody, "temporary")
  ) {
    throw new ChatSDKError(
      "bad_request:api",
      "Invalid chat request: temporary is no longer supported.",
      {
        invalid_request_field: "temporary",
        invalid_request_field_reason: "retired_field",
      },
    );
  }
};

export const requireVercelChatMode = (mode: unknown): "ask" => {
  if (mode === "agent") {
    throw new ChatSDKError(
      "bad_request:api",
      `Agent requests must use the Trigger.dev-backed ${AGENT_API_ENDPOINT} endpoint.`,
      {
        invalid_request_field: "mode",
        invalid_request_field_reason: "agent_requires_trigger_route",
        required_endpoint: AGENT_API_ENDPOINT,
      },
    );
  }

  if (mode !== "ask") {
    throw new ChatSDKError(
      "bad_request:api",
      "Invalid chat request: mode must be ask.",
      {
        invalid_request_field: "mode",
        invalid_request_field_type: getValueKind(mode),
        invalid_request_field_reason: "invalid_mode",
      },
    );
  }

  return mode;
};

const invalidMessagesError = (
  field: string,
  value: unknown,
  reason?: string,
): ChatSDKError =>
  new ChatSDKError(
    "bad_request:api",
    "Invalid chat request: messages must be an array of UI messages.",
    {
      invalid_request_field: field,
      invalid_request_field_type: getValueKind(value),
      ...(reason ? { invalid_request_field_reason: reason } : {}),
      new_messages_count: 0,
    },
  );

export const requireChatId = (value: unknown): string => {
  if (typeof value !== "string") {
    throw new ChatSDKError(
      "bad_request:api",
      "Invalid chat request: chatId must be a string.",
      {
        invalid_request_field: "chatId",
        invalid_request_field_type: getValueKind(value),
        invalid_request_field_reason: "not_string",
      },
    );
  }
  return value;
};

export const requireOptionalIdentifier = (
  field: string,
  value: unknown,
): string | undefined => {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new ChatSDKError(
      "bad_request:api",
      `Invalid chat request: ${field} must be a valid identifier.`,
      {
        invalid_request_field: field,
        invalid_request_field_type: getValueKind(value),
        invalid_request_field_reason: "invalid_identifier",
      },
    );
  }
  return value;
};

export const requireChatMessagesArray = (messages: unknown): UIMessage[] => {
  if (!Array.isArray(messages)) {
    throw invalidMessagesError("messages", messages, "not_array");
  }

  for (const [index, message] of messages.entries()) {
    const field = `messages[${index}]`;
    if (!isRecord(message)) {
      throw invalidMessagesError(field, message, "not_object");
    }

    if (typeof message.id !== "string" || message.id.length === 0) {
      throw invalidMessagesError(`${field}.id`, message.id, "invalid_id");
    }

    if (!isClientChatMessageRole(message.role)) {
      throw invalidMessagesError(
        `${field}.role`,
        message.role,
        message.role === "system" ? "system_role_not_allowed" : "invalid_role",
      );
    }

    if (!Array.isArray(message.parts)) {
      throw invalidMessagesError(`${field}.parts`, message.parts, "not_array");
    }

    for (const [partIndex, part] of message.parts.entries()) {
      const partField = `${field}.parts[${partIndex}]`;
      if (!isRecord(part)) {
        throw invalidMessagesError(partField, part, "not_object");
      }

      if (typeof part.type !== "string" || part.type.length === 0) {
        throw invalidMessagesError(
          `${partField}.type`,
          part.type,
          "invalid_type",
        );
      }

      if (
        (part.type === "text" || part.type === "reasoning") &&
        typeof part.text !== "string"
      ) {
        throw invalidMessagesError(
          `${partField}.text`,
          part.text,
          "invalid_text",
        );
      }
    }
  }

  return messages as UIMessage[];
};

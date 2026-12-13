export const CHAT_API_ENDPOINT = "/api/chat" as const;
export const AGENT_API_ENDPOINT = "/api/agent" as const;
export const AGENT_RESUME_ENDPOINT = "/api/agent/resume" as const;
export const AGENT_APPROVAL_ENDPOINT = "/api/agent/approval" as const;
export const AGENT_REPLY_ENDPOINT = "/api/agent/reply" as const;
export const AGENT_CANCEL_ENDPOINT = "/api/agent/cancel" as const;
export const AGENT_STATUS_ENDPOINT = "/api/agent/status" as const;
export const AGENT_PARTIAL_SAVE_ENDPOINT = "/api/agent/partial-save" as const;
// Client-reported branch that scheduled a partial save. Never use for authorization.
export const AGENT_PARTIAL_SAVE_ORIGIN_HEADER = "X-Agent-Partial-Save-Origin";
export const AGENT_PARTIAL_SAVE_ORIGINS = [
  "status_404",
  "status_terminal",
  "persisted_run_detached",
] as const;
export type AgentPartialSaveOrigin =
  (typeof AGENT_PARTIAL_SAVE_ORIGINS)[number];
// Client-reported chat subscription state when persisted_run_detached
// scheduled the save: chat_null (query returned null), chat_unloaded (no
// result yet, including skip) or run_cleared (loaded chat without an active
// run). Untrusted; it never shows that a chat was deleted.
export const AGENT_DETACHED_CHAT_STATE_HEADER = "X-Agent-Detached-Chat-State";
export const AGENT_DETACHED_CHAT_STATES = [
  "chat_null",
  "chat_unloaded",
  "run_cleared",
] as const;
export type AgentDetachedChatState =
  (typeof AGENT_DETACHED_CHAT_STATES)[number];

export const AGENT_LOCAL_AUTO_CONTINUE_ENDPOINT =
  "/api/agent/local-auto-continue" as const;

export const LEGACY_AGENT_API_ENDPOINT = "/api/agent-long" as const;
export const LEGACY_AGENT_RESUME_ENDPOINT = "/api/agent-long/resume" as const;
export const LEGACY_AGENT_APPROVAL_ENDPOINT =
  "/api/agent-long/approval" as const;
export const LEGACY_AGENT_CANCEL_ENDPOINT = "/api/agent-long/cancel" as const;
export const LEGACY_AGENT_STATUS_ENDPOINT = "/api/agent-long/status" as const;

// Keep the Trigger task id stable until old Vercel clients and Trigger deploys
// can no longer race against the renamed API route.
export const AGENT_TRIGGER_TASK_ID = "agent-long" as const;

export type AgentApiEndpoint =
  typeof AGENT_API_ENDPOINT | typeof LEGACY_AGENT_API_ENDPOINT;

export type ChatApiEndpoint = typeof CHAT_API_ENDPOINT | AgentApiEndpoint;

import type { AgentPermissionMode, SandboxPreference } from "@/types";

/**
 * Whether an Agent run needs an approval session. Approval modes always do.
 * Full access does on a user's machine (Desktop or Remote Control), where the
 * host command guard asks before flagged commands run; the cloud sandbox does
 * not. Every place that starts an Agent run uses this predicate.
 */
export const agentRunNeedsApprovalSession = (
  mode: AgentPermissionMode,
  sandboxPreference: SandboxPreference | undefined,
): boolean =>
  mode === "ask_approval" ||
  mode === "auto_review" ||
  (!!sandboxPreference && sandboxPreference !== "e2b");

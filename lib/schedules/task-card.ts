/**
 * The Agent task a finished `manage_schedules` call leaves for the user:
 * one it created, which is saved paused, or one it was refused to edit or
 * resume. Undefined for reports, other actions and other failures.
 */
export function scheduleTaskCardTarget(
  part: unknown,
): { scheduleId: string } | undefined {
  const candidate = part as {
    type?: unknown;
    state?: unknown;
    input?: { action?: unknown; prompt?: unknown; schedule_id?: unknown };
    output?: Record<string, unknown> & { result?: Record<string, unknown> };
  } | null;
  if (
    candidate?.type !== "tool-manage_schedules" ||
    candidate.state !== "output-available"
  )
    return undefined;
  const { input } = candidate;
  const result = candidate.output?.result ?? candidate.output;
  if (
    result?.success === true &&
    input?.action === "create" &&
    typeof input.prompt === "string" &&
    typeof result.schedule_id === "string"
  )
    return { scheduleId: result.schedule_id };
  if (
    result?.success === false &&
    result.reason === "requires_user_confirmation" &&
    typeof input?.schedule_id === "string"
  )
    return { scheduleId: input.schedule_id };
  return undefined;
}

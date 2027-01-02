/**
 * What a running task is doing now, for its row in the sidebar's Active list.
 * Display only: nothing here may fail, slow down or outlive the run.
 */

/** Shown when the model left out the note that describes its own action. */
const FALLBACK_STEPS: Record<string, string> = {
  run_terminal_cmd: "Running a command",
  file: "Reading files",
  file_edit: "Editing a file",
  file_write: "Writing a file",
  get_terminal_files: "Sharing files",
  web_search: "Searching the web",
  open_url: "Reading a web page",
  protected_browser: "Using the browser",
  browser_handoff: "Using the browser",
  delegate_task: "Starting a subagent",
  wait_for_agents: "Waiting for subagents",
  create_vulnerability_report: "Saving a finding",
  compose_bounty_report: "Writing a report",
};

const ownString = (input: unknown, key: string): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

/**
 * The step a tool call starts, or undefined when the current step still
 * describes the work, such as a quick note or another wait on a command.
 */
export function getAgentRunStep(
  toolName: string,
  input: unknown,
): string | undefined {
  const note = ownString(input, "brief");
  if (note) return note.replace(/\.$/, "");
  return FALLBACK_STEPS[toolName];
}

const MIN_INTERVAL_MS = 5_000;
const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Sends the latest step at most every few seconds, one request at a time.
 * Steps that start and end in between are never sent.
 */
export function createAgentRunStepReporter({
  send,
  signal,
  onError,
  minIntervalMs = MIN_INTERVAL_MS,
}: {
  send: (step: string | undefined) => Promise<"recorded" | "stale">;
  signal: AbortSignal;
  onError: (error: unknown) => void;
  minIntervalMs?: number;
}) {
  let latest: string | undefined;
  let confirmed: { step: string | undefined } | undefined;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending = false;
  let stopped = false;
  let lastSentAt = -Infinity;

  const isCurrent = () => confirmed !== undefined && confirmed.step === latest;

  const schedule = () => {
    if (stopped || signal.aborted || sending || timer || isCurrent()) return;
    const delay = Math.max(0, lastSentAt + minIntervalMs - Date.now());
    timer = setTimeout(() => void deliver().catch(() => undefined), delay);
    timer.unref?.();
  };

  const deliver = async () => {
    timer = undefined;
    if (stopped || signal.aborted) return;
    sending = true;
    lastSentAt = Date.now();
    const step = latest;
    try {
      // The first report can arrive before the chat is linked to this run.
      if ((await send(step)) === "recorded") {
        confirmed = { step };
        failures = 0;
      } else failures += 1;
    } catch (error) {
      failures += 1;
      onError(error);
    } finally {
      sending = false;
    }
    if (failures < MAX_CONSECUTIVE_FAILURES) schedule();
  };

  return {
    /** Starts the run's clock before its first step. */
    start() {
      schedule();
    },
    report(step: string | undefined) {
      if (step === undefined || step === latest) return;
      latest = step;
      failures = 0;
      schedule();
    },
    /** The run is over; its row is removed when it lets go of the chat. */
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

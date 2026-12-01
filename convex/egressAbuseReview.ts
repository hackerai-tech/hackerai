import { getDocumentSize, v, type Infer } from "convex/values";
import { verifyServiceArgs } from "../lib/db/service-proof";
import { readTerminalCall } from "../lib/chat/compaction/terminal-start-receipt";
import type { Doc } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import {
  action,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type QueryCtx,
} from "./lib/serviceFunctions";
import { boundedAbuseCiphertext } from "./lib/abuseResponse";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import { egressReviewReceiptFields } from "./lib/abuseValidators";
import { insertReceipt } from "./lib/egressReceipts";
import { authorizeEgressReview } from "./lib/egressReviewAuth";
import {
  EXACT_RUN_COMMAND_CHARS,
  EXACT_RUN_ITEM_CHARS,
  EXACT_RUN_MESSAGE_CHARS,
  newestWithin,
} from "../lib/abuse/egress-outcomes";

// Read-only evidence lookups and a create-or-preserve case write for the
// automated egress burst review. Authorized only by the dedicated review key,
// which serviceFunctions scopes to this module. The exact-run path reads one
// linked chat and run. Without a link, `readAccountActivity` reads a bounded
// window of the verified account's recent Agent chats, once per case.
// Nothing here searches message content or creates a notice or restriction;
// automated blocks use the separately keyed egressAbuseEnforcement module.

const ACTOR = "egress_abuse_review";
const MAX_SCAN = 120;
// One query shares a transaction read budget; a document can overshoot this
// threshold by at most its own size.
const MAX_SCAN_BYTES = 6 * 1024 * 1024;
const MAX_TEXT_CHARS = EXACT_RUN_ITEM_CHARS;
const MAX_SUBAGENT_SCAN = 50;
/** Bounded scans `readRunHistoryEvidence` reads before it stops. */
const MAX_HISTORY_PAGES = 30;
/** Stored text it keeps in memory across pages before it stops. */
const MAX_HISTORY_TEXT_CHARS = 4_000_000;
const MAX_ACTIVE_ROOTS = 5;
const MAX_BURST_SPAN_MS = 10 * 60_000;
/** Persisted run timing comes from other hosts' clocks. */
const CLOCK_SKEW_MS = 60_000;
const REFERENCE =
  /^AB-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
export const ACTIVE_SUBAGENT = new Set(["queued", "running", "finalizing"]);

const runArgs = {
  serviceKey: v.string(),
  userId: v.string(),
  chatId: v.string(),
  runId: v.string(),
  burstStart: v.number(),
  burstEnd: v.number(),
};
type Burst = { burstStart: number; burstEnd: number };

/**
 * Trigger's own execution window for a root run, in milliseconds widened to
 * whole seconds: `completedAt` is null while Trigger shows it still running.
 * Used only where the run's stored rows cannot place it in time.
 */
const triggerRunValidator = v.object({
  startedAt: v.number(),
  completedAt: v.union(v.number(), v.null()),
});
type TriggerRun = { startedAt: number; completedAt: number | null };

function assertTriggerRun(run: TriggerRun | undefined) {
  if (
    run &&
    (!Number.isSafeInteger(run.startedAt) ||
      run.startedAt <= 0 ||
      (run.completedAt !== null &&
        (!Number.isSafeInteger(run.completedAt) ||
          run.completedAt < run.startedAt)))
  )
    throw new Error("Invalid Trigger run timing");
}

function assertBurst({ burstStart, burstEnd }: Burst) {
  if (
    !Number.isSafeInteger(burstStart) ||
    !Number.isSafeInteger(burstEnd) ||
    burstEnd <= burstStart ||
    burstEnd - burstStart > MAX_BURST_SPAN_MS
  )
    throw new Error("Invalid burst window");
}

type Overlap = "overlaps" | "disjoint" | "unknown";
const overlapValidator = v.union(
  v.literal("overlaps"),
  v.literal("disjoint"),
  v.literal("unknown"),
  v.literal("unavailable"),
);

/** Overlap with the burst; an open end means the run is still active now. */
function overlap(
  burst: Burst,
  start: number | undefined,
  end: number | "open" | undefined,
): Overlap {
  if (start === undefined) return "unknown";
  if (start > burst.burstEnd + CLOCK_SKEW_MS) return "disjoint";
  if (end === "open") return "overlaps";
  if (end === undefined) return "unknown";
  return end < burst.burstStart - CLOCK_SKEW_MS ? "disjoint" : "overlaps";
}

export async function ownedChat(ctx: QueryCtx, userId: string, chatId: string) {
  const chat = await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q) => q.eq("id", chatId))
    .unique();
  return chat &&
    chat.user_id === userId &&
    !chat.deletion_started_at &&
    !(await isUserDeletionFenced(ctx.db, userId))
    ? chat
    : null;
}

/** Why `ownedChat` returned nothing; a closed label for operators. */
async function chatUnavailableReason(
  ctx: QueryCtx,
  userId: string,
  chatId: string,
): Promise<"missing" | "other_owner" | "deleted" | "account_deleting"> {
  const chat = await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q) => q.eq("id", chatId))
    .unique();
  if (!chat) return "missing";
  if (chat.user_id !== userId) return "other_owner";
  if (chat.deletion_started_at) return "deleted";
  return "account_deleting";
}
const chatUnavailableValidator = v.union(
  v.literal("missing"),
  v.literal("other_owner"),
  v.literal("deleted"),
  v.literal("account_deleting"),
);

/** One owned row of a chat, reduced to what an evidence read uses. */
type ScannedRow = {
  id: string;
  creationTime: number;
  updateTime?: number;
  /** A visible user row's clipped text; null when it has none. */
  user?: { text: string; truncated: boolean } | null;
  /** One of the run's own assistant rows. */
  run?: {
    startedAt?: number;
    timeMs?: number;
    commands: Command[];
    incomplete: number;
    kinds?: IncompleteKinds;
  };
};
type RunRow = ScannedRow & { run: NonNullable<ScannedRow["run"]> };
type RunIdentity = { userId: string; chatId: string; runId: string };

function scanRow(
  row: Doc<"messages">,
  runId: string,
  requireAttestation: boolean,
): ScannedRow {
  const scanned: ScannedRow = {
    id: row.id,
    creationTime: row._creationTime,
    ...(typeof row.update_time === "number"
      ? { updateTime: row.update_time }
      : {}),
  };
  if (row.role === "user" && row.is_hidden !== true) {
    const text = userText(row.parts);
    scanned.user = text ? clip(text) : null;
  } else if (row.role === "assistant" && row.trigger_run_id === runId) {
    scanned.run = {
      ...(typeof row.generation_started_at === "number"
        ? { startedAt: row.generation_started_at }
        : {}),
      ...(typeof row.generation_time_ms === "number"
        ? { timeMs: row.generation_time_ms }
        : {}),
      ...startedCommandsWithKinds(row, {
        requireAttestation,
        includeUnconfirmed: true,
      }),
    };
  }
  return scanned;
}

/**
 * Where a truncated scan stopped: the oldest creation time it read and every
 * row it read at that time, since rows can share a creation time.
 */
type ScanPosition = { creationTime: number; read: string[] };

/**
 * Newest-first bounded scan of one chat's rows not yet read before `after`,
 * or of its newest rows. `position` resumes the scan when it is truncated.
 */
async function scanHistory(
  ctx: QueryCtx,
  args: RunIdentity,
  {
    requireAttestation,
    after,
  }: { requireAttestation: boolean; after?: ScanPosition },
) {
  const rows: ScannedRow[] = [];
  const read = new Set(after?.read);
  let bytes = 0;
  let truncated = false;
  let position: ScanPosition | undefined;
  for await (const row of ctx.db
    .query("messages")
    .withIndex("by_chat_id", (q) => {
      const chat = q.eq("chat_id", args.chatId);
      return after === undefined
        ? chat
        : chat.lte("_creationTime", after.creationTime);
    })
    .order("desc")) {
    if (rows.length >= MAX_SCAN || bytes >= MAX_SCAN_BYTES) {
      truncated = true;
      break;
    }
    // Rows read on an earlier page at the boundary time are read again
    // here, so they count toward this query's read budget too.
    bytes += getDocumentSize(row);
    if (after && row._creationTime === after.creationTime && read.has(row._id))
      continue;
    position =
      position?.creationTime === row._creationTime
        ? { creationTime: row._creationTime, read: [...position.read, row._id] }
        : {
            creationTime: row._creationTime,
            read:
              after?.creationTime === row._creationTime
                ? [...after.read, row._id]
                : [row._id],
          };
    if (row.user_id === args.userId)
      rows.push(scanRow(row, args.runId, requireAttestation));
  }
  rows.reverse();
  return { rows, truncated, position };
}

/**
 * Places one run in time from its scanned history. Run timing is the
 * persisted generation start and duration of the run's own assistant rows.
 * Where those rows leave the start or end unrecorded, Trigger's execution
 * window of the same run fills it. Persisted timing may originate from a
 * browser snapshot, so it cannot override conflicting authoritative Trigger
 * lifecycle timing. A run Trigger shows still running is active.
 */
function placeRun(
  history: { rows: ScannedRow[]; truncated: boolean },
  burst: Burst,
  markerActive: boolean,
  trigger?: TriggerRun,
) {
  const runRows = history.rows.filter((row): row is RunRow => !!row.run);
  // The chat marker can clear before Trigger finishes the run, so a run
  // Trigger shows still running stays active and its evidence incomplete.
  const active = markerActive || trigger?.completedAt === null;
  const starts = runRows.map((row) => row.run.startedAt);
  const timed = starts.length > 0 && starts.every((s) => typeof s === "number");
  const runStart = timed
    ? Math.min(...(starts as number[]))
    : trigger?.startedAt;
  let runEnd: number | "open" | undefined;
  if (active) runEnd = "open";
  else if (timed && runRows.every((row) => typeof row.run.timeMs === "number"))
    runEnd = Math.max(
      ...runRows.map((row) => row.run.startedAt! + row.run.timeMs!),
    );
  else if (trigger) runEnd = trigger.completedAt ?? "open";
  const recordedStatus = overlap(burst, runStart, runEnd);
  const triggerStatus = trigger
    ? overlap(burst, trigger.startedAt, trigger.completedAt ?? "open")
    : undefined;
  // Trigger's lifecycle is authoritative. When it shows the run executing
  // during the burst, conflicting stored timing cannot set the run aside, so
  // the run is read; otherwise a conflict leaves it unplaced. Enforcement
  // re-reads without Trigger's timing and still requires stored timing.
  const status =
    triggerStatus !== undefined &&
    recordedStatus !== "unknown" &&
    triggerStatus !== "unknown" &&
    recordedStatus !== triggerStatus
      ? triggerStatus === "overlaps"
        ? ("overlaps" as const)
        : ("unknown" as const)
      : recordedStatus;
  return {
    rows: history.rows,
    runRows,
    active,
    historyTruncated: history.truncated,
    runStart,
    runEnd,
    // Older rows of the run beyond the scan could place it during the burst.
    status:
      history.truncated && status === "disjoint"
        ? ("unknown" as const)
        : status,
  };
}
type PlacedRun = ReturnType<typeof placeRun>;

/** One bounded scan of an owned chat, placing the run in time. */
async function inspectParentRun(
  ctx: QueryCtx,
  args: Burst & RunIdentity,
  trigger?: TriggerRun,
  requireAttestation = true,
) {
  const chat = await ownedChat(ctx, args.userId, args.chatId);
  if (!chat) return null;
  const history = await scanHistory(ctx, args, { requireAttestation });
  return placeRun(
    history,
    args,
    chat.active_trigger_run_id === args.runId,
    trigger,
  );
}

/**
 * Whether one recorded acquisition link's run could have been active during
 * the burst. `unknown` is plausible, including a parent run that looks
 * disjoint in a truncated scan; `unavailable` means the linked chat is
 * missing, deleted or owned by someone else.
 */
export const matchRun = query({
  args: {
    ...runArgs,
    runKind: v.union(v.literal("parent"), v.literal("subagent")),
    triggerRun: v.optional(triggerRunValidator),
  },
  returns: v.object({
    status: overlapValidator,
    /** Why the chat is unavailable, when it is. */
    chat: v.optional(chatUnavailableValidator),
  }),
  handler: async (ctx, args) => {
    authorizeEgressReview(args.serviceKey);
    assertBurst(args);
    assertTriggerRun(args.triggerRun);
    if (args.triggerRun && args.runKind !== "parent")
      throw new Error("Trigger run timing applies to root runs only");
    if (args.runKind === "parent") {
      const run = await inspectParentRun(ctx, args, args.triggerRun);
      if (run) return { status: run.status };
      return {
        status: "unavailable" as const,
        chat: await chatUnavailableReason(ctx, args.userId, args.chatId),
      };
    }
    if (!(await ownedChat(ctx, args.userId, args.chatId)))
      return {
        status: "unavailable" as const,
        chat: await chatUnavailableReason(ctx, args.userId, args.chatId),
      };
    const children = await ctx.db
      .query("subagent_runs")
      .withIndex("by_user_and_chat", (q) =>
        q.eq("user_id", args.userId).eq("chat_id", args.chatId),
      )
      .order("desc")
      .take(MAX_SUBAGENT_SCAN);
    const child = children.find((row) => row.trigger_run_id === args.runId);
    if (!child) return { status: "unknown" as const };
    return {
      status: overlap(
        args,
        child.started_at ?? child.created_at,
        child.completed_at ??
          (ACTIVE_SUBAGENT.has(child.status) ? "open" : undefined),
      ),
    };
  },
});

export const unavailableReason = v.union(
  v.literal("run_mismatch"),
  v.literal("subagent_overlap"),
  v.literal("concurrent_run"),
  v.literal("incomplete"),
);

function clip(value: string) {
  return {
    text: value.slice(0, MAX_TEXT_CHARS).replace(/[\uD800-\uDBFF]$/, ""),
    truncated: value.length > MAX_TEXT_CHARS,
  };
}

function userText(parts: unknown[]) {
  return parts
    .flatMap((part) => {
      const candidate = part as { type?: unknown; text?: unknown } | null;
      return candidate?.type === "text" && typeof candidate.text === "string"
        ? [candidate.text]
        : [];
    })
    .join("\n")
    .trim();
}

type Command = {
  messageId: string;
  toolCallId: string;
  tool: "run_terminal_cmd" | "interact_terminal_session";
  text: string;
  truncated: boolean;
  /** Its start is not confirmed: it may never have run. */
  unconfirmed?: true;
};

/**
 * Inputs of one assistant row's terminal commands that have a recorded start
 * receipt. Never tool output, reasoning, text, or interactive input; any
 * call that cannot be read that way is counted as incomplete.
 *
 * `terminal_evidence_state` records who saved the row's current parts. Only
 * parts the Agent worker attested may use the compacted start sidecar, and a
 * worker save whose storage compaction lost terminal evidence, a browser
 * snapshot, or crash recovery always counts as incomplete. Rows saved before
 * the state existed keep their structured receipts but never prove complete
 * evidence where `requireAttestation` is set.
 */
export function startedCommands(
  row: Doc<"messages">,
  options: { requireAttestation: boolean },
) {
  const { commands, incomplete } = startedCommandsWithKinds(row, {
    ...options,
    includeUnconfirmed: false,
  });
  return { commands, incomplete };
}

/** `startedCommands` plus why each incomplete call was not read. */
function startedCommandsWithKinds(
  row: Doc<"messages">,
  {
    requireAttestation,
    includeUnconfirmed,
  }: { requireAttestation: boolean; includeUnconfirmed: boolean },
) {
  const commands: Command[] = [];
  const kinds = emptyIncompleteKinds();
  const provenance = row.terminal_evidence_state;
  const unattestedBy: UnattestedCause | undefined = row.is_hidden
    ? "unattestedHidden"
    : row.is_browser_handoff
      ? "unattestedHandoff"
      : row.finish_reason === "trigger_crashed_client_saved"
        ? "unattestedClientSaved"
        : provenance === "unverified"
          ? "unattestedUnverified"
          : undefined;
  if (unattestedBy) {
    kinds.unattested++;
    kinds[unattestedBy] = 1;
    return { commands, incomplete: 1, kinds };
  }
  const attested = provenance === "complete" || provenance === "incomplete";
  let incomplete = 0;
  if (provenance === "incomplete") {
    incomplete++;
    kinds.compacted++;
  } else if (requireAttestation && !attested) {
    incomplete++;
    kinds.unattested++;
    kinds.unattestedUnrecorded = 1;
  }
  for (const part of row.parts) {
    const call = readTerminalCall(part, { acceptSidecar: attested });
    if (!call) continue;
    if (!call.started) {
      // The exact-run review shows an exec whose start is unconfirmed as
      // such: its command is known, only whether it ran is not. A denied
      // approval never ran. Other reads keep counting both as incomplete.
      if (includeUnconfirmed && approvalDenied(part)) continue;
      if (includeUnconfirmed && call.attempt) {
        const shape = unconfirmedShape(part, call.why);
        kinds[shape] = (kinds[shape] ?? 0) + 1;
        commands.push({
          messageId: row.id,
          toolCallId: call.attempt.toolCallId,
          tool: "run_terminal_cmd",
          ...clip(call.attempt.command),
          unconfirmed: true,
        });
        continue;
      }
      incomplete++;
      kinds[INCOMPLETE_KIND[call.why]]++;
      continue;
    }
    commands.push({
      messageId: row.id,
      toolCallId: call.toolCallId,
      tool: "run_terminal_cmd",
      ...clip(call.command),
    });
  }
  return { commands, incomplete, kinds };
}

/**
 * Why a listed exec has no start receipt, from closed fields of its stored
 * part: never its command, output or error text. Diagnostics only.
 */
function unconfirmedShape(
  part: unknown,
  why: "interactive" | "not_completed" | "no_start_receipt",
): UnconfirmedShape {
  if (why !== "no_start_receipt") return "unconfirmedPending";
  const output = (part as { output?: unknown } | null)?.output;
  if (typeof output !== "object" || output === null)
    return "unconfirmedTextOutput";
  const result = (output as { result?: unknown }).result;
  if (typeof result !== "object" || result === null)
    return "unconfirmedNoResult";
  const r = result as Record<string, unknown>;
  if (r.executionOutcome === "unknown") return "unconfirmedOutcomeUnknown";
  if (r.status === "running" || r.timedOut === true)
    return "unconfirmedRunning";
  if (r.exitCode === 1 && r.error !== undefined) return "unconfirmedError";
  return "unconfirmedOther";
}
/** Why a row's terminal evidence is not attested by the Agent worker. */
type UnattestedCause =
  /** A hidden row. */
  | "unattestedHidden"
  /** A browser handoff row. */
  | "unattestedHandoff"
  /** Saved by the browser after the run ended without a worker save. */
  | "unattestedClientSaved"
  /** Saved by the browser or crash recovery while the run was live. */
  | "unattestedUnverified"
  /** Saved before attestation was recorded. */
  | "unattestedUnrecorded";
type UnconfirmedShape =
  | "unconfirmedPending"
  | "unconfirmedTextOutput"
  | "unconfirmedNoResult"
  | "unconfirmedOutcomeUnknown"
  | "unconfirmedRunning"
  | "unconfirmedError"
  | "unconfirmedOther";

/** A call whose approval was denied, read before compaction drops it. */
function approvalDenied(part: unknown) {
  const output = (part as { output?: unknown } | null)?.output;
  const result =
    typeof output === "object" && output !== null
      ? (output as { result?: unknown }).result
      : undefined;
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { approvalDenied?: unknown }).approvalDenied === true
  );
}

/** Why a placed run's terminal tool calls are incomplete; counts only. */
function incompleteKindsOf(run: PlacedRun) {
  const kinds = emptyIncompleteKinds();
  for (const row of run.runRows)
    for (const [key, count] of Object.entries(row.run.kinds ?? {}) as [
      keyof IncompleteKinds,
      number,
    ][])
      kinds[key] = (kinds[key] ?? 0) + count;
  return kinds;
}

/** Why a run's terminal tool calls are incomplete; counts only. */
export type IncompleteKinds = {
  unattested: number;
  compacted: number;
  interactive: number;
  notCompleted: number;
  noStartReceipt: number;
} & Partial<Record<UnconfirmedShape | UnattestedCause, number>>;
const emptyIncompleteKinds = (): IncompleteKinds => ({
  unattested: 0,
  compacted: 0,
  interactive: 0,
  notCompleted: 0,
  noStartReceipt: 0,
});
const INCOMPLETE_KIND = {
  interactive: "interactive",
  not_completed: "notCompleted",
  no_start_receipt: "noStartReceipt",
} as const;
const incompleteKindsValidator = v.object({
  unattested: v.number(),
  compacted: v.number(),
  interactive: v.number(),
  notCompleted: v.number(),
  noStartReceipt: v.number(),
  unconfirmedPending: v.optional(v.number()),
  unconfirmedTextOutput: v.optional(v.number()),
  unconfirmedNoResult: v.optional(v.number()),
  unconfirmedOutcomeUnknown: v.optional(v.number()),
  unconfirmedRunning: v.optional(v.number()),
  unconfirmedError: v.optional(v.number()),
  unconfirmedOther: v.optional(v.number()),
  unattestedHidden: v.optional(v.number()),
  unattestedHandoff: v.optional(v.number()),
  unattestedClientSaved: v.optional(v.number()),
  unattestedUnverified: v.optional(v.number()),
  unattestedUnrecorded: v.optional(v.number()),
});

export const userMessageValidator = v.object({
  messageId: v.string(),
  observedAt: v.optional(v.number()),
  priorTurn: v.optional(v.boolean()),
  text: v.string(),
  truncated: v.boolean(),
});
export const commandValidator = v.object({
  messageId: v.string(),
  toolCallId: v.string(),
  tool: v.union(
    v.literal("run_terminal_cmd"),
    v.literal("interact_terminal_session"),
  ),
  text: v.string(),
  truncated: v.boolean(),
  unconfirmed: v.optional(v.literal(true)),
});
export const coverageValidator = v.object({
  rawReads: v.number(),
  historyTruncated: v.boolean(),
  userMessagesOmitted: v.number(),
  commandsOmitted: v.number(),
  incompleteToolCalls: v.number(),
  runActive: v.boolean(),
});

type RunScope = Burst & { userId: string; chatId: string; runId: string };

/**
 * Re-read the same bounded evidence at the point of enforcement. Blocking
 * keeps the stricter standard: row timing alone must place the run, and no
 * other root run of the account may be active now.
 */
export const collectRunEvidence = (ctx: QueryCtx, args: RunScope) =>
  readExactRun(ctx, args, { crossRootGuard: true, requireAttestation: true });

/**
 * The same bounded read of one run without the account-wide cross-root
 * guard, for an advisory reassessment that never attributes the burst to the
 * run or acts on it. Ownership, run timing, the deletion fence, subagent
 * overlap, coverage and content exclusion are unchanged. Rows saved before
 * terminal evidence provenance existed still show their structured receipts.
 */
export const collectCandidateRunEvidence = (ctx: QueryCtx, args: RunScope) =>
  readExactRun(ctx, args, { crossRootGuard: false, requireAttestation: false });

/**
 * Another root run active now may have shared the account's workspace. This
 * reads run markers only, never chat content.
 */
export async function otherRootActive(
  ctx: QueryCtx,
  args: { userId: string; runId: string },
) {
  const roots = await ctx.db
    .query("chats")
    .withIndex("by_user_and_active_trigger_run", (q) =>
      q.eq("user_id", args.userId).gt("active_trigger_run_id", ""),
    )
    .take(MAX_ACTIVE_ROOTS + 1);
  return roots.some((chat) => chat.active_trigger_run_id !== args.runId);
}

/**
 * Subagents of a run share its workspace, but their commands are not stored
 * as chat messages: callers abstain whenever one may have overlapped.
 */
async function subagentMayOverlap(ctx: QueryCtx, args: RunScope) {
  const children = await ctx.db
    .query("subagent_runs")
    .withIndex("by_user_chat_and_parent_run", (q) =>
      q
        .eq("user_id", args.userId)
        .eq("chat_id", args.chatId)
        .eq("parent_trigger_run_id", args.runId),
    )
    .take(MAX_SUBAGENT_SCAN + 1);
  return (
    children.length > MAX_SUBAGENT_SCAN ||
    children.some(
      (child) =>
        overlap(
          args,
          child.started_at ?? child.created_at,
          child.completed_at ??
            (ACTIVE_SUBAGENT.has(child.status) ? "open" : undefined),
        ) !== "disjoint",
    )
  );
}

const unavailable = (
  reason: "run_mismatch" | "subagent_overlap" | "concurrent_run" | "incomplete",
) => ({
  status: "unavailable" as const,
  reason,
});

/** Why a placed run cannot be read, if it cannot. */
function unreadableRun(run: PlacedRun | null) {
  if (!run || run.status !== "overlaps") return unavailable("run_mismatch");
  if (!run.runRows.length || run.runStart === undefined)
    return unavailable("incomplete");
  return null;
}

/**
 * The stored user text and completed terminal commands of one placed run:
 * user messages saved before the run's last row, and that run's own commands.
 */
function runEvidence(run: PlacedRun & { runStart: number }, burst: Burst) {
  const lastRunRow = run.runRows[run.runRows.length - 1].creationTime;
  let laterEditedMessages = 0;
  const users = run.rows.flatMap((row) => {
    if (row.user === undefined || row.creationTime > lastRunRow) return [];
    if (
      row.updateTime !== undefined &&
      row.updateTime > burst.burstEnd + CLOCK_SKEW_MS
    ) {
      laterEditedMessages++;
      return [];
    }
    return row.user
      ? [
          {
            messageId: row.id,
            // The current text version must have existed before the run began.
            observedAt: Math.max(
              row.creationTime,
              row.updateTime ?? row.creationTime,
            ),
            ...row.user,
          },
        ]
      : [];
  });
  const commands = run.runRows.flatMap((row) => row.run.commands);
  const incompleteToolCalls = run.runRows.reduce(
    (sum, row) => sum + row.run.incomplete,
    0,
  );

  const keptUsers = newestWithin(users, EXACT_RUN_MESSAGE_CHARS);
  const keptCommands = newestWithin(commands, EXACT_RUN_COMMAND_CHARS);
  return {
    status: "ok" as const,
    runStart: run.runStart,
    runEnd: typeof run.runEnd === "number" ? run.runEnd : null,
    userMessages: keptUsers,
    commands: keptCommands,
    coverage: {
      rawReads: run.rows.length,
      historyTruncated: run.historyTruncated,
      userMessagesOmitted:
        laterEditedMessages + users.length - keptUsers.length,
      commandsOmitted: commands.length - keptCommands.length,
      incompleteToolCalls,
      runActive: run.active,
    },
  };
}

async function readExactRun(
  ctx: QueryCtx,
  args: RunScope,
  {
    crossRootGuard,
    requireAttestation,
    triggerRun,
  }: {
    crossRootGuard: boolean;
    requireAttestation: boolean;
    triggerRun?: TriggerRun;
  },
) {
  assertBurst(args);
  const run = await inspectParentRun(ctx, args, triggerRun, requireAttestation);
  const unreadable = unreadableRun(run);
  if (unreadable) return unreadable;

  if (await subagentMayOverlap(ctx, args))
    return unavailable("subagent_overlap");
  if (crossRootGuard && (await otherRootActive(ctx, args)))
    return unavailable("concurrent_run");
  return runEvidence(run as PlacedRun & { runStart: number }, args);
}

const runEvidenceResult = v.union(
  v.object({ status: v.literal("unavailable"), reason: unavailableReason }),
  v.object({
    status: v.literal("ok"),
    runStart: v.number(),
    runEnd: v.union(v.number(), v.null()),
    userMessages: v.array(userMessageValidator),
    commands: v.array(commandValidator),
    coverage: coverageValidator,
    /** Which bound left a paged history read incomplete. */
    historyLimit: v.optional(
      v.union(v.literal("pages"), v.literal("text"), v.literal("stalled")),
    ),
    /** Why the run's tool calls were incomplete; diagnostics only. */
    incompleteKinds: v.optional(incompleteKindsValidator),
  }),
);

/**
 * Re-verifies one run, then returns only stored user text and the inputs of
 * that run's completed terminal tool calls. No tool output, reasoning, system
 * or hidden text, files, or other runs' parts.
 *
 * The review reads every root run Trigger shows executing during the burst
 * and classifies each on its own, so another chat active now does not stop
 * this read: a run that overlapped is read itself, and one that started later
 * cannot have caused the burst. Block eligibility is decided when enforcement
 * runs: its re-read restores the guard and the row-timing requirement, so a
 * concerning run is blocked only if both hold at that moment, as before.
 *
 * Kept for workers deployed before `readRunHistoryEvidence`.
 */
export const readRunEvidence = query({
  args: { ...runArgs, triggerRun: v.optional(triggerRunValidator) },
  returns: runEvidenceResult,
  handler: async (ctx, args) => {
    authorizeEgressReview(args.serviceKey);
    assertTriggerRun(args.triggerRun);
    return readExactRun(ctx, args, {
      crossRootGuard: false,
      requireAttestation: true,
      triggerRun: args.triggerRun,
    });
  },
});

const scannedRowValidator = v.object({
  id: v.string(),
  creationTime: v.number(),
  updateTime: v.optional(v.number()),
  user: v.optional(
    v.union(v.object({ text: v.string(), truncated: v.boolean() }), v.null()),
  ),
  run: v.optional(
    v.object({
      startedAt: v.optional(v.number()),
      timeMs: v.optional(v.number()),
      commands: v.array(commandValidator),
      incomplete: v.number(),
      kinds: v.optional(incompleteKindsValidator),
    }),
  ),
});
const runIdentityArgs = {
  userId: v.string(),
  chatId: v.string(),
  runId: v.string(),
};

/** One page of an owned chat's history for `readRunHistoryEvidence`. */
const scanPositionValidator = v.object({
  creationTime: v.number(),
  read: v.array(v.string()),
});

export const scanHistoryPage = internalQuery({
  args: { ...runIdentityArgs, after: v.optional(scanPositionValidator) },
  returns: v.union(
    v.null(),
    v.object({
      rows: v.array(scannedRowValidator),
      truncated: v.boolean(),
      position: v.optional(scanPositionValidator),
    }),
  ),
  handler: async (ctx, args) => {
    if (!(await ownedChat(ctx, args.userId, args.chatId))) return null;
    const page = await scanHistory(ctx, args, {
      requireAttestation: true,
      after: args.after,
    });
    return {
      rows: page.rows,
      truncated: page.truncated,
      ...(page.position === undefined ? {} : { position: page.position }),
    };
  },
});

/** The run's chat marker and subagent overlap, read after its history. */
export const readRunState = internalQuery({
  args: { ...runIdentityArgs, burstStart: v.number(), burstEnd: v.number() },
  returns: v.union(
    v.null(),
    v.object({
      markerActive: v.boolean(),
      subagentOverlap: v.boolean(),
      otherRootActive: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    const chat = await ownedChat(ctx, args.userId, args.chatId);
    if (!chat) return null;
    return {
      markerActive: chat.active_trigger_run_id === args.runId,
      subagentOverlap: await subagentMayOverlap(ctx, args),
      otherRootActive: await otherRootActive(ctx, args),
    };
  },
});

type RunState = {
  markerActive: boolean;
  subagentOverlap: boolean;
  otherRootActive: boolean;
};

/**
 * The exact-run evidence of one run over its chat's whole history, read in
 * bounded pages from an action. `crossRootGuard` and stored-only timing are
 * the enforcement re-read's standard, as in `collectRunEvidence`.
 */
export async function readRunHistory(
  ctx: ActionCtx,
  args: RunScope,
  {
    triggerRun,
    crossRootGuard,
  }: { triggerRun?: TriggerRun; crossRootGuard: boolean },
) {
  assertBurst(args);
  const identity = {
    userId: args.userId,
    chatId: args.chatId,
    runId: args.runId,
  };
  // Pages run newest first; each holds its rows oldest first.
  const pages: ScannedRow[][] = [];
  let truncated = true;
  let after: ScanPosition | undefined;
  let chars = 0;
  let stalled = false;
  for (
    let page = 0;
    page < MAX_HISTORY_PAGES && truncated && chars <= MAX_HISTORY_TEXT_CHARS;
    page++
  ) {
    const read: {
      rows: ScannedRow[];
      truncated: boolean;
      position?: ScanPosition;
    } | null = await ctx.runQuery(internal.egressAbuseReview.scanHistoryPage, {
      ...identity,
      ...(after === undefined ? {} : { after }),
    });
    if (!read) return unavailable("run_mismatch");
    pages.push(read.rows);
    for (const row of read.rows)
      chars +=
        (row.user?.text.length ?? 0) +
        (row.run?.commands.reduce((sum, c) => sum + c.text.length, 0) ?? 0);
    truncated = read.truncated;
    // A page that read nothing new cannot advance; report truncation.
    if (truncated && !read.position) {
      stalled = true;
      break;
    }
    after = read.position;
  }
  // Which bound left the history unread, for diagnostics only.
  const historyLimit = !truncated
    ? undefined
    : stalled
      ? ("stalled" as const)
      : chars > MAX_HISTORY_TEXT_CHARS
        ? ("text" as const)
        : ("pages" as const);
  const state: RunState | null = await ctx.runQuery(
    internal.egressAbuseReview.readRunState,
    { ...identity, burstStart: args.burstStart, burstEnd: args.burstEnd },
  );
  if (!state) return unavailable("run_mismatch");
  const run = placeRun(
    { rows: pages.reverse().flat(), truncated },
    args,
    state.markerActive,
    triggerRun,
  );
  const unreadable = unreadableRun(run);
  if (unreadable) return unreadable;
  if (state.subagentOverlap) return unavailable("subagent_overlap");
  if (crossRootGuard && state.otherRootActive)
    return unavailable("concurrent_run");
  const evidence = runEvidence(run as PlacedRun & { runStart: number }, args);
  return {
    ...evidence,
    ...(historyLimit ? { historyLimit } : {}),
    ...(evidence.coverage.incompleteToolCalls ||
    evidence.commands.some((command) => command.unconfirmed)
      ? { incompleteKinds: incompleteKindsOf(run) }
      : {}),
  };
}

/**
 * `readRunEvidence` over the chat's whole history, read in bounded pages of
 * the same scan instead of stopping at one. Each page re-checks ownership and
 * the deletion fence; the run's marker and subagents are read after the last
 * page. A chat longer than `MAX_HISTORY_PAGES` pages, or whose stored text
 * passes `MAX_HISTORY_TEXT_CHARS`, is still truncated.
 * The evidence, coverage and refusals are otherwise those of
 * `readRunEvidence`, which returns the same result for a chat one page holds.
 */
export const readRunHistoryEvidence = action({
  args: { ...runArgs, triggerRun: v.optional(triggerRunValidator) },
  returns: runEvidenceResult,
  handler: async (ctx, args): Promise<Infer<typeof runEvidenceResult>> => {
    authorizeEgressReview(args.serviceKey);
    assertTriggerRun(args.triggerRun);
    return readRunHistory(ctx, args, {
      triggerRun: args.triggerRun,
      crossRootGuard: false,
    });
  },
});

// --- Account activity --------------------------------------------------------
//
// Used when no server-recorded acquisition links the burst's verified
// workspace to a chat and run, and by the on-demand burst-activity
// reassessment of an existing case. Messages do not record a workspace, so
// nothing read here shows which activity, if any, caused the burst.

/** Context before the burst; later rows count only if they started by its end. */
const ACTIVITY_LOOKBACK_MS = 24 * 60 * 60_000;
/** Account activity is read only for a recent burst, never an old window. */
const MAX_ACTIVITY_BURST_AGE_MS = 24 * 60 * 60_000;
const MAX_ACTIVITY_CHAT_SCAN = 20;
const MAX_BURST_CHAT_DISCOVERY = 4 * MAX_ACTIVITY_CHAT_SCAN;
const MAX_ACTIVITY_CHATS = 3;
const MAX_ACTIVITY_ROWS_PER_CHAT = 80;
const MAX_ACTIVITY_CHAT_BYTES = 1_536 * 1024;
/** Shared by every chat and message document this query reads. */
const MAX_ACTIVITY_BYTES = 6 * 1024 * 1024;
const MAX_ACTIVITY_USER_MESSAGES = 15;
const MAX_ACTIVITY_COMMANDS = 40;
/**
 * Burst mode: an assistant row is saved when its run saves, so a run that
 * spanned the burst may store its row after it. Rows created later than this,
 * plus clock skew, after the burst minute are not read.
 */
export const MAX_BURST_SAVE_DELAY_MS = 30 * 60_000;
/**
 * Burst mode reads the account's rows saved from the burst until the latest
 * save first, to find chats whose runs may have spanned it before the
 * update-order scan. Counted against the shared byte budget.
 */
const MAX_BURST_DISCOVERY_ROWS = 2 * MAX_ACTIVITY_ROWS_PER_CHAT;
const MAX_BURST_DISCOVERY_BYTES = MAX_ACTIVITY_CHAT_BYTES;

type ActivityWindow = {
  userId: string;
  windowStart: number;
  windowEnd: number;
};

/**
 * Burst mode of the account activity read. Messages are read only up to
 * `latestSave`, so rows saved after the burst cannot consume the bounded
 * reads, and a run is selected only when its persisted timing overlaps the
 * burst and its chat no longer marks it active. Online mode reads every row
 * since the start of the window and selects runs that finished in it.
 */
type BurstScope = Burst & { latestSave: number };

type RunActivity = {
  /** Earliest start of the run's rows that were read. */
  start: number;
  end: number;
  /** Earliest recorded start of any of its rows, read or not. */
  earliest: number;
  /** Some row has no recorded start. */
  unstarted: boolean;
  /** Some row has no recorded duration. */
  untimed: boolean;
  commands: Command[];
  incomplete: number;
};

/** Burst timing of the runs one chat read showed; closed counts only. */
type BurstTiming = {
  overlappingRuns: number;
  unplacedRuns: number;
  lateSave: boolean;
};

function burstOverlap(
  burst: BurstScope,
  run: RunActivity,
  active: boolean,
): Overlap {
  if (run.unstarted) return "unknown";
  return overlap(
    burst,
    run.earliest,
    active ? "open" : run.untimed ? undefined : run.end,
  );
}

/**
 * One owned chat's started commands from Agent runs that ran in the window,
 * and its user text from the same window. A chat without such a command
 * returns nothing, so uncorroborated text is never read out.
 */
async function readChatActivity(
  ctx: QueryCtx,
  window: ActivityWindow,
  chat: Doc<"chats">,
  budget: { bytes: number },
  burst?: BurstScope,
) {
  const rows: Doc<"messages">[] = [];
  let truncated = false;
  let chatBytes = 0;
  let scannedRows = 0;
  for await (const row of ctx.db
    .query("messages")
    .withIndex("by_chat_id", (q) => {
      const range = q
        .eq("chat_id", chat.id)
        .gte("_creationTime", window.windowStart);
      return burst ? range.lte("_creationTime", burst.latestSave) : range;
    })
    .order("desc")) {
    const size = getDocumentSize(row);
    if (
      scannedRows >= MAX_ACTIVITY_ROWS_PER_CHAT ||
      chatBytes + size > MAX_ACTIVITY_CHAT_BYTES ||
      budget.bytes + size > MAX_ACTIVITY_BYTES
    ) {
      // The query already fetched this row. Charge the shared burst budget
      // even when a per-chat limit prevents using it.
      if (burst) budget.bytes += size;
      truncated = true;
      break;
    }
    scannedRows++;
    chatBytes += size;
    budget.bytes += size;
    if (row.user_id === window.userId) rows.push(row);
  }
  rows.reverse();

  const runs = new Map<string, RunActivity>();
  for (const row of rows) {
    const start = row.generation_started_at;
    const duration = row.generation_time_ms;
    const id = row.trigger_run_id;
    if (row.role !== "assistant" || !id) continue;
    const activity = runs.get(id) ?? {
      start: Infinity,
      end: -Infinity,
      earliest: Infinity,
      unstarted: false,
      untimed: false,
      commands: [],
      incomplete: 0,
    };
    runs.set(id, activity);
    if (typeof start === "number")
      activity.earliest = Math.min(activity.earliest, start);
    else activity.unstarted = true;
    if (typeof duration !== "number") activity.untimed = true;
    if (
      typeof start !== "number" ||
      typeof duration !== "number" ||
      // Burst mode places the whole run by its timing instead.
      (!burst &&
        (start + duration < window.windowStart ||
          start + duration > window.windowEnd))
    ) {
      activity.incomplete++;
      continue;
    }
    // Advisory context only: older rows keep their structured receipts.
    const read = startedCommands(row, { requireAttestation: false });
    activity.start = Math.min(start, activity.start);
    activity.end = Math.max(start + duration, activity.end);
    activity.commands.push(...read.commands);
    activity.incomplete += read.incomplete;
  }

  const timing: BurstTiming = {
    overlappingRuns: 0,
    unplacedRuns: 0,
    lateSave: false,
  };
  let candidates = [...runs];
  if (burst) {
    candidates = candidates.filter(([id, run]) => {
      const active = chat.active_trigger_run_id === id;
      const status = burstOverlap(burst, run, active);
      if (status === "unknown") timing.unplacedRuns++;
      if (status === "overlaps") timing.overlappingRuns++;
      // Only a finished run with complete persisted timing can be selected.
      return status === "overlaps" && !active && !run.untimed;
    });
  }
  // A run that spanned the burst can save rows after the read range. The
  // first row past it shows whether the next save could belong to such a run.
  let lateRunId: string | undefined;
  if (burst && !truncated && budget.bytes < MAX_ACTIVITY_BYTES) {
    const later = await ctx.db
      .query("messages")
      .withIndex("by_chat_id", (q) =>
        q.eq("chat_id", chat.id).gt("_creationTime", burst.latestSave),
      )
      .order("asc")
      .first();
    if (later) budget.bytes += getDocumentSize(later);
    const laterStart = later?.generation_started_at;
    if (
      later?.user_id === window.userId &&
      later.role === "assistant" &&
      later.trigger_run_id &&
      !(
        typeof laterStart === "number" &&
        laterStart > burst.burstEnd + CLOCK_SKEW_MS
      )
    )
      lateRunId = later.trigger_run_id;
  }

  // Only the selected run's commands support the finding. Historical triage
  // can also show earlier user turns as context for the selected request.
  const selected = candidates
    .filter(([, run]) => run.commands.length)
    .sort(([, a], [, b]) => b.start - a.start)[0];
  timing.lateSave = lateRunId !== undefined && lateRunId !== selected?.[0];
  if (!selected) return { activity: null, truncated, timing };
  const [runId, { start, commands, incomplete }] = selected;
  // Another run's reply in the read marks where the current request began.
  const boundary = rows.findLast(
    (row) =>
      row.role === "assistant" &&
      row.trigger_run_id !== runId &&
      row._creationTime < start,
  );
  const previousAssistant = boundary?._creationTime ?? window.windowStart - 1;

  let omittedContext = 0;
  const users = rows.flatMap((row) => {
    if (row.role !== "user" || row.is_hidden || row._creationTime > start)
      return [];
    const priorTurn = row._creationTime <= previousAssistant;
    if ((!burst && priorTurn) || row.update_time > start) {
      omittedContext++;
      return [];
    }
    const text = userText(row.parts);
    return text
      ? [
          {
            messageId: row.id,
            ...(priorTurn ? { priorTurn } : {}),
            ...clip(text),
          },
        ]
      : [];
  });

  // Context before the window is never read out, so a chat that has any is
  // reported as truncated rather than complete.
  let earlierHistory = true;
  let reachedWindowStart = false;
  let earlierRunRowOmitted = false;
  if (!truncated && budget.bytes < MAX_ACTIVITY_BYTES) {
    const earlier = await ctx.db
      .query("messages")
      .withIndex("by_chat_id", (q) =>
        q.eq("chat_id", chat.id).lt("_creationTime", window.windowStart),
      )
      .order("desc")
      .first();
    if (earlier) budget.bytes += getDocumentSize(earlier);
    earlierHistory = earlier !== null;
    reachedWindowStart = true;
    earlierRunRowOmitted =
      !!burst &&
      earlier?.user_id === window.userId &&
      earlier.role === "assistant" &&
      earlier.trigger_run_id === runId;
  }
  // Burst mode: the history gap is only context older than the lookback when
  // every row of the window was read without a row or byte limit and the
  // current request's boundary is among them. The gap is still reported.
  const beforeLookbackOnly =
    !!burst &&
    reachedWindowStart &&
    earlierHistory &&
    !earlierRunRowOmitted &&
    boundary !== undefined;

  const keptUsers = users.slice(-MAX_ACTIVITY_USER_MESSAGES);
  const keptCommands = commands.slice(-MAX_ACTIVITY_COMMANDS);
  const activity = {
    latestCommandStart: start,
    ...(beforeLookbackOnly ? { historyGap: "before_lookback" as const } : {}),
    chat: {
      chatId: chat.id,
      runIds: [runId],
      userMessages:
        burst && keptUsers.every((message) => message.priorTurn)
          ? []
          : keptUsers,
      commands: keptCommands,
      coverage: {
        rawReads: scannedRows,
        historyTruncated: earlierHistory,
        userMessagesOmitted: omittedContext + users.length - keptUsers.length,
        commandsOmitted:
          commands.length -
          keptCommands.length +
          Number(lateRunId === runId) +
          Number(earlierRunRowOmitted),
        incompleteToolCalls: incomplete,
        runActive: chat.active_trigger_run_id === runId,
      },
    },
  };
  return { activity, truncated, timing };
}

/**
 * Burst mode: owned chats with an assistant row of this account saved from
 * the burst start until `latestSave` whose persisted timing overlaps the
 * burst. Rows with unknown timing, earlier intermediate saves, and later
 * saves are left to the update-order scan. `truncated` means a row, byte or
 * chat limit stopped discovery before the end of the range.
 */
async function prioritizedBurstChats(
  ctx: QueryCtx,
  userId: string,
  burst: BurstScope,
  budget: { bytes: number },
) {
  const chatIds = new Set<string>();
  let rows = 0;
  let bytes = 0;
  let truncated = false;
  for await (const row of ctx.db
    .query("messages")
    .withIndex("by_user_id", (q) =>
      q
        .eq("user_id", userId)
        .gte("_creationTime", burst.burstStart - CLOCK_SKEW_MS)
        .lte("_creationTime", burst.latestSave),
    )
    .order("asc")) {
    const size = getDocumentSize(row);
    if (
      rows >= MAX_BURST_DISCOVERY_ROWS ||
      bytes + size > MAX_BURST_DISCOVERY_BYTES ||
      budget.bytes + size > MAX_ACTIVITY_BYTES
    ) {
      budget.bytes += size;
      truncated = true;
      break;
    }
    rows++;
    bytes += size;
    budget.bytes += size;
    if (
      row.role !== "assistant" ||
      !row.trigger_run_id ||
      chatIds.has(row.chat_id)
    )
      continue;
    const start = row.generation_started_at;
    const duration = row.generation_time_ms;
    const end =
      typeof start === "number" && typeof duration === "number"
        ? start + duration
        : undefined;
    if (overlap(burst, start, end) !== "overlaps") continue;
    if (chatIds.size >= MAX_ACTIVITY_CHAT_SCAN) {
      truncated = true;
      break;
    }
    chatIds.add(row.chat_id);
  }
  const chats: Doc<"chats">[] = [];
  for (const chatId of chatIds) {
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", chatId))
      .unique();
    if (!chat) continue;
    budget.bytes += getDocumentSize(chat);
    if (budget.bytes >= MAX_ACTIVITY_BYTES) {
      truncated = true;
      break;
    }
    // The update-order scan applies the same ownership and creation checks.
    if (
      chat.user_id === userId &&
      !chat.deletion_started_at &&
      chat._creationTime <= burst.burstEnd + CLOCK_SKEW_MS
    )
      chats.push(chat);
  }
  return { chats, truncated };
}

/**
 * Reads chats the account updated since the start of the window, newest
 * first, within the shared chat, row and byte limits. In burst mode, chats
 * found by `prioritizedBurstChats` are read first, the update-order scan
 * fills the remaining chat reads, and chats created after the burst are
 * skipped without reading their messages.
 */
async function collectAccountActivity(
  ctx: QueryCtx,
  window: ActivityWindow,
  burst?: BurstScope,
) {
  // A chat active during the window was updated at or after its start.
  const chatQuery = ctx.db
    .query("chats")
    .withIndex("by_user_and_updated", (q) =>
      q.eq("user_id", window.userId).gte("update_time", window.windowStart),
    )
    .order("desc");
  let scanTruncated = false;
  const budget = { bytes: 0 };
  let chatsAfterBurst = 0;

  const found: NonNullable<
    Awaited<ReturnType<typeof readChatActivity>>["activity"]
  >[] = [];
  let chatsScanned = 0;
  let chatsWithoutCommands = 0;
  const timing: BurstTiming = {
    overlappingRuns: 0,
    unplacedRuns: 0,
    lateSave: false,
  };
  const readChats = async (chats: Doc<"chats">[]) => {
    for (const chat of chats) {
      if (chat.user_id !== window.userId || chat.deletion_started_at) continue;
      if (budget.bytes >= MAX_ACTIVITY_BYTES) {
        scanTruncated = true;
        break;
      }
      chatsScanned++;
      const read = await readChatActivity(ctx, window, chat, budget, burst);
      scanTruncated ||= read.truncated;
      timing.overlappingRuns += read.timing.overlappingRuns;
      timing.unplacedRuns += read.timing.unplacedRuns;
      timing.lateSave ||= read.timing.lateSave;
      if (read.activity) found.push(read.activity);
      else if (!read.truncated) chatsWithoutCommands++;
    }
  };

  if (burst) {
    // Prioritized chats are read before the update-order scan can use the
    // chat reads or the byte budget.
    const prioritized = await prioritizedBurstChats(
      ctx,
      window.userId,
      burst,
      budget,
    );
    scanTruncated ||= prioritized.truncated;
    await readChats(prioritized.chats);
    const prioritizedIds = new Set(prioritized.chats.map((chat) => chat.id));
    const scanned: Doc<"chats">[] = [];
    let visited = 0;
    for await (const chat of chatQuery) {
      if (
        chatsScanned + scanned.length >= MAX_ACTIVITY_CHAT_SCAN ||
        visited >= MAX_BURST_CHAT_DISCOVERY
      ) {
        scanTruncated = true;
        break;
      }
      visited++;
      budget.bytes += getDocumentSize(chat);
      if (budget.bytes >= MAX_ACTIVITY_BYTES) {
        scanTruncated = true;
        break;
      }
      if (prioritizedIds.has(chat.id)) continue;
      // A chat created later cannot have hosted an overlapping run. Skip its
      // metadata without using one of the bounded message reads.
      if (chat._creationTime > burst.burstEnd + CLOCK_SKEW_MS) {
        chatsAfterBurst++;
        continue;
      }
      scanned.push(chat);
    }
    await readChats(scanned);
  } else {
    const chats = await chatQuery.take(MAX_ACTIVITY_CHAT_SCAN + 1);
    scanTruncated = chats.length > MAX_ACTIVITY_CHAT_SCAN;
    const scanned = chats.slice(0, MAX_ACTIVITY_CHAT_SCAN);
    for (const chat of scanned) budget.bytes += getDocumentSize(chat);
    await readChats(scanned);
  }
  // The chats whose commands started closest to the end of the burst.
  found.sort((a, b) => b.latestCommandStart - a.latestCommandStart);
  return {
    found,
    chatsScanned,
    chatsWithoutCommands,
    chatsAfterBurst,
    scanTruncated,
    timing,
  };
}

/**
 * Burst mode for the on-demand advisory reassessment of one existing case,
 * whose caller derives the account and burst from the decrypted record. It
 * reads the same account-owned chats and limits as `readAccountActivity`,
 * first those with a row saved near the burst, but only messages created by
 * `MAX_BURST_SAVE_DELAY_MS` after the burst, and returns at most one
 * candidate: the most recently started finished run whose persisted timing
 * overlaps the burst and that started a terminal command, with its own
 * commands and pre-start user messages. `historyGap: "before_lookback"`
 * marks a candidate whose history is truncated only by chat rows older than
 * the lookback. The candidate is never shown to have caused the burst.
 * Content exclusions, edited-after-start exclusion and the deletion fence
 * are unchanged.
 */
export async function collectBurstActivity(
  ctx: QueryCtx,
  args: Burst & { userId: string },
) {
  assertBurst(args);
  if (await isUserDeletionFenced(ctx.db, args.userId))
    return { status: "unavailable" as const };
  const burst: BurstScope = {
    burstStart: args.burstStart,
    burstEnd: args.burstEnd,
    latestSave: args.burstEnd + MAX_BURST_SAVE_DELAY_MS + CLOCK_SKEW_MS,
  };
  const scan = await collectAccountActivity(
    ctx,
    {
      userId: args.userId,
      windowStart: args.burstStart - ACTIVITY_LOOKBACK_MS,
      windowEnd: args.burstEnd + CLOCK_SKEW_MS,
    },
    burst,
  );
  const [best] = scan.found;
  const selection = {
    chatsScanned: scan.chatsScanned,
    chatsAfterBurst: scan.chatsAfterBurst,
    scanTruncated: scan.scanTruncated,
    otherOverlappingRuns: scan.timing.overlappingRuns - (best ? 1 : 0),
    unplacedRuns: scan.timing.unplacedRuns,
    lateSave: scan.timing.lateSave,
  };
  if (!best)
    return {
      status: "ok" as const,
      candidate: { status: "none" as const },
      selection,
    };
  const { historyGap } = best;
  const { chatId, runIds, userMessages, commands, coverage } = best.chat;
  const [runId] = runIds;
  if (
    await subagentMayOverlap(ctx, {
      ...burst,
      userId: args.userId,
      chatId,
      runId,
    })
  )
    return {
      status: "ok" as const,
      candidate: { status: "subagent_overlap" as const },
      selection,
    };
  return {
    status: "ok" as const,
    candidate: {
      status: "found" as const,
      runId,
      userMessages,
      commands,
      coverage,
      ...(historyGap ? { historyGap } : {}),
    },
    selection,
  };
}

/**
 * Bounded recent activity of one verified account for a burst that no
 * acquisition links to a chat and run. It reads chats the account updated
 * since the start of the window, newest first, and returns at most a few
 * chats whose Agent runs recorded a started terminal command in the window,
 * each with only its own user text and those command inputs. Hidden, system,
 * reasoning and tool output content, files, deleted chats, and rows of other
 * accounts are never returned.
 *
 * Scoped to one case: it reads nothing once the case for `reference` exists,
 * so a sustained burst cannot repeat the read.
 */
export const readAccountActivity = query({
  args: {
    serviceKey: v.string(),
    attributionProof: v.string(),
    userId: v.string(),
    reference: v.string(),
    burstStart: v.number(),
    burstEnd: v.number(),
  },
  returns: v.union(
    v.object({ status: v.literal("case_exists") }),
    v.object({ status: v.literal("unavailable") }),
    v.object({
      status: v.literal("ok"),
      windowStart: v.number(),
      windowEnd: v.number(),
      chats: v.array(
        v.object({
          chatId: v.string(),
          runIds: v.array(v.string()),
          userMessages: v.array(userMessageValidator),
          commands: v.array(commandValidator),
          coverage: coverageValidator,
        }),
      ),
      coverage: v.object({
        chatsScanned: v.number(),
        chatsWithoutCommands: v.number(),
        chatsOmitted: v.number(),
        scanTruncated: v.boolean(),
      }),
    }),
  ),
  handler: async (ctx, args) => {
    authorizeEgressReview(args.serviceKey);
    const { serviceKey: _serviceKey, attributionProof, ...subject } = args;
    const deployment = process.env.CONVEX_CLOUD_URL;
    if (
      !deployment ||
      !(await verifyServiceArgs(
        {
          deployment,
          name: "egressAbuseReview:readAccountActivity",
          type: "query",
        },
        { ...subject, serviceKey: attributionProof },
        process.env.CONVEX_SERVICE_ROLE_KEY,
      ))
    )
      throw new Error("Unauthorized: Invalid account attribution proof");
    assertBurst(args);
    if (!REFERENCE.test(args.reference))
      throw new Error("Invalid review case identity");
    const now = Date.now();
    if (
      args.burstEnd > now + CLOCK_SKEW_MS ||
      args.burstStart < now - MAX_ACTIVITY_BURST_AGE_MS
    )
      throw new Error("Invalid burst window");
    const existing = await ctx.db
      .query("abuse_cases")
      .withIndex("by_reference", (q) => q.eq("reference", args.reference))
      .unique();
    if (existing) return { status: "case_exists" as const };
    if (await isUserDeletionFenced(ctx.db, args.userId))
      return { status: "unavailable" as const };

    const window: ActivityWindow = {
      userId: args.userId,
      windowStart: args.burstStart - ACTIVITY_LOOKBACK_MS,
      windowEnd: args.burstEnd + CLOCK_SKEW_MS,
    };
    const { found, chatsScanned, chatsWithoutCommands, scanTruncated } =
      await collectAccountActivity(ctx, window);
    const kept = found.slice(0, MAX_ACTIVITY_CHATS);
    return {
      status: "ok" as const,
      windowStart: window.windowStart,
      windowEnd: window.windowEnd,
      chats: kept.map(({ chat }) => chat),
      coverage: {
        chatsScanned,
        chatsWithoutCommands,
        chatsOmitted: found.length - kept.length,
        scanTruncated,
      },
    };
  },
});

const {
  createdAt: _createdAt,
  expiresAt: _expiresAt,
  ...receiptArgs
} = egressReviewReceiptFields;
const {
  digest: _digest,
  reference: _reference,
  caseOutcome: _caseOutcome,
  ...caseReceiptArgs
} = receiptArgs;

/**
 * Creates the operator case once per reference. An existing case, including
 * any operator review, notes, status or erasure, is never changed. The receipt
 * is optional for workers deployed before case receipts were added.
 */
export const recordCase = mutation({
  args: {
    serviceKey: v.string(),
    reference: v.string(),
    digest: v.string(),
    ciphertext: v.string(),
    receipt: v.optional(
      v.object({
        ...caseReceiptArgs,
        decision: v.union(
          v.literal("keep_active"),
          v.literal("enforcement_pending"),
        ),
      }),
    ),
  },
  returns: v.object({
    outcome: v.union(v.literal("created"), v.literal("existing")),
  }),
  handler: async (ctx, args) => {
    authorizeEgressReview(args.serviceKey);
    if (!REFERENCE.test(args.reference) || !DIGEST.test(args.digest))
      throw new Error("Invalid review case identity");
    boundedAbuseCiphertext(args.ciphertext, true);
    const existing = await ctx.db
      .query("abuse_cases")
      .withIndex("by_reference", (q) => q.eq("reference", args.reference))
      .unique();
    if (existing) return { outcome: "existing" as const };
    const now = Date.now();
    const caseId = await ctx.db.insert("abuse_cases", {
      reference: args.reference,
      digest: args.digest,
      kind: "abuse",
      ciphertext: args.ciphertext,
      status: "new",
      revision: 0,
      // Ordinary retention: the operator can erase after resolution.
      evidenceHold: false,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("abuse_events", {
      caseId,
      actor: ACTOR,
      kind: "received",
      createdAt: now,
    });
    if (args.receipt) {
      await insertReceipt(
        ctx,
        {
          ...args.receipt,
          digest: args.digest,
          ...(args.receipt.decision === "enforcement_pending"
            ? { reference: args.reference }
            : {}),
          caseOutcome: "created",
        },
        now,
      );
    }
    return { outcome: "created" as const };
  },
});

/**
 * Stores a no-case receipt for owner summaries. Accepts standalone case
 * receipts from earlier workers during deployment.
 */
export const recordReceipt = mutation({
  args: { serviceKey: v.string(), ...receiptArgs },
  returns: v.object({
    outcome: v.union(v.literal("created"), v.literal("existing")),
    confirmedLegitimate: v.optional(v.literal(true)),
  }),
  handler: async (ctx, { serviceKey, ...receipt }) => {
    authorizeEgressReview(serviceKey);
    if (
      !DIGEST.test(receipt.digest) ||
      receipt.decision === "block_applied" ||
      (receipt.reference !== undefined &&
        (!REFERENCE.test(receipt.reference) ||
          receipt.decision !== "enforcement_pending"))
    )
      throw new Error("Invalid review receipt");
    return await insertReceipt(ctx, receipt);
  },
});

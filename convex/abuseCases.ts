import { ConvexError, v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./lib/serviceFunctions";
import {
  abuseCase,
  abuseContainment,
  abuseEvent,
  abuseStatus,
  abuseTransport,
} from "./lib/abuseValidators";
import {
  assertAbuseOperator as operator,
  boundedAbuseCiphertext as boundedCiphertext,
  releaseLocalAccess,
} from "./lib/abuseResponse";
import {
  queueRestorationNotice,
  queueSuspensionNotice,
} from "./lib/suspensionNotices";
import type { Doc, Id } from "./_generated/dataModel";
import { resolvedHoldFields } from "./lib/evidenceHolds";
import { settleFindingCheck } from "./findingIndependentChecks";
import { MAX_SUBAGENTS_PER_PARENT_RUN } from "../lib/ai/subagents/contracts";

const operatorArgs = { serviceKey: v.string(), actor: v.string() };
const caseArgs = { ...operatorArgs, reference: v.string() };
const revisionArgs = { ...caseArgs, expectedRevision: v.number() };
// The HTTP operation has a five-minute hard runtime limit. A longer lease lets
// an interrupted operation be retried without overlapping its previous owner.
const OPERATION_LEASE_MS = 10 * 60_000;
async function findCase(ctx: QueryCtx | MutationCtx, reference: string) {
  const row = await ctx.db
    .query("abuse_cases")
    .withIndex("by_reference", (q) => q.eq("reference", reference))
    .unique();
  if (!row) throw new Error("Abuse case unavailable");
  return row;
}
function current(row: Doc<"abuse_cases">, revision: number) {
  if (row.revision !== revision)
    throw new Error("Abuse case changed; reload before acting");
}
async function event(
  ctx: MutationCtx,
  row: Doc<"abuse_cases">,
  actor: string,
  kind: Doc<"abuse_events">["kind"],
  ciphertext?: string,
) {
  if (ciphertext !== undefined) boundedCiphertext(ciphertext);
  await ctx.db.insert("abuse_events", {
    caseId: row._id,
    actor,
    kind,
    ...(ciphertext ? { ciphertext } : {}),
    createdAt: Date.now(),
  });
}

// Older web deployments use this name while the new intake rolls out.
// Both paths queue email; neither creates another case.
export { receive } from "./abuseIntake";

export const list = query({
  args: {
    ...operatorArgs,
    status: abuseStatus,
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(
      v.object({
        reference: v.string(),
        kind: v.union(v.literal("abuse"), v.literal("appeal")),
        status: abuseStatus,
        createdAt: v.number(),
        updatedAt: v.number(),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const result = await ctx.db
      .query("abuse_cases")
      .withIndex("by_status", (q) => q.eq("status", args.status))
      .order("desc")
      .paginate({
        cursor: args.paginationOpts.cursor,
        numItems: Math.min(50, Math.max(1, args.paginationOpts.numItems)),
      });
    return {
      isDone: result.isDone,
      continueCursor: result.continueCursor,
      page: result.page.map(
        ({ reference, kind, status, createdAt, updatedAt }) => ({
          reference,
          kind,
          status,
          createdAt,
          updatedAt,
        }),
      ),
    };
  },
});

export const read = mutation({
  args: { ...caseArgs, paginationOpts: paginationOptsValidator },
  returns: v.object({
    case: abuseCase,
    restrictionStatus: v.union(
      v.literal("active"),
      v.literal("resolved"),
      v.null(),
    ),
    events: v.array(abuseEvent),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const row = await findCase(ctx, args.reference);
    const restriction = row.containment
      ? await ctx.db
          .query("user_suspensions")
          .withIndex("by_user_and_source", (q) =>
            q
              .eq("user_id", row.containment!.userId)
              .eq("source_id", `abuse:${row.reference}`),
          )
          .unique()
      : null;
    const events = await ctx.db
      .query("abuse_events")
      .withIndex("by_caseId", (q) => q.eq("caseId", row._id))
      .order("desc")
      .paginate({
        ...args.paginationOpts,
        numItems: Math.min(50, Math.max(1, args.paginationOpts.numItems)),
      });
    await event(ctx, row, args.actor, "read");
    return {
      case: row,
      restrictionStatus:
        restriction?.category === "security_abuse" &&
        restriction.source === "support"
          ? restriction.status
          : null,
      events: events.page,
      isDone: events.isDone,
      continueCursor: events.continueCursor,
    };
  },
});

export const annotate = mutation({
  args: {
    ...revisionArgs,
    kind: v.union(
      v.literal("allegation"),
      v.literal("verified_fact"),
      v.literal("decision"),
    ),
    ciphertext: v.string(),
  },
  returns: v.number(),
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const row = await findCase(ctx, args.reference);
    current(row, args.expectedRevision);
    if (!row.ciphertext) throw new Error("Case evidence has been deleted");
    await event(ctx, row, args.actor, args.kind, args.ciphertext);
    await ctx.db.patch(row._id, {
      revision: row.revision + 1,
      status: row.status === "new" ? "reviewing" : row.status,
      updatedAt: Date.now(),
    });
    return row.revision + 1;
  },
});

export const beginContainment = mutation({
  args: {
    ...revisionArgs,
    userId: v.string(),
    chatId: v.string(),
    runId: v.string(),
    transport: abuseTransport,
    preserveSnapshot: v.boolean(),
    sandboxId: v.optional(v.string()),
    region: v.optional(v.string()),
    decision: v.string(),
    operationToken: v.string(),
  },
  returns: abuseCase,
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const row = await findCase(ctx, args.reference);
    current(row, args.expectedRevision);
    if (
      !["new", "reviewing", "needs_followup"].includes(row.status) ||
      row.containment
    )
      throw new Error(
        "Containment already recorded; inspect or retry the existing operation",
      );
    const verified = await ctx.db
      .query("abuse_events")
      .withIndex("by_caseId_and_kind", (q) =>
        q.eq("caseId", row._id).eq("kind", "verified_fact"),
      )
      .first();
    if (!verified)
      throw new Error("Record verified attribution facts before containment");
    // A late-report response on this same case already owns the account; other
    // cases still cannot start competing containment.
    if (
      row.activeContainmentUserId &&
      row.activeContainmentUserId !== args.userId
    )
      throw new Error("Containment scope cannot change");
    const competingCase = await ctx.db
      .query("abuse_cases")
      .withIndex("by_active_containment_user", (q) =>
        q.eq("activeContainmentUserId", args.userId),
      )
      .first();
    if (competingCase && competingCase._id !== row._id)
      throw new Error(
        "Review the existing active containment case for this account",
      );
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .unique();
    if (
      !chat ||
      chat.user_id !== args.userId ||
      chat.active_trigger_run_id !== args.runId ||
      chat.deletion_started_at
    )
      throw new ConvexError({
        code: "ABUSE_ACTIVE_ROOT_CHANGED",
        message: "Run ownership changed; inspect before acting",
      });
    if (args.transport === "cloud" && (!args.sandboxId || !args.region))
      throw new Error("Cloud workspace identity required");
    const children = await ctx.db
      .query("subagent_runs")
      .withIndex("by_user_chat_and_parent_run", (q) =>
        q
          .eq("user_id", args.userId)
          .eq("chat_id", args.chatId)
          .eq("parent_trigger_run_id", args.runId),
      )
      .take(MAX_SUBAGENTS_PER_PARENT_RUN + 1);
    if (children.length > MAX_SUBAGENTS_PER_PARENT_RUN)
      throw new Error("Child scope exceeds the supported bound");
    const now = Date.now();
    const containment = {
      userId: args.userId,
      chatId: args.chatId,
      runId: args.runId,
      transport: args.transport,
      snapshotRequested: args.transport === "cloud" && args.preserveSnapshot,
      snapshotReviewPending:
        args.transport === "cloud" && args.preserveSnapshot,
      ...(args.transport === "cloud" && args.preserveSnapshot
        ? { snapshotName: `abuse-${row.reference.toLowerCase()}` }
        : {}),
      childRunIds: children.flatMap((child) =>
        child.trigger_run_id ? [child.trigger_run_id] : [],
      ),
      ...(chat.active_agent_approval_session_id
        ? { approvalSessionId: chat.active_agent_approval_session_id }
        : {}),
      ...(args.sandboxId ? { sandboxId: args.sandboxId } : {}),
      ...(args.region ? { region: args.region } : {}),
      processState: "unconfirmed" as const,
      triggerState: "unconfirmed" as const,
      workspaceState:
        args.transport === "cloud"
          ? ("unconfirmed" as const)
          : ("not_applicable" as const),
    };
    const sourceId = `abuse:${row.reference}`;
    const existingRestriction = await ctx.db
      .query("user_suspensions")
      .withIndex("by_user_and_source", (q) =>
        q.eq("user_id", args.userId).eq("source_id", sourceId),
      )
      .unique();
    if (
      existingRestriction &&
      (existingRestriction.category !== "security_abuse" ||
        existingRestriction.source !== "support")
    )
      throw new Error("Restriction source conflicts with this case");
    const newlyRestricted =
      existingRestriction?.status !== "active" && !row.activeContainmentUserId;
    const restriction = {
      status: "active" as const,
      category: "security_abuse" as const,
      source: "support" as const,
      source_id: sourceId,
      source_reason: "reviewed_abuse_case",
      updated_at: now,
      source_created_at: now,
    };
    const suspensionId =
      existingRestriction?._id ??
      (await ctx.db.insert("user_suspensions", {
        ...restriction,
        user_id: args.userId,
        created_at: now,
      }));
    if (existingRestriction?.status === "resolved") {
      await ctx.db.patch(suspensionId, {
        ...restriction,
        resolved_at: undefined,
        hold_release_at: undefined,
        hold_until: undefined,
        resolved_reason: undefined,
      });
    }
    for (const child of children) {
      if (["queued", "running", "finalizing"].includes(child.status)) {
        const end = {
          status: "canceled" as const,
          cancel_reason: "reviewed_security_abuse",
          completed_at: now,
          updated_at: now,
        };
        await ctx.db.patch(child._id, end);
        await settleFindingCheck(ctx, child, end);
      }
    }
    await event(ctx, row, args.actor, "containment_started", args.decision);
    await ctx.db.patch(row._id, {
      containment,
      activeContainmentUserId: args.userId,
      status: "containing",
      evidenceHold: true,
      operationToken: args.operationToken,
      operationExpiresAt: now + OPERATION_LEASE_MS,
      revision: row.revision + 1,
      updatedAt: now,
    });
    // A ban email warns the account holder, who could then destroy workspace
    // evidence. A requested snapshot is preserved first; see
    // queueNoticeAfterPreservation.
    if (newlyRestricted && !containment.snapshotRequested)
      await queueSuspensionNotice(ctx, suspensionId);
    return (await ctx.db.get(row._id))!;
  },
});

/**
 * Queue the ban email that beginContainment deferred, once its requested
 * snapshot is durable or an operator explicitly waived it. A late-report
 * response on the case (which must precede containment) owned the account's
 * notice, so containment never adds one. queueSuspensionNotice keeps at most
 * one notice per restriction, so retries and repeated records schedule
 * nothing new.
 */
async function queueNoticeAfterPreservation(
  ctx: MutationCtx,
  row: Doc<"abuse_cases">,
  containment: Doc<"abuse_cases">["containment"],
) {
  if (!containment) return;
  if (containment.snapshotRequested && !containment.snapshotId) return;
  const response = await ctx.db
    .query("abuse_responses")
    .withIndex("by_caseId", (q) => q.eq("caseId", row._id))
    .unique();
  if (response) return;
  const { userId } = containment;
  const restriction = await ctx.db
    .query("user_suspensions")
    .withIndex("by_user_and_source", (q) =>
      q.eq("user_id", userId).eq("source_id", `abuse:${row.reference}`),
    )
    .unique();
  if (
    restriction?.category !== "security_abuse" ||
    restriction.source !== "support"
  )
    return;
  await queueSuspensionNotice(ctx, restriction._id);
}

/** Every durable step precedes the next provider mutation; retry never loses a snapshot. */
export const recordContainment = mutation({
  args: {
    ...caseArgs,
    operationToken: v.string(),
    containment: abuseContainment,
    finished: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const row = await findCase(ctx, args.reference);
    const before = row.containment;
    const next = args.containment;
    if (
      row.operationToken !== args.operationToken ||
      (row.operationExpiresAt ?? 0) <= Date.now()
    )
      throw new Error("Containment operation expired; reload before retrying");
    if (
      !before ||
      !["containing", "needs_followup"].includes(row.status) ||
      before.userId !== next.userId ||
      before.runId !== next.runId ||
      before.chatId !== next.chatId ||
      before.transport !== next.transport ||
      before.sandboxId !== next.sandboxId ||
      before.region !== next.region ||
      before.snapshotRequested !== next.snapshotRequested ||
      before.snapshotName !== next.snapshotName ||
      JSON.stringify(before.childRunIds) !== JSON.stringify(next.childRunIds) ||
      before.approvalSessionId !== next.approvalSessionId ||
      (before.snapshotId && before.snapshotId !== next.snapshotId)
    )
      throw new Error("Containment scope cannot change");
    const confirmed =
      next.processState !== "unconfirmed" &&
      next.triggerState === "stopped" &&
      next.workspaceState !== "unconfirmed";
    await ctx.db.patch(row._id, {
      containment: next,
      ...(args.finished
        ? { operationToken: undefined, operationExpiresAt: undefined }
        : {}),
      status: args.finished
        ? confirmed
          ? "contained"
          : "needs_followup"
        : "containing",
      revision: row.revision + 1,
      updatedAt: Date.now(),
    });
    await event(ctx, row, args.actor, "containment_updated");
    // The verified snapshot ID is now durable in this same transaction.
    if (next.snapshotRequested && next.snapshotId)
      await queueNoticeAfterPreservation(ctx, row, next);
    return null;
  },
});

export const resolve = mutation({
  args: { ...revisionArgs, decision: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const row = await findCase(ctx, args.reference);
    current(row, args.expectedRevision);
    if (row.status === "containing")
      throw new Error("Containment is still in progress");
    if (!row.ciphertext || row.status === "resolved")
      throw new Error("Case already resolved or evidence deleted");
    if (
      row.containment?.transport === "cloud" &&
      !["released", "restored"].includes(row.containment.workspaceState)
    )
      throw new Error(
        "Finish workspace recovery before resolving the restriction",
      );
    const response = await ctx.db
      .query("abuse_responses")
      .withIndex("by_caseId", (q) => q.eq("caseId", row._id))
      .unique();
    if (response && (response.operationExpiresAt ?? 0) > Date.now())
      throw new Error("Late-report response is still in progress");
    const lifted: Id<"user_suspensions">[] = [];
    if (row.containment) {
      const suspension = await ctx.db
        .query("user_suspensions")
        .withIndex("by_user_and_source", (q) =>
          q
            .eq("user_id", row.containment!.userId)
            .eq("source_id", `abuse:${row.reference}`),
        )
        .unique();
      if (
        suspension?.category === "security_abuse" &&
        suspension.source === "support"
      ) {
        const now = Date.now();
        await ctx.db.patch(suspension._id, {
          status: "resolved",
          resolved_at: now,
          ...(await resolvedHoldFields(ctx.db, suspension, now)),
          resolved_reason: "case_review_completed",
          updated_at: now,
        });
        lifted.push(suspension._id);
      }
    }
    if (response) {
      // Release only the exact restriction this case recorded or adopted.
      const late = await ctx.db.get(response.suspensionId);
      if (
        late?.user_id === response.userId &&
        late.source_id === response.sourceId &&
        late.category === "security_abuse" &&
        late.source === "support" &&
        late.status === "active"
      ) {
        const now = Date.now();
        await ctx.db.patch(late._id, {
          status: "resolved",
          resolved_at: now,
          ...(await resolvedHoldFields(ctx.db, late, now)),
          resolved_reason: "case_review_completed",
          updated_at: now,
        });
        lifted.push(late._id);
      }
    }
    // A containment-only case can hold the last security restriction that kept
    // an earlier late-report case's local-access block in place.
    const owner = response?.userId ?? row.containment?.userId;
    if (owner) await releaseLocalAccess(ctx, owner);
    // After every lift, so the account's last ban decides the restored email.
    for (const liftedId of lifted) await queueRestorationNotice(ctx, liftedId);
    await event(ctx, row, args.actor, "resolved", args.decision);
    await ctx.db.patch(row._id, {
      status: "resolved",
      activeContainmentUserId: undefined,
      revision: row.revision + 1,
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const setEvidenceHold = mutation({
  args: { ...revisionArgs, hold: v.boolean(), decision: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const row = await findCase(ctx, args.reference);
    current(row, args.expectedRevision);
    if (!args.hold && row.containment?.snapshotReviewPending)
      throw new Error(
        "Reconcile possible provider snapshot before releasing preservation",
      );
    if (!args.hold && row.status !== "resolved")
      throw new Error("Resolve the case before releasing preservation");
    if (!row.ciphertext) throw new Error("Case evidence has been deleted");
    await event(ctx, row, args.actor, "hold_changed", args.decision);
    await ctx.db.patch(row._id, {
      evidenceHold: args.hold,
      revision: row.revision + 1,
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const retryContainment = mutation({
  args: {
    ...revisionArgs,
    operationToken: v.string(),
    emergencyDecision: v.optional(v.string()),
  },
  returns: abuseCase,
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const row = await findCase(ctx, args.reference);
    current(row, args.expectedRevision);
    if (
      !row.containment ||
      !["containing", "needs_followup"].includes(row.status) ||
      (row.operationExpiresAt ?? 0) > Date.now()
    )
      throw new Error("Containment cannot be retried yet");
    if (args.emergencyDecision) {
      if (
        row.containment.transport !== "cloud" ||
        row.containment.snapshotId ||
        !row.containment.snapshotRequested
      )
        throw new Error(
          "Emergency stop is only for unconfirmed snapshot preservation",
        );
      await event(ctx, row, args.actor, "decision", args.emergencyDecision);
    }
    const containment = args.emergencyDecision
      ? { ...row.containment, snapshotRequested: false }
      : row.containment;
    await ctx.db.patch(row._id, {
      status: "containing",
      ...(args.emergencyDecision ? { containment } : {}),
      operationToken: args.operationToken,
      operationExpiresAt: Date.now() + OPERATION_LEASE_MS,
      revision: row.revision + 1,
      updatedAt: Date.now(),
    });
    await event(ctx, row, args.actor, "containment_started");
    // An explicit waiver ends the wait for preservation.
    if (args.emergencyDecision)
      await queueNoticeAfterPreservation(ctx, row, containment);
    return (await ctx.db.get(row._id))!;
  },
});

export const confirmLocalProcessStop = mutation({
  args: { ...revisionArgs, decision: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const row = await findCase(ctx, args.reference);
    current(row, args.expectedRevision);
    if (
      row.status !== "needs_followup" ||
      !row.containment ||
      row.containment.transport === "cloud"
    )
      throw new Error(
        "Manual confirmation is only for local or Desktop follow-up",
      );
    await event(ctx, row, args.actor, "verified_fact", args.decision);
    await ctx.db.patch(row._id, {
      containment: { ...row.containment, processState: "operator_confirmed" },
      status:
        row.containment.triggerState === "stopped"
          ? "contained"
          : "needs_followup",
      revision: row.revision + 1,
      updatedAt: Date.now(),
    });
    return null;
  },
});

/** Deliberate, bounded deletion of report/notes; audit metadata and snapshot references remain. */
export const eraseEvidence = mutation({
  args: { ...revisionArgs, confirmation: v.string() },
  returns: v.object({ more: v.boolean(), revision: v.number() }),
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const row = await findCase(ctx, args.reference);
    current(row, args.expectedRevision);
    if (
      row.status !== "resolved" ||
      row.evidenceHold ||
      args.confirmation !== row.reference
    )
      throw new Error(
        "Resolve and release preservation before deleting evidence",
      );
    const events = await ctx.db
      .query("abuse_events")
      .withIndex("by_caseId", (q) => q.eq("caseId", row._id))
      .paginate({ cursor: row.erasureCursor ?? null, numItems: 100 });
    for (const entry of events.page) {
      if (entry.ciphertext)
        await ctx.db.patch(entry._id, { ciphertext: undefined });
    }
    await ctx.db.patch(row._id, {
      ciphertext: undefined,
      erasureCursor: events.isDone ? undefined : events.continueCursor,
      revision: row.revision + 1,
      updatedAt: Date.now(),
    });
    if (events.isDone) await event(ctx, row, args.actor, "evidence_deleted");
    return { more: !events.isDone, revision: row.revision + 1 };
  },
});

export const reconcileSnapshot = mutation({
  args: { ...revisionArgs, snapshotId: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    operator(args.serviceKey, args.actor);
    const row = await findCase(ctx, args.reference);
    current(row, args.expectedRevision);
    if (
      !row.containment?.snapshotName ||
      row.status === "containing" ||
      (row.containment.snapshotId &&
        row.containment.snapshotId !== args.snapshotId)
    )
      throw new Error("Snapshot reconciliation unavailable");
    const containment = {
      ...row.containment,
      snapshotId: args.snapshotId,
      snapshotReviewPending: false,
    };
    await ctx.db.patch(row._id, {
      containment,
      revision: row.revision + 1,
      updatedAt: Date.now(),
    });
    await event(ctx, row, args.actor, "containment_updated");
    // A reconciled absence keeps waiting: a retry can still preserve it.
    if (containment.snapshotId)
      await queueNoticeAfterPreservation(ctx, row, containment);
    return null;
  },
});

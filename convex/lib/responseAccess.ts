import { z } from "zod";
import {
  RESPONSE_SERVICE,
  responseServiceKey,
} from "../../lib/abuse/service-operator";
import type { Doc } from "../_generated/dataModel";
import { assertAbuseOperator, type AbuseResponseScope } from "./abuseResponse";

// Admin-controlled delegation for one cloud report. The CLI cannot grant
// itself a scope or approve a plan by supplying fields in the case file.
const scope = z.strictObject({
  reference: z.string().regex(/^AB-[a-f0-9-]{36}$/),
  userId: z.string().min(1).max(160),
  chatId: z.string().min(1).max(160),
  runId: z.string().regex(/^run_[a-zA-Z0-9]+$/),
  expiresAt: z.iso.datetime(),
  planDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
type Grant = z.infer<typeof scope>;
function denied(): never {
  throw new Error("Abuse operator access denied");
}

function matches(grant: Grant, subject: AbuseResponseScope) {
  return (
    subject.transport === "cloud" &&
    subject.environmentId === undefined &&
    subject.userId === grant.userId &&
    subject.chatId === grant.chatId &&
    subject.runId === grant.runId
  );
}

export function responseAccess(
  args: { serviceKey: string; actor: string; reference: string; kind?: string },
  subject?: AbuseResponseScope,
  planDigest?: string,
): Grant | undefined {
  if (args.actor !== RESPONSE_SERVICE) {
    assertAbuseOperator(args.serviceKey, args.actor);
    return;
  }
  const key = responseServiceKey(process.env);
  if (!key || args.serviceKey !== key) denied();
  let grant: Grant;
  try {
    grant = scope.parse(
      JSON.parse(process.env.CONVEX_ABUSE_RESPONSE_SCOPE ?? ""),
    );
  } catch {
    // No raw configuration, identities or validation details in logs.
    denied();
  }
  if (
    !(Date.parse(grant.expiresAt) > Date.now()) ||
    grant.reference !== args.reference ||
    (args.kind !== undefined && args.kind !== "abuse") ||
    (subject && !matches(grant, subject)) ||
    (planDigest !== undefined && grant.planDigest !== planDigest)
  )
    denied();
  return grant;
}

/** Check the stored subject again on status, replay and every lease renewal. */
export function checkRecordedResponse(
  grant: Grant | undefined,
  row: Doc<"abuse_responses"> | null,
) {
  if (
    grant &&
    row &&
    (row.actor !== RESPONSE_SERVICE ||
      row.reviewer !== RESPONSE_SERVICE ||
      !matches(grant, row) ||
      row.planDigest !== grant.planDigest)
  )
    denied();
}

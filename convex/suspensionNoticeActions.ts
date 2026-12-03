"use node";

import { WorkOS } from "@workos-inc/node";
import { v } from "convex/values";

import { internal } from "./_generated/api";
import { internalAction } from "./lib/serviceFunctions";
import {
  sendSuspensionNotice,
  type SuspensionNoticeOutcome,
} from "../lib/suspension-notice-mail";

let workosInstance: WorkOS | null = null;

function getWorkOS(): WorkOS {
  if (!workosInstance) {
    const apiKey = process.env.WORKOS_API_KEY;
    const clientId = process.env.WORKOS_CLIENT_ID;
    if (!apiKey || !clientId)
      throw new Error("WORKOS_API_KEY and WORKOS_CLIENT_ID not configured");
    // The notice queue owns retries. One bounded attempt keeps the lookup
    // plus the 15-second send well inside the 120-second claim lease.
    workosInstance = new WorkOS(apiKey, {
      clientId,
      timeout: 20_000,
      maxRetries: 0,
    });
  }
  return workosInstance;
}

/** Email the account address about a fraud ban. Queued by upsertActive. */
export const deliver = internalAction({
  args: { suspensionId: v.id("user_suspensions") },
  returns: v.null(),
  handler: async (ctx, { suspensionId }) => {
    const claim = await ctx.runMutation(internal.suspensionNotices.claim, {
      suspensionId,
    });
    if (!claim) return null;

    let email: string | undefined;
    try {
      email = (await getWorkOS().userManagement.getUser(claim.userId)).email;
    } catch {
      email = undefined;
    }
    const outcome: SuspensionNoticeOutcome = email
      ? await sendSuspensionNotice(email, claim.reason)
      : { status: "retry", error: "workos_lookup_failed" };

    await ctx.runMutation(internal.suspensionNotices.finish, {
      suspensionId,
      attempt: claim.attempt,
      status: outcome.status,
      error: outcome.error,
    });
    console.log(
      JSON.stringify({
        event: "suspension_notice_attempt",
        suspension_id: suspensionId,
        attempt: claim.attempt,
        outcome: outcome.status,
        error: outcome.error,
      }),
    );
    return null;
  },
});

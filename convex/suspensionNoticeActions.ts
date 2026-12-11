"use node";

import { WorkOS } from "@workos-inc/node";
import { v } from "convex/values";

import { internal } from "./_generated/api";
import { internalAction } from "./lib/serviceFunctions";
import { deliverSuspensionNotice } from "../lib/suspension-notice-delivery";
import {
  buildRestorationNotice,
  type SuspensionNoticeOutcome,
} from "../lib/suspension-notice-mail";
import { sendNotice } from "../lib/notify-mail";

let workosInstance: WorkOS | null = null;

function getWorkOS(): WorkOS {
  if (!workosInstance) {
    const apiKey = process.env.WORKOS_API_KEY;
    const clientId = process.env.WORKOS_CLIENT_ID;
    if (!apiKey || !clientId)
      throw new Error("WORKOS_API_KEY and WORKOS_CLIENT_ID not configured");
    // The notice queue owns retries. Keep the lookup bounded to one attempt.
    workosInstance = new WorkOS(apiKey, {
      clientId,
      timeout: 20_000,
      maxRetries: 0,
    });
  }
  return workosInstance;
}

/**
 * Email the account address about a ban, or about the account being restored.
 * Queued by queueSuspensionNotice and queueRestorationNotice.
 */
export const deliver = internalAction({
  args: {
    suspensionId: v.id("user_suspensions"),
    kind: v.optional(
      v.union(v.literal("suspension"), v.literal("restoration")),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { suspensionId, kind = "suspension" }) => {
    const claim = await ctx.runMutation(internal.suspensionNotices.claim, {
      suspensionId,
      kind,
    });
    if (!claim) return null;

    let email: string | undefined;
    let lookupError = "workos_lookup_failed";
    try {
      const user = await getWorkOS().userManagement.getUser(claim.userId);
      if (user.id === claim.userId) {
        if (claim.reason.startsWith("security_abuse:") && !user.emailVerified)
          lookupError = "account_email_unverified";
        else email = user.email;
      }
    } catch {
      email = undefined;
    }
    const outcome: SuspensionNoticeOutcome = !email
      ? {
          status:
            lookupError === "account_email_unverified" ? "failed" : "retry",
          error: lookupError,
        }
      : kind === "restoration"
        ? await sendNotice(email, buildRestorationNotice())
        : await deliverSuspensionNotice(email, claim.reason, suspensionId);

    await ctx.runMutation(internal.suspensionNotices.finish, {
      suspensionId,
      attempt: claim.attempt,
      status: outcome.status,
      error: outcome.error,
      kind,
    });
    console.log(
      JSON.stringify({
        event: "suspension_notice_attempt",
        kind,
        suspension_id: suspensionId,
        attempt: claim.attempt,
        outcome: outcome.status,
        error: outcome.error,
      }),
    );
    return null;
  },
});

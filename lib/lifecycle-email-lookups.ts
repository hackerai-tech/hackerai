import Stripe from "stripe";
import { WorkOS } from "@workos-inc/node";
import type { NoticeOutcome } from "./notify-mail";

/** Provider lookups shared by the Convex actions that send lifecycle email. */

export type LifecycleEmailOutcome = Omit<NoticeOutcome, "status"> & {
  status: NoticeOutcome["status"] | "canceled";
};

let stripeInstance: Stripe | null = null;
let workosInstance: WorkOS | null = null;

export function lifecycleEmailStripe(): Stripe {
  if (!stripeInstance) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) throw new Error("STRIPE_SECRET_KEY not configured");
    stripeInstance = new Stripe(key, { maxNetworkRetries: 0, timeout: 20_000 });
  }
  return stripeInstance;
}

function getWorkOS(): WorkOS {
  if (!workosInstance) {
    const apiKey = process.env.WORKOS_API_KEY;
    const clientId = process.env.WORKOS_CLIENT_ID;
    if (!apiKey || !clientId)
      throw new Error("WORKOS_API_KEY and WORKOS_CLIENT_ID not configured");
    // The email queue owns retries. Keep each lookup to one attempt.
    workosInstance = new WorkOS(apiKey, {
      clientId,
      timeout: 20_000,
      maxRetries: 0,
    });
  }
  return workosInstance;
}

/** The verified account email, or why there is none to send to. */
export async function lookupLifecycleEmail(
  userId: string,
): Promise<{ email: string } | LifecycleEmailOutcome> {
  try {
    const user = await getWorkOS().userManagement.getUser(userId);
    if (user.id !== userId)
      return { status: "failed", error: "workos_user_mismatch" };
    if (!user.emailVerified)
      return { status: "canceled", error: "account_email_unverified" };
    return { email: user.email };
  } catch {
    return { status: "retry", error: "workos_lookup_failed" };
  }
}

import { NextResponse, type NextRequest } from "next/server";
import PostHogClient from "@/app/posthog";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getUserCustomization } from "@/lib/db/actions";
import { buildExtraUsageConfig } from "@/lib/api/chat-stream-helpers";
import { canUseExtraUsage } from "@/types";
import {
  captureProPlusMaxIncludedExposure,
  evaluateProPlusMaxIncluded,
  includesMaxForProPlus,
} from "@/lib/experiments/pro-plus-max-included";

const NO_STORE = { "Cache-Control": "private, no-store" } as const;

/**
 * Called by the Agent model selector when a Pro Plus user opens it or has Max
 * selected. That is where both arms see Max as locked or included, so this
 * lookup records the experiment exposure. Failures report Max as not included.
 */
export async function GET(req: NextRequest) {
  let posthog: ReturnType<typeof PostHogClient> = null;
  try {
    const { userId, subscription, organizationId } = await getUserIDAndPro(req);
    if (subscription !== "pro-plus") {
      return NextResponse.json({ maxIncluded: false }, { headers: NO_STORE });
    }
    posthog = PostHogClient();
    const assignment = await evaluateProPlusMaxIncluded({
      posthog,
      userId,
      subscription,
    });
    if (posthog && assignment) {
      const extraUsageConfig = await buildExtraUsageConfig({
        userId,
        subscription,
        userCustomization: await getUserCustomization({ userId }),
        organizationId,
      }).catch(() => undefined);
      captureProPlusMaxIncludedExposure({
        posthog,
        userId,
        assignment,
        extraUsageAvailable: canUseExtraUsage(extraUsageConfig),
      });
    }
    return NextResponse.json(
      { maxIncluded: includesMaxForProPlus(assignment, subscription) },
      { headers: NO_STORE },
    );
  } catch {
    return NextResponse.json({ maxIncluded: false }, { headers: NO_STORE });
  } finally {
    await posthog?.shutdown().catch(() => undefined);
  }
}

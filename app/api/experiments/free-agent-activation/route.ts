import { after, type NextRequest } from "next/server";
import PostHogClient from "@/app/posthog";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import {
  evaluateFreeAgentActivationForStatus,
  getFreeAgentActivationStatus,
} from "@/lib/activation/free-agent-activation.server";

const NO_STORE = { "Cache-Control": "private, no-store" };

type UnavailableCause =
  "enrollment_unresolved" | "progress_unavailable" | "unexpected_error";
type RoutePhase = "identity" | "enrollment" | "progress";

/**
 * Build the existing unavailable response before recording its closed cause.
 */
function unavailable(cause: UnavailableCause, phase?: RoutePhase) {
  const response = Response.json(
    { status: null },
    { status: 503, headers: NO_STORE },
  );
  try {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "free_agent_activation_status_unavailable",
        service: "free-agent-activation",
        version: 1,
        status: 503,
        cause,
        ...(phase ? { phase } : {}),
      }),
    );
  } catch {
    // Diagnostics must not change the status response.
  }
  return response;
}

/**
 * Returns only the client-safe status; lookup is not exposure. `200 null` is
 * a known exclusion; `503` means the status is unknown, so clients must not
 * treat it as "not enrolled".
 */
export async function GET(req: NextRequest) {
  let phase: RoutePhase = "identity";
  try {
    const identity = await getUserIDAndPro(req);
    phase = "enrollment";
    const posthog = PostHogClient();
    const enrollment = await evaluateFreeAgentActivationForStatus({
      request: req,
      identity,
      posthog,
    });
    if (posthog) {
      try {
        // Deliver the queued assignment event without delaying the response.
        after(() => posthog.shutdown());
      } catch {
        // Telemetry delivery must not change the status response.
      }
    }
    if (enrollment === undefined) return unavailable("enrollment_unresolved");
    phase = "progress";
    const status = await getFreeAgentActivationStatus(enrollment);
    if (status === undefined) return unavailable("progress_unavailable");
    return Response.json({ status }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ChatSDKError) {
      const response = error.toResponse();
      response.headers.set("Cache-Control", "private, no-store");
      return response;
    }
    return unavailable("unexpected_error", phase);
  }
}

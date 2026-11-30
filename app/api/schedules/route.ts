import { NextRequest, NextResponse } from "next/server";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getConvexClient } from "@/lib/db/convex-client";
import { ChatSDKError } from "@/lib/errors";
import { canUseSchedules } from "@/lib/schedules/access";
import { validateSchedule } from "@/lib/schedules/recurrence";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";

const privateHeaders = { "Cache-Control": "private, no-store" };

async function context(req: NextRequest) {
  const { userId, subscription, organizationId } = await getUserIDAndPro(req);
  await assertUserCanAccessChatHistory(userId);
  const enabled = await canUseSchedules(userId, subscription);
  return {
    enabled,
    organizationId,
    owner: { serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!, userId },
  };
}

function failure(message: string, status: number) {
  return NextResponse.json({ message }, { status, headers: privateHeaders });
}

function handleError(error: unknown) {
  if (error instanceof ChatSDKError) return error.toResponse();
  if (error instanceof ConvexError && typeof error.data === "string") {
    const status =
      error.data === "Schedule not found."
        ? 404
        : error.data.startsWith("Wait a minute")
          ? 429
          : 400;
    return failure(error.data, status);
  }
  console.error("Finding report schedules request failed", {
    errorType: error instanceof Error ? error.name : "unknown",
  });
  return failure("Could not update schedules. Try again.", 500);
}

export async function GET(req: NextRequest) {
  try {
    const { enabled, owner } = await context(req);
    const db = getConvexClient();
    const { searchParams } = req.nextUrl;
    const id = searchParams.get("id") as Id<"finding_report_schedules"> | null;
    if (id) {
      const date = searchParams.get("at");
      if (!date || !Number.isSafeInteger(Number(date)) || Number(date) <= 0) {
        return failure("Choose a report.", 400);
      }
      const entries = await db.query(api.findingReports.readRun, {
        ...owner,
        id,
        at: Number(date),
      });
      return entries === null
        ? failure("Report not found.", 404)
        : NextResponse.json({ entries }, { headers: privateHeaders });
    }
    const schedules = await db.query(api.findingReports.list, owner);
    return NextResponse.json(
      { enabled, visible: enabled || schedules.length > 0, schedules },
      { headers: privateHeaders },
    );
  } catch (error) {
    return handleError(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const { enabled, owner, organizationId } = await context(req);
    const body = await req.json().catch(() => null);
    if (!body || typeof body.action !== "string")
      return failure("Choose an action.", 400);
    const action = body.action;
    const id =
      typeof body.id === "string"
        ? (body.id as Id<"finding_report_schedules">)
        : undefined;
    if (action !== "save" && !id) return failure("Choose a schedule.", 400);
    if (!enabled && !["pause", "archive", "delete"].includes(action)) {
      return failure("Schedules are unavailable for this account.", 403);
    }
    const db = getConvexClient();
    if (action === "save") {
      let definition;
      try {
        definition = validateSchedule(body.definition);
      } catch (error) {
        return failure(
          error instanceof Error ? error.message : "Check your schedule.",
          400,
        );
      }
      const saved = await db.mutation(api.findingReports.save, {
        ...owner,
        ...definition,
        ...(id ? { id } : {}),
        ...(organizationId ? { organizationId } : {}),
      });
      return NextResponse.json({ id: saved });
    }
    if (!id) return failure("Choose a schedule.", 400);
    if (action === "run") {
      const at = await db.mutation(api.findingReports.generate, {
        ...owner,
        id,
      });
      return at === null
        ? failure("This schedule is unavailable.", 409)
        : NextResponse.json({ at });
    }
    if (action === "delete") {
      await db.mutation(api.findingReports.removeArchived, { ...owner, id });
      return NextResponse.json({ ok: true });
    }
    const state =
      action === "pause"
        ? "paused"
        : action === "resume"
          ? "active"
          : action === "archive"
            ? "archived"
            : undefined;
    if (!state) return failure("Choose an action.", 400);
    await db.mutation(api.findingReports.setState, { ...owner, id, state });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return handleError(error);
  }
}

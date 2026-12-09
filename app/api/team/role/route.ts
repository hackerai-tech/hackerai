import { NextRequest, NextResponse } from "next/server";
import { requireTeamOrg } from "../team-auth";

/** Lightweight current-user team admin check without roster or Stripe fan-out. */
export const GET = async (req: NextRequest) => {
  try {
    const guard = await requireTeamOrg(req);
    if (!guard.ok) return guard.response;

    return NextResponse.json(
      { isAdmin: guard.membership.role?.slug === "admin" },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : "An error occurred";
    console.error("Failed to check team role:", error);
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
};

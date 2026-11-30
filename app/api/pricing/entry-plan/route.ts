import type { NextRequest } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { resolveProPlusEntryVariant } from "@/lib/experiments/pro-plus-entry.server";

export async function GET(req: NextRequest) {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const user = await getUserIDAndPro(req);
    const variant = await resolveProPlusEntryVariant(req, user);
    return Response.json({ variant: variant ?? null }, { headers });
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    return Response.json(
      { error: "Pricing is temporarily unavailable." },
      { status: 503, headers },
    );
  }
}

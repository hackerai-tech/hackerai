import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { PRIVATE_SHORT_CACHE_CONTROL } from "@/lib/api/http-cache";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getCachedProMonthlyPrice } from "@/lib/pricing/pro-monthly.server";

export const dynamic = "force-dynamic";

// Keep the established pricing endpoint for the existing UI callers.
export async function GET(req: NextRequest) {
  await getUserIDAndPro(req, undefined, undefined, {
    skipEntitlements: true,
  });

  try {
    const presentation = await getCachedProMonthlyPrice();

    if (!presentation) {
      return NextResponse.json(
        { error: "Pro monthly price is unavailable" },
        {
          status: 503,
          headers: { "Cache-Control": "private, no-store, max-age=0" },
        },
      );
    }

    return NextResponse.json(presentation, {
      headers: {
        "Cache-Control": PRIVATE_SHORT_CACHE_CONTROL,
        Vary: "Cookie",
      },
    });
  } catch {
    return NextResponse.json(
      { error: "Pro monthly price is unavailable" },
      {
        status: 503,
        headers: { "Cache-Control": "private, no-store, max-age=0" },
      },
    );
  }
}

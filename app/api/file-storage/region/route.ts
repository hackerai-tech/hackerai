import { NextRequest, NextResponse } from "next/server";
import { PRIVATE_SHORT_CACHE_CONTROL } from "@/lib/api/http-cache";
import { getExecutionRegionForVercelRequest } from "@/lib/api/trigger-region";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(request: NextRequest) {
  const region = getExecutionRegionForVercelRequest(request);

  return NextResponse.json(
    { region },
    {
      headers: {
        "Cache-Control": PRIVATE_SHORT_CACHE_CONTROL,
        Vary: "Cookie",
      },
    },
  );
}

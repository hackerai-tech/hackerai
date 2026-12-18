import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getUserID } from "@/lib/auth/get-user-id";
import { isHackerAIDesktopUserAgent } from "@/lib/chat/agent-routing";
import { getConvexClient } from "@/lib/db/convex-client";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import { CentrifugoSandbox } from "@/lib/ai/tools/utils/centrifugo-sandbox";
import {
  outputReceipt,
  saveDiagnosticOutput,
  verifyDiagnosticOutput,
} from "@/lib/desktop/output-diagnostic";

export const runtime = "nodejs";
export const maxDuration = 120;

// One explicitly enrolled QA account and installation, disabled by default.
// Never use the browser's current path, a shared drive, or a shell-resolved alias.
const enrollment = z
  .object({
    userId: z.string().min(1),
    environmentId: z.string().uuid(),
    root: z
      .string()
      .max(180)
      .regex(/^[A-Za-z]:(?:\\[A-Za-z0-9_-][A-Za-z0-9 _-]*)+$/),
  })
  .strict();
const input = z
  .object({
    connectionId: z.string().uuid(),
    action: z.enum(["status", "run", "verify"]),
    id: outputReceipt.shape.id.optional(),
  })
  .strict()
  .refine((v) => (v.action === "verify") === (v.id !== undefined));

const headers = { "Cache-Control": "private, no-store" };
const reply = (status: number, data: object = {}) =>
  Response.json(data, { status, headers });

export async function POST(request: NextRequest) {
  const config = process.env.DESKTOP_OUTPUT_DIAGNOSTIC;
  // Settings may probe on any Windows installation. Absence is routine.
  if (!config) return new Response(null, { status: 204, headers });
  if (
    request.headers.get("origin") !== new URL(request.url).origin ||
    !isHackerAIDesktopUserAgent(request.headers.get("user-agent")) ||
    request.headers.get("content-type") !== "application/json"
  )
    return reply(403);

  try {
    const target = enrollment.parse(JSON.parse(config));
    const userId = await getUserID(request).catch(() => null);
    if (!userId || userId !== target.userId)
      return new Response(null, { status: 204, headers });
    if (Number(request.headers.get("content-length")) > 512) return reply(413);
    const parsed = input.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return reply(400);
    const { action, connectionId, id } = parsed.data;
    await assertUserCanMakeCostIncurringRequest(userId);
    const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
    const wsUrl = process.env.CENTRIFUGO_WS_URL;
    const tokenSecret = process.env.CENTRIFUGO_TOKEN_SECRET;
    const redis = createRedisClient();
    if (!serviceKey || !wsUrl || !tokenSecret || !redis) return reply(503);

    const connections = await getConvexClient().query(
      api.localSandbox.listConnectionsForBackend,
      { serviceKey, userId },
    );
    const connection = connections.find((c) => c.connectionId === connectionId);
    if (
      !connection?.isDesktop ||
      connection.environmentId !== target.environmentId ||
      connection.osInfo?.platform !== "win32" ||
      connection.capabilities?.files !== true ||
      !Number.isFinite(connection.lastSeen) ||
      Math.abs(Date.now() - connection.lastSeen) > 90_000
    )
      return reply(409);

    const key =
      "desktop-output:v1:" +
      createHash("sha256").update(JSON.stringify(target)).digest("hex");
    const receipt =
      action === "run"
        ? null
        : outputReceipt.safeParse(await redis.get(key)).data;
    if (action === "status")
      return reply(200, { previous: receipt?.id ?? null });
    if (action === "verify" && (!receipt || id !== receipt.id))
      return reply(409);
    // A lost response must not immediately cause another write. Fresh reads
    // have their own budget so they can verify the same file after reload.
    if (
      !(await redis.set(key + ":" + action, "1", {
        nx: true,
        ex: action === "run" ? 150 : 5,
      }))
    )
      return reply(429);
    const sandbox = new CentrifugoSandbox(
      userId,
      connection,
      { wsUrl, tokenSecret },
      target.root,
    );
    // Fail closed even if a future file adapter tries a shell or prune fallback.
    const forbidden = async (): Promise<never> => {
      throw new Error("Unsupported diagnostic operation");
    };
    sandbox.commands.run = forbidden;
    sandbox.files.remove = forbidden;
    try {
      if (receipt)
        return reply(200, await verifyDiagnosticOutput(sandbox, receipt));
      await redis.del(key);
      const saved = await saveDiagnosticOutput(sandbox);
      const proof = await verifyDiagnosticOutput(sandbox, saved);
      if (!(await redis.set(key, saved, { ex: 86400 }))) return reply(503);
      return reply(200, proof);
    } finally {
      await sandbox.close();
    }
  } catch {
    // Native file and relay errors can contain absolute paths and payloads.
    return reply(503);
  }
}

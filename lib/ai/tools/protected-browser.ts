import { tool } from "ai";
import {
  MAX_VIEW_IMAGE_BYTES,
  validateImageBytes,
} from "@/lib/utils/image-validation";
import { z } from "zod";
import type {
  BrowserSessions,
  ProtectedBrowserAction,
} from "./utils/browser-sessions";

const sessionNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^/\x00\r\n]+$/, "Invalid session name");

const protectedBrowserInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("list_sessions"),
  }),
  z.object({
    action: z.literal("start_sign_in"),
    url: z.string().trim().min(1).max(2048),
    allowedOrigins: z
      .array(z.string().trim().min(1).max(2048))
      .max(5)
      .optional(),
  }),
  z.object({
    action: z.literal("open"),
    session: sessionNameSchema,
    url: z.string().trim().min(1).max(2048),
  }),
  z.object({
    action: z.literal("snapshot"),
    session: sessionNameSchema,
    interactive: z.boolean().optional(),
    compact: z.boolean().optional(),
    full: z.boolean().optional(),
    depth: z.number().int().min(1).max(16).optional(),
    selector: z.string().trim().min(1).max(500).optional(),
  }),
  z.object({
    action: z.enum(["click", "dblclick", "hover", "focus", "check", "uncheck"]),
    session: sessionNameSchema,
    target: z.string().trim().min(1).max(500),
  }),
  z.object({
    action: z.literal("fill"),
    session: sessionNameSchema,
    target: z.string().trim().min(1).max(500),
    value: z.string().max(4000),
  }),
  z.object({
    action: z.literal("type"),
    session: sessionNameSchema,
    target: z.string().trim().min(1).max(500),
    value: z.string().max(4000),
    clear: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("select"),
    session: sessionNameSchema,
    target: z.string().trim().min(1).max(500),
    value: z.string().max(1000),
  }),
  z.object({
    action: z.literal("press"),
    session: sessionNameSchema,
    key: z.string().trim().min(1).max(64),
  }),
  z.object({
    action: z.literal("scroll"),
    session: sessionNameSchema,
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    amount: z.number().int().min(1).max(10_000).optional(),
    selector: z.string().trim().min(1).max(500).optional(),
  }),
  z.object({
    action: z.literal("wait"),
    session: sessionNameSchema,
    selector: z.string().trim().min(1).max(500).optional(),
    text: z.string().trim().min(1).max(500).optional(),
    url: z.string().trim().min(1).max(2048).optional(),
    load: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
    timeoutMs: z.number().int().min(100).max(30_000).optional(),
  }),
  z.object({
    action: z.enum([
      "back",
      "forward",
      "reload",
      "get_url",
      "get_title",
      "close",
    ]),
    session: sessionNameSchema,
  }),
  z.object({
    action: z.literal("get_text"),
    session: sessionNameSchema,
    target: z.string().trim().min(1).max(500).optional(),
  }),
  z.object({
    action: z.literal("get_value"),
    session: sessionNameSchema,
    target: z.string().trim().min(1).max(500),
  }),
  z.object({
    action: z.literal("screenshot"),
    session: sessionNameSchema,
    full: z.boolean().optional(),
  }),
]);

/**
 * Typed worker-brokered browser tool for protected saved-login sessions and
 * sign-in-and-save flows. Runs exclusively against the dedicated ephemeral
 * browser sandbox held by the worker; never exposes raw sockets, CDP, cookies,
 * storage, or arbitrary JavaScript evaluation to the Agent sandbox.
 */
export function createProtectedBrowser(
  sessions: BrowserSessions,
  signal?: AbortSignal,
  reloadSavedLogins?: () => Promise<unknown>,
) {
  return tool({
    description:
      "Interact with a protected saved-login browser session or start a sign-in flow so the user can sign in and save a login. Use this tool (never shell agent-browser) for any loaded saved-login session or whenever the user asks to sign in and save or refresh a saved login. Supported actions are typed page interactions only (open, snapshot, click, fill, type, press, scroll, wait, back, forward, reload, get_text, get_url, get_title, get_value, screenshot, close, list_sessions, start_sign_in). Protected sessions only navigate within their allowed sites.",
    inputSchema: protectedBrowserInputSchema,
    execute: async (input, options) => {
      const signals = [signal, options.abortSignal].filter(
        (value): value is AbortSignal => !!value,
      );
      const effectiveSignal = signals.length
        ? AbortSignal.any(signals)
        : undefined;

      if (input.action === "list_sessions") {
        return {
          ok: true,
          sessions: sessions.listProtectedSessions(),
        };
      }
      if (input.action === "start_sign_in") {
        const started = await sessions.startProtectedSignIn(
          input.url,
          input.allowedOrigins,
          effectiveSignal,
        );
        return {
          ok: true,
          ...started,
          message:
            "Sign-in page opened. Explain what the user should do and call browser_handoff so they can take control and sign in.",
        };
      }
      const { session, ...rest } = input;
      return sessions.executeProtectedAction(
        session,
        rest as ProtectedBrowserAction,
        effectiveSignal,
        reloadSavedLogins,
      );
    },
    toModelOutput({ output }) {
      if (!output || typeof output !== "object" || !("imageBase64" in output))
        return { type: "json" as const, value: output };
      const { imageBase64: data } = output;
      if (
        output.ok &&
        typeof data === "string" &&
        data.length <= 4 * Math.ceil(MAX_VIEW_IMAGE_BYTES / 3)
      ) {
        const bytes = Buffer.from(data, "base64");
        if (
          bytes.length <= MAX_VIEW_IMAGE_BYTES &&
          bytes.toString("base64") === data &&
          validateImageBytes(bytes, "image/png").valid
        )
          return {
            type: "content" as const,
            value: [
              { type: "text" as const, text: "Protected browser screenshot" },
              { type: "image-data" as const, mediaType: "image/png", data },
            ],
          };
      }
      return {
        type: "text" as const,
        value: "Screenshot unavailable. Capture a smaller image and try again.",
      };
    },
  });
}

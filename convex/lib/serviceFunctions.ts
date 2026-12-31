import * as generated from "../_generated/server";
import { getFunctionName, type FunctionReference } from "convex/server";
import {
  signServiceArgs,
  verifyServiceArgs,
  type ServiceProofObservation,
  type ServiceScope,
} from "../../lib/db/service-proof";
import { ConvexError } from "convex/values";
import { redactSensitiveErrorMessage } from "../../lib/utils/error-redaction";
import { convexLogger } from "./logger";
import {
  NEW_PAYER_REPORT_FUNCTION,
  newPayerReportKey,
} from "./newPayerReportAuth";
import { guardContentDeletes } from "./contentDeletionGuard";
import {
  RESPONSE_SERVICE,
  responseServiceKey,
} from "../../lib/abuse/service-operator";
export type {
  QueryCtx,
  MutationCtx,
  ActionCtx,
  DatabaseReader,
  DatabaseWriter,
} from "../_generated/server";
export { env, httpAction } from "../_generated/server";

// The native argument/return validators stay unchanged. Only the handler and
// outbound service calls are wrapped; the reusable key never enters native RPC.
// These broad implementation types preserve the generated builder's exact
// public generic signature at the cast below.
type Context = generated.QueryCtx | generated.MutationCtx | generated.ActionCtx;
type Definition = {
  handler: (ctx: Context, args: Record<string, unknown>) => unknown;
};

// Explicit list so new functions and the historical evidence APIs never
// inherit this credential. The actor is included in the signed arguments.
const responseOperations = new Set([
  "abuseResponse:importCase",
  "abuseResponse:plan",
  "abuseResponse:apply",
  "abuseResponse:discover",
  "abuseResponse:recordTarget",
  "abuseResponse:checkpoint",
  "abuseResponse:finish",
  "abuseResponse:retry",
  "abuseResponse:status",
]);

export function serviceContext<T extends Context>(ctx: T): T {
  const wrapped = { ...ctx };
  for (const [method, type] of [
    ["runQuery", "query"],
    ["runMutation", "mutation"],
    ["runAction", "action"],
  ] as const) {
    const invoke = (ctx as unknown as Record<string, unknown>)[method];
    if (typeof invoke !== "function") continue;
    Object.assign(wrapped, {
      [method]: async (
        reference: FunctionReference<typeof type>,
        args: Record<string, unknown> = {},
        ...rest: unknown[]
      ) => {
        const deployment = process.env.CONVEX_CLOUD_URL;
        if ("serviceKey" in args && !deployment)
          throw new Error("Service deployment identity is unavailable");
        const signed =
          "serviceKey" in args
            ? await signServiceArgs(
                {
                  deployment: deployment!,
                  name: getFunctionName(reference),
                  type,
                },
                args,
              )
            : args;
        return invoke.call(ctx, reference, signed, ...rest);
      },
    });
  }
  return wrapped;
}

// Log lines and the rejection message may be visible to the caller. Report
// only the public-input observation, never the proof, key configuration, scope
// or arguments.
function warnServiceProofRejected(observation: ServiceProofObservation) {
  try {
    convexLogger.warn("service_proof_rejected", {
      diagnostic_version: 1,
      public_input_observation: observation,
    });
  } catch {
    // Diagnostics must never replace the authorization failure.
  }
}

// Every mutation's database refuses a banned owner's own content deletions
// and copies a held owner's deleted content. See contentDeletionGuard.ts.
function withContentDeleteGuard<T extends Context>(
  ctx: T,
  visibility: "public" | "internal",
): T {
  if (!("db" in ctx)) return ctx;
  const functionName = async () => {
    try {
      return (await ctx.meta.getFunctionMetadata()).name;
    } catch {
      return "unknown";
    }
  };
  return {
    ...ctx,
    db: guardContentDeletes(ctx.db as generated.DatabaseWriter, {
      visibility,
      functionName,
    }),
  };
}

function wrapBuilder<T>(
  builder: T,
  contentDeleteGuard?: "public" | "internal",
): T {
  return ((definition: Definition) => {
    const handler = async (ctx: Context, args: Record<string, unknown>) => {
      let authorizedArgs = args;
      if (args.serviceKey !== undefined) {
        const metadata = await ctx.meta.getFunctionMetadata();
        const deployment = process.env.CONVEX_CLOUD_URL;
        if (!deployment || metadata.componentPath)
          throw new Error("Invalid service deployment identity");
        // Narrow workers get their own key, valid only for their module.
        // The new-payer report key signs exactly one read-only query.
        const reportOnly = metadata.name === NEW_PAYER_REPORT_FUNCTION;
        const responseOnly =
          args.actor === RESPONSE_SERVICE &&
          responseOperations.has(metadata.name);
        const secret = responseOnly
          ? responseServiceKey(process.env)
          : reportOnly
            ? newPayerReportKey()
            : metadata.name.startsWith("userResearch:")
              ? process.env.CONVEX_USER_RESEARCH_SERVICE_KEY
              : process.env.CONVEX_SERVICE_ROLE_KEY;
        const scope: ServiceScope = {
          deployment,
          name: metadata.name,
          type: metadata.type,
        };
        // An explicit, expiring rollout window keeps existing workers alive
        // while Vercel and Trigger are replaced. Unset/expired fails closed.
        // Do not consider the leak closed until this window has ended.
        const legacyUntil = Number(
          process.env.CONVEX_SERVICE_AUTH_LEGACY_UNTIL,
        );
        const legacyAllowed =
          !responseOnly &&
          !reportOnly &&
          secret &&
          args.serviceKey === secret &&
          Number.isFinite(legacyUntil) &&
          Date.now() < legacyUntil;
        let observation: ServiceProofObservation | undefined;
        if (
          !legacyAllowed &&
          !(await verifyServiceArgs(scope, args, secret, undefined, (seen) => {
            observation = seen;
          }))
        ) {
          const reason = observation ?? "verification_failed";
          warnServiceProofRejected(reason);
          // Native exception reporting retains the message. Keep its first
          // line stable for callers and append the bounded observation.
          throw new Error(
            "Unauthorized: Invalid service request\n" +
              `service_proof_rejected diagnostic_version=1 public_input_observation=${reason}`,
          );
        }
        authorizedArgs = { ...args, serviceKey: secret };
      }
      try {
        const context = serviceContext(ctx);
        return await definition.handler(
          contentDeleteGuard
            ? withContentDeleteGuard(context, contentDeleteGuard)
            : context,
          authorizedArgs,
        );
      } catch (error) {
        // Handlers use the local credential for existing authorization checks.
        // Never let an application-thrown error copy it back into native logs.
        const scrub = (value: unknown): unknown => {
          if (typeof value === "string") {
            let clean = value;
            for (const secret of [
              process.env.CONVEX_SERVICE_ROLE_KEY,
              process.env.CONVEX_USER_RESEARCH_SERVICE_KEY,
              process.env.CONVEX_NEW_PAYER_REPORT_KEY,
              process.env.CONVEX_ABUSE_RESPONSE_KEY,
            ]) {
              if (secret) clean = clean.split(secret).join("[Redacted]");
            }
            return redactSensitiveErrorMessage(clean);
          }
          if (Array.isArray(value)) return value.map(scrub);
          if (value && typeof value === "object") {
            return Object.fromEntries(
              Object.entries(value).map(([key, child]) => [
                key,
                /^(serviceKey|service_key|authorization)$/i.test(key)
                  ? "[Redacted]"
                  : scrub(child),
              ]),
            );
          }
          return value;
        };
        if (error instanceof ConvexError)
          throw new ConvexError(scrub(error.data) as never);
        const clean = scrub(
          error instanceof Error ? error.message : String(error),
        ) as string;
        if (error instanceof Error && clean === error.message) throw error;
        throw new Error(clean);
      }
    };
    return (builder as (definition: Definition) => unknown)({
      ...definition,
      handler,
    });
  }) as T;
}

export const query = wrapBuilder(generated.query);
export const mutation = wrapBuilder(generated.mutation, "public");
export const action = wrapBuilder(generated.action);
export const internalQuery = wrapBuilder(generated.internalQuery);
export const internalMutation = wrapBuilder(
  generated.internalMutation,
  "internal",
);
export const internalAction = wrapBuilder(generated.internalAction);

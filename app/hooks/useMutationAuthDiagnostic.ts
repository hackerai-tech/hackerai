"use client";

import { useCallback, useLayoutEffect, useRef } from "react";
import { useConvexAuth } from "convex/react";
import { v4 as uuidv4 } from "uuid";
import {
  captureQueuedAuthenticatedEvent,
  getPermittedAnalyticsScope,
} from "@/lib/analytics/client";
import {
  readClosedConvexClientAuthState,
  type ConvexClientAuthState,
} from "@/lib/analytics/file-auth-diagnostics";
import type { MutationAuthDiagnostic } from "@/lib/analytics/mutation-auth-diagnostics";
import {
  readClosedConvexAuthProviderState,
  readClosedConvexAuthTokenDecision,
  readConvexAuthProviderState,
  readConvexAuthTokenDecision,
  type ClosedConvexAuthTokenDecision,
  type ConvexAuthProviderState,
} from "@/lib/auth/convex-auth-diagnostics";

type MutationDispatch = {
  scope: symbol;
  mount: symbol;
  convexAuth: ConvexClientAuthState;
  providerState: ConvexAuthProviderState;
  tokenDecision: ClosedConvexAuthTokenDecision;
};

// Observe only the backend's exact missing-identity rejection. The latest
// token decision is context, not proof of which token the mutation carried.
// Keep the original mutation promise and never retry the write.
export function useMutationAuthDiagnostic<Args extends unknown[], Result>(
  mutation: (...args: Args) => Result,
  diagnostic: MutationAuthDiagnostic,
): (...args: Args) => Result {
  const convexAuth = useConvexAuth();
  const renderedAuth = readClosedConvexClientAuthState(() => convexAuth);
  const committedAuth = useRef<ConvexClientAuthState>("unavailable");
  const mountRef = useRef<symbol | null>(null);

  useLayoutEffect(() => {
    committedAuth.current = renderedAuth;
  }, [renderedAuth]);

  useLayoutEffect(() => {
    mountRef.current = Symbol();
    return () => {
      mountRef.current = null;
    };
  }, []);

  const begin = useCallback((): MutationDispatch | null => {
    try {
      const mount = mountRef.current;
      const scope = getPermittedAnalyticsScope();
      if (!mount || !scope) return null;
      return {
        mount,
        scope,
        convexAuth: committedAuth.current,
        providerState: readClosedConvexAuthProviderState(
          readConvexAuthProviderState,
        ),
        tokenDecision: readClosedConvexAuthTokenDecision(
          readConvexAuthTokenDecision,
        ),
      };
    } catch {
      return null;
    }
  }, []);

  const settleRejected = useCallback(
    (dispatch: MutationDispatch, error: unknown) => {
      try {
        if (
          mountRef.current !== dispatch.mount ||
          getPermittedAnalyticsScope() !== dispatch.scope
        )
          return;
        if (!diagnostic.isRejection(error)) return;
        const requestToken = dispatch.tokenDecision;
        const latestToken = readClosedConvexAuthTokenDecision(
          readConvexAuthTokenDecision,
        );
        const raw: Record<string, unknown> = {
          [diagnostic.versionKey]: diagnostic.version,
          request_convex_auth_state: dispatch.convexAuth,
          convex_auth_state: committedAuth.current,
          request_provider_state: dispatch.providerState,
          provider_state: readClosedConvexAuthProviderState(
            readConvexAuthProviderState,
          ),
          request_token_mode: requestToken.mode,
          request_token_outcome: requestToken.outcome,
          request_token_result: requestToken.result,
          request_token_age: requestToken.age,
          request_token_context: requestToken.context,
          // "same": the dispatch's attempt was still the latest here.
          token_attempt:
            requestToken.attempt && latestToken.attempt
              ? requestToken.attempt === latestToken.attempt
                ? "same"
                : "changed"
              : "unavailable",
        };
        // The same strict schema before_send applies.
        const properties = diagnostic.fields((key) => raw[key]);
        if (!properties) return;
        captureQueuedAuthenticatedEvent({
          event: diagnostic.event,
          properties,
          dedupeKey: uuidv4(),
        });
      } catch {
        // Diagnostics must not change the caller's failure handling.
      }
    },
    [diagnostic],
  );

  return useCallback(
    (...args: Args): Result => {
      const dispatch = begin();
      const result = mutation(...args);
      if (dispatch) {
        try {
          // A side observation of the same promise; the caller still
          // receives (and handles) the original promise and its rejection.
          Promise.prototype.then.call(result, undefined, (error: unknown) =>
            settleRejected(dispatch, error),
          );
        } catch {
          // A non-native result is returned unobserved.
        }
      }
      return result;
    },
    [begin, mutation, settleRejected],
  );
}

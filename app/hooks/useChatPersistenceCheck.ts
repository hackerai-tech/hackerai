"use client";

import { useCallback, useLayoutEffect, useRef } from "react";
import { v4 as uuidv4 } from "uuid";
import {
  captureQueuedAuthenticatedEvent,
  getPermittedAnalyticsScope,
} from "@/lib/analytics/client";
import {
  CHAT_PERSISTENCE_CHECK_REJECTED_EVENT,
  projectChatPersistenceCheckRejected,
  readChatPersistenceCheckRequestId,
  type ChatPersistenceCheckCaller,
} from "@/lib/analytics/chat-persistence-check";
import {
  readClosedConvexClientAuthState,
  type ConvexClientAuthState,
} from "@/lib/analytics/file-auth-diagnostics";
import {
  readClosedConvexAuthProviderState,
  readConvexAuthProviderState,
  type ConvexAuthProviderState,
} from "@/lib/auth/convex-auth-diagnostics";

type CheckDispatch = {
  caller: ChatPersistenceCheckCaller;
  scope: symbol;
  mount: symbol;
  convexAuth: ConvexClientAuthState;
  providerState: ConvexAuthProviderState;
};

/**
 * Observe a messages:isUserMessagePersisted lookup's SDK server failure and
 * record which caller it came from. The check runs exactly once; its result,
 * synchronous throw and rejection reach the caller unchanged.
 */
export function useChatPersistenceCheck(convexAuth: {
  isLoading: boolean;
  isAuthenticated: boolean;
}) {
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

  const settleRejected = useCallback(
    (dispatch: CheckDispatch, error: unknown) => {
      try {
        if (
          mountRef.current !== dispatch.mount ||
          getPermittedAnalyticsScope() !== dispatch.scope
        )
          return;
        const requestId = readChatPersistenceCheckRequestId(error);
        if (!requestId) return;
        const raw: Record<string, unknown> = {
          chat_persistence_check_rejected_version: 1,
          caller: dispatch.caller,
          convex_request_id: requestId,
          request_convex_auth_state: dispatch.convexAuth,
          convex_auth_state: committedAuth.current,
          request_provider_state: dispatch.providerState,
          provider_state: readClosedConvexAuthProviderState(
            readConvexAuthProviderState,
          ),
        };
        // The same strict schema before_send applies.
        const properties = projectChatPersistenceCheckRejected(
          (key) => raw[key],
        );
        if (!properties) return;
        captureQueuedAuthenticatedEvent({
          event: CHAT_PERSISTENCE_CHECK_REJECTED_EVENT,
          properties,
          dedupeKey: uuidv4(),
        });
      } catch {
        // Diagnostics must not change the caller's failure handling.
      }
    },
    [],
  );

  return useCallback(
    <T>(caller: ChatPersistenceCheckCaller, check: () => Promise<T>) => {
      let dispatch: CheckDispatch | null = null;
      try {
        const mount = mountRef.current;
        const scope = getPermittedAnalyticsScope();
        if (mount && scope)
          dispatch = {
            caller,
            mount,
            scope,
            convexAuth: committedAuth.current,
            providerState: readClosedConvexAuthProviderState(
              readConvexAuthProviderState,
            ),
          };
      } catch {
        dispatch = null;
      }
      let result: Promise<T>;
      try {
        result = check();
      } catch (error) {
        // ConvexReactClient.query throws a cached failure synchronously.
        if (dispatch) settleRejected(dispatch, error);
        throw error;
      }
      if (dispatch) {
        const observed = dispatch;
        try {
          // A side observation; the caller still receives the original promise.
          Promise.prototype.then.call(result, undefined, (error: unknown) =>
            settleRejected(observed, error),
          );
        } catch {
          // A non-native result is returned unobserved.
        }
      }
      return result;
    },
    [settleRejected],
  );
}

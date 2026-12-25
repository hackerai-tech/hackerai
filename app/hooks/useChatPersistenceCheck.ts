"use client";

import { useCallback, useLayoutEffect, useRef } from "react";
import { v4 as uuidv4 } from "uuid";
import {
  captureQueuedAuthenticatedEvent,
  getPermittedAnalyticsScope,
} from "@/lib/analytics/client";
import {
  CHAT_PERSISTENCE_CHECK_REJECTED_EVENT,
  CHAT_SHARE_FORK_REJECTED_EVENT,
  CHAT_SHARE_REJECTED_EVENT,
  projectChatPersistenceCheckRejected,
  projectChatShareForkRejected,
  projectChatShareRejected,
  readChatPersistenceCheckRequestId,
  readChatShareForkRequestId,
  readChatShareRequestId,
  type ChatPersistenceCheckCaller,
  type ChatShareCaller,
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

type ConvexAuth = { isLoading: boolean; isAuthenticated: boolean };

type RejectionDispatch<Caller> = {
  caller: Caller;
  scope: symbol;
  mount: symbol;
  convexAuth: ConvexClientAuthState;
  providerState: ConvexAuthProviderState;
};

/** One Convex function's rejection event. Module constants only. */
type RejectionDiagnostic = {
  event: string;
  versionKey: string;
  readRequestId: (error: unknown) => string | null;
  project: (read: (key: string) => unknown) => Record<string, unknown> | null;
};

const PERSISTENCE_CHECK: RejectionDiagnostic = {
  event: CHAT_PERSISTENCE_CHECK_REJECTED_EVENT,
  versionKey: "chat_persistence_check_rejected_version",
  readRequestId: readChatPersistenceCheckRequestId,
  project: projectChatPersistenceCheckRejected,
};

const SHARE: RejectionDiagnostic = {
  event: CHAT_SHARE_REJECTED_EVENT,
  versionKey: "chat_share_rejected_version",
  readRequestId: readChatShareRequestId,
  project: projectChatShareRejected,
};

const SHARE_FORK: RejectionDiagnostic = {
  event: CHAT_SHARE_FORK_REJECTED_EVENT,
  versionKey: "chat_share_fork_rejected_version",
  readRequestId: readChatShareForkRequestId,
  project: projectChatShareForkRejected,
};

/** Observe a messages:isUserMessagePersisted lookup's SDK server failure. */
export function useChatPersistenceCheck(convexAuth: ConvexAuth) {
  return useRejectionObserver<ChatPersistenceCheckCaller>(
    convexAuth,
    PERSISTENCE_CHECK,
  );
}

/** Observe a sharedChats:shareChat mutation's SDK server failure. */
export function useChatShareObserver(convexAuth: ConvexAuth) {
  return useRejectionObserver<ChatShareCaller>(convexAuth, SHARE);
}

/**
 * Observe a sharedChats:forkSharedChat mutation's SDK server failure. It has a
 * single caller, so its event carries none.
 */
export function useChatShareForkObserver(convexAuth: ConvexAuth) {
  const observe = useRejectionObserver<null>(convexAuth, SHARE_FORK);
  return useCallback(
    <T>(request: () => Promise<T>) => observe(null, request),
    [observe],
  );
}

/**
 * Record an SDK server failure and which caller it came from. The request runs
 * exactly once; its result, synchronous throw and rejection reach the caller
 * unchanged. The returned observer is stable for the component's lifetime.
 */
function useRejectionObserver<Caller extends string | null>(
  convexAuth: ConvexAuth,
  diagnostic: RejectionDiagnostic,
) {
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
    (dispatch: RejectionDispatch<Caller>, error: unknown) => {
      try {
        if (
          mountRef.current !== dispatch.mount ||
          getPermittedAnalyticsScope() !== dispatch.scope
        )
          return;
        const requestId = diagnostic.readRequestId(error);
        if (!requestId) return;
        const raw: Record<string, unknown> = {
          [diagnostic.versionKey]: 1,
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
        const properties = diagnostic.project((key) => raw[key]);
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
    <T>(caller: Caller, request: () => Promise<T>) => {
      let dispatch: RejectionDispatch<Caller> | null = null;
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
        result = request();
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

"use client";

import { useCallback, useLayoutEffect, useRef } from "react";
import { useConvexAuth, useMutation, usePaginatedQuery } from "convex/react";
import { v4 as uuidv4 } from "uuid";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import {
  captureQueuedAuthenticatedEvent,
  getPermittedAnalyticsScope,
} from "@/lib/analytics/client";
import {
  readClosedConvexClientAuthState,
  type ConvexClientAuthState,
} from "@/lib/analytics/file-auth-diagnostics";
import {
  isProjectCreateUnauthorizedRejection,
  projectCreateAuthDiagnosticFields,
  PROJECT_CREATE_AUTH_DIAGNOSTIC_EVENT,
  PROJECT_CREATE_AUTH_DIAGNOSTIC_VERSION,
} from "@/lib/analytics/project-create-auth-diagnostics";
import {
  readClosedConvexAuthProviderState,
  readClosedConvexAuthTokenDecision,
  readConvexAuthProviderState,
  readConvexAuthTokenDecision,
  type ClosedConvexAuthTokenDecision,
  type ConvexAuthProviderState,
} from "@/lib/auth/convex-auth-diagnostics";

export const useProjects = (initialNumItems = 10, shouldFetch = true) => {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const shouldRunQuery = shouldFetch && !isLoading && isAuthenticated;
  const query = usePaginatedQuery(
    api.projects.listProjects,
    shouldRunQuery ? {} : "skip",
    { initialNumItems },
  );

  return {
    ...query,
    results:
      shouldRunQuery && query.status !== "LoadingFirstPage"
        ? query.results
        : undefined,
  };
};

export const useProjectThreads = (
  projectId: Id<"projects">,
  shouldFetch = true,
) => {
  const { isLoading, isAuthenticated } = useConvexAuth();
  return usePaginatedQuery(
    api.projects.getProjectThreads,
    shouldFetch && !isLoading && isAuthenticated ? { projectId } : "skip",
    { initialNumItems: 5 },
  );
};

type CreateProjectDispatch = {
  scope: symbol;
  mount: symbol;
  convexAuth: ConvexClientAuthState;
  providerState: ConvexAuthProviderState;
  tokenDecision: ClosedConvexAuthTokenDecision;
};

// Observe only the backend's exact missing-identity rejection. The latest
// token decision is context, not proof of which token the mutation carried.
// Keep the original mutation promise and never retry the write.
export const useCreateProject = () => {
  const createProject = useMutation(api.projects.createProject);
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

  const begin = useCallback((): CreateProjectDispatch | null => {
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
    (dispatch: CreateProjectDispatch, error: unknown) => {
      try {
        if (
          mountRef.current !== dispatch.mount ||
          getPermittedAnalyticsScope() !== dispatch.scope
        )
          return;
        if (!isProjectCreateUnauthorizedRejection(error)) return;
        const requestToken = dispatch.tokenDecision;
        const latestToken = readClosedConvexAuthTokenDecision(
          readConvexAuthTokenDecision,
        );
        const raw: Record<string, unknown> = {
          project_create_auth_diagnostic_version:
            PROJECT_CREATE_AUTH_DIAGNOSTIC_VERSION,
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
        const properties = projectCreateAuthDiagnosticFields((key) => raw[key]);
        if (!properties) return;
        captureQueuedAuthenticatedEvent({
          event: PROJECT_CREATE_AUTH_DIAGNOSTIC_EVENT,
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
    (
      ...args: Parameters<typeof createProject>
    ): ReturnType<typeof createProject> => {
      const dispatch = begin();
      const result = createProject(...args);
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
    [begin, createProject, settleRejected],
  );
};

export const useUpdateProject = () => useMutation(api.projects.updateProject);

export const usePinProject = () => useMutation(api.projects.pinProject);

export const useUnpinProject = () => useMutation(api.projects.unpinProject);

export const useDeleteProject = () => useMutation(api.projects.deleteProject);

export const useMoveChatToProject = () =>
  useMutation(api.chats.moveChatToProject);

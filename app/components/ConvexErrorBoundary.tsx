"use client";

import React, { Component, ReactNode } from "react";
import { ConvexError } from "convex/values";
import { toast } from "sonner";
import { isExpectedConvexErrorCode } from "@/lib/utils/expected-convex-errors";
import {
  captureAuthenticatedEvent,
  getIdentifiedAnalyticsUserId,
  getPermittedAnalyticsUserId,
} from "@/lib/analytics/client";
import { getMarkdownDirectionFailureContext } from "@/lib/chat/markdown-direction";
import {
  NULL_REMOVE_CHILD_MESSAGE,
  recordReactBoundaryCatch,
  registerReactBoundaryScope,
  toReactBoundaryDiagnosticScope,
} from "@/lib/posthog/react-boundary-diagnostics";

type DiagnosticScope = "chat_content" | "chat_layout";

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
  /** Static label for failure context; never derived from the error. */
  diagnosticScope?: DiagnosticScope;
  /** Changing this key clears an active error fallback without remounting healthy children. */
  resetKey?: string;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorResetKey?: string;
}

export class ConvexErrorBoundary extends Component<Props, State> {
  // One attempt per caught Error object, even if capture fails.
  private reportedFailures = new WeakSet<object>();
  private unregisterScope?: () => void;

  constructor(props: Props) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorResetKey: props.resetKey,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error };
  }

  static getDerivedStateFromProps(
    props: Props,
    state: State,
  ): Partial<State> | null {
    if (props.resetKey === state.errorResetKey) {
      return null;
    }
    if (state.hasError) {
      return {
        hasError: false,
        error: null,
        errorResetKey: props.resetKey,
      };
    }
    return { errorResetKey: props.resetKey };
  }

  componentDidMount() {
    this.unregisterScope = registerReactBoundaryScope(
      this.props.diagnosticScope,
    );
  }

  componentDidUpdate(prevProps: Props) {
    if (
      toReactBoundaryDiagnosticScope(prevProps.diagnosticScope) ===
      toReactBoundaryDiagnosticScope(this.props.diagnosticScope)
    )
      return;
    this.unregisterScope?.();
    this.unregisterScope = registerReactBoundaryScope(
      this.props.diagnosticScope,
    );
  }

  componentWillUnmount() {
    this.unregisterScope?.();
    this.unregisterScope = undefined;
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    // First and non-throwing, so a failing console or toast cannot skip it.
    this.captureFailureContext(error);
    // Handle ConvexError with toast
    if (error instanceof ConvexError) {
      const errorData = error.data as { code?: string; message?: string };
      if (!isExpectedConvexErrorCode(errorData?.code)) {
        console.error("ConvexErrorBoundary caught an error:", error, errorInfo);
      }

      // Note: CHAT_NOT_FOUND is now handled gracefully in the query itself
      // by returning empty results, so we don't need to handle it here
      if (errorData?.code === "CHAT_UNAUTHORIZED") {
        toast.error("Access denied", {
          description: "You don't have permission to access this task.",
        });
      } else {
        toast.error(
          errorData?.code === "CHAT_ACCESS_SUSPENDED"
            ? "Account suspended"
            : "Error",
          {
            description: errorData?.message || "An unexpected error occurred.",
          },
        );
      }
    } else {
      console.error("ConvexErrorBoundary caught an error:", error, errorInfo);
      toast.error("Something went wrong", {
        description: "Please try refreshing the page.",
      });
    }
  }

  /**
   * Record that this boundary caught the observed React DOM null-removeChild
   * family, or an exception the Markdown direction pass tagged by identity.
   * Reads only the closed name/message predicate or that fixed tag: no stack,
   * component stack, DOM, URL or text. Neither event nor the recent catch is
   * linked to the retained exception.
   */
  private captureFailureContext(error: unknown) {
    try {
      if (
        typeof error !== "object" ||
        error === null ||
        this.reportedFailures.has(error)
      )
        return;
      const direction = getMarkdownDirectionFailureContext(error);
      if (
        !direction &&
        ((error as Error).name !== "TypeError" ||
          (error as Error).message !== NULL_REMOVE_CHILD_MESSAGE)
      )
        return;
      // captureAuthenticatedEvent does not check ownership itself.
      const owner = getIdentifiedAnalyticsUserId();
      if (!owner || getPermittedAnalyticsUserId() !== owner) return;
      this.reportedFailures.add(error);
      const scope = this.props.diagnosticScope;
      if (direction) {
        // Not a recent catch: that nearby context describes null-removeChild.
        captureAuthenticatedEvent("react_boundary_failure_context", {
          version: 1,
          failure_family: "markdown_direction",
          boundary_scope: toReactBoundaryDiagnosticScope(scope),
          markdown_direction_phase: direction.phase,
          markdown_direction_prose_length: direction.proseLength,
          markdown_direction_word_length: direction.wordLength,
        });
        return;
      }
      recordReactBoundaryCatch(scope);
      captureAuthenticatedEvent("react_boundary_failure_context", {
        version: 1,
        failure_family: "null_remove_child",
        boundary_scope: toReactBoundaryDiagnosticScope(scope),
      });
    } catch {
      // Optional diagnostics cannot change the existing fallback handling.
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, error: null });
  };

  handleRefresh = () => {
    window.location.reload();
  };

  handleGoHome = () => {
    window.location.href = "/";
  };

  render() {
    if (this.state.hasError) {
      const errorData =
        this.state.error instanceof ConvexError
          ? (this.state.error.data as { code?: string; message?: string })
          : null;
      const isSuspended = errorData?.code === "CHAT_ACCESS_SUSPENDED";
      return (
        this.props.fallback || (
          <div className="flex-1 flex flex-col items-center justify-center px-4 py-8 min-h-0">
            <div className="w-full max-w-full sm:max-w-[768px] sm:min-w-[390px] flex flex-col items-center space-y-8">
              <div className="text-center">
                <h1 className="text-2xl font-bold text-foreground mb-2">
                  {isSuspended ? "Account suspended" : "Something went wrong"}
                </h1>
                <p className="text-muted-foreground mb-6">
                  {isSuspended
                    ? errorData?.message ||
                      "Your account has been suspended. Contact support if you believe this is a mistake."
                    : "An unexpected error occurred. You can try again or start a new conversation."}
                </p>
                <div className="flex gap-3 justify-center">
                  {isSuspended ? (
                    <a
                      href="https://help.hackerai.co/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors text-sm font-medium"
                    >
                      Contact Support
                    </a>
                  ) : (
                    <>
                      <button
                        onClick={this.handleRetry}
                        className="px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors text-sm font-medium"
                      >
                        Try Again
                      </button>
                      <button
                        onClick={this.handleRefresh}
                        className="px-4 py-2 bg-secondary text-secondary-foreground rounded-md hover:bg-secondary/90 transition-colors text-sm font-medium"
                      >
                        Refresh Page
                      </button>
                      <button
                        onClick={this.handleGoHome}
                        className="px-4 py-2 bg-secondary text-secondary-foreground rounded-md hover:bg-secondary/90 transition-colors text-sm font-medium"
                      >
                        New Task
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        )
      );
    }

    return this.props.children;
  }
}

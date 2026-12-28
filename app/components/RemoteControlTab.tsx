"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useConvexAuth, useMutation } from "convex/react";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import {
  Circle,
  Copy,
  RefreshCw,
  AlertTriangle,
  Terminal,
  Server,
  ExternalLink,
  LoaderCircle,
  Check,
} from "lucide-react";
import { toast } from "sonner";
import { runCommand, convexUrlFlag } from "@/lib/utils/sandbox-command";
import { useGlobalState } from "@/app/contexts/GlobalState";
import { useCommittedRef } from "@/app/hooks/useLatestRef";
import { useNewRemoteConnection } from "@/app/hooks/useAutoSelectNewRemoteConnection";
import { useMutationAuthDiagnostic } from "@/app/hooks/useMutationAuthDiagnostic";
import { REMOTE_CONTROL_GET_TOKEN_AUTH_DIAGNOSTIC } from "@/lib/analytics/remote-control-get-token-auth-diagnostics";
import { environmentPreference } from "@/lib/sandbox/environment";

// Uncached token requests dispatched while Convex auth is still loading (for
// example, during token recovery) have been rejected as unauthorized. Ask for
// an explicit retry instead; a settled signed-out client still dispatches so
// the backend decides. Matches useFeedback's message.
const AUTH_LOADING_MESSAGE =
  "Your session is still loading. Please try again in a moment.";

/** Renders connection status and setup controls for local Remote Control. */
const RemoteControlTab = () => {
  const [token, setToken] = useState<string | null>(null);
  const [isPreparingCommand, setIsPreparingCommand] = useState(false);
  const [isResettingToken, setIsResettingToken] = useState(false);
  const [isCommandCopied, setIsCommandCopied] = useState(false);
  const [showConnectSetup, setShowConnectSetup] = useState(false);
  const copiedResetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const {
    localConnections: connections,
    sandboxPreference,
    setSandboxPreference,
    chatMode,
    setChatMode,
    subscription,
    chatModeAccessResolved,
    selectedModel,
    setSelectedModel,
  } = useGlobalState();

  // An exact missing-identity rejection is also attributed, without changing
  // the promise the copy handler awaits.
  const tokenResult = useMutationAuthDiagnostic(
    useMutation(api.localSandbox.getToken),
    REMOTE_CONTROL_GET_TOKEN_AUTH_DIAGNOSTIC,
  );
  const regenerateToken = useMutation(api.localSandbox.regenerateToken);
  const isAuthLoadingRef = useCommittedRef(useConvexAuth().isLoading);
  const hideConnectSetup = useCallback(() => setShowConnectSetup(false), []);

  useNewRemoteConnection({
    connections,
    onNewConnection: hideConnectSetup,
  });

  useEffect(
    () => () => {
      if (copiedResetTimeoutRef.current) {
        clearTimeout(copiedResetTimeoutRef.current);
      }
    },
    [],
  );

  const activeConnections = connections ?? [];

  const handleCopyConnectCommand = async () => {
    // Checked synchronously so the clipboard write below still starts within
    // the click gesture.
    if (!token && isAuthLoadingRef.current) {
      toast.error(AUTH_LOADING_MESSAGE);
      return;
    }

    setIsPreparingCommand(true);

    try {
      const commandPromise = (async () => {
        let commandToken = token;

        if (!commandToken) {
          const result = await tokenResult();
          commandToken = result.token;
          setToken(commandToken);
        }

        return `${runCommand} --token ${commandToken}${convexUrlFlag}`;
      })();

      // Start the clipboard write during the click gesture. Safari can expire
      // clipboard permission while waiting for the token request to finish.
      if (
        typeof ClipboardItem !== "undefined" &&
        typeof navigator.clipboard.write === "function"
      ) {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/plain": commandPromise.then(
              (command) => new Blob([command], { type: "text/plain" }),
            ),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(await commandPromise);
      }

      if (copiedResetTimeoutRef.current) {
        clearTimeout(copiedResetTimeoutRef.current);
      }
      setIsCommandCopied(true);
      copiedResetTimeoutRef.current = setTimeout(() => {
        setIsCommandCopied(false);
        copiedResetTimeoutRef.current = null;
      }, 2_000);
      toast.success("Connect command copied. Paste it into your terminal.");
    } catch (error) {
      console.error("Failed to prepare connect command:", error);
      toast.error("Failed to copy connect command");
    } finally {
      setIsPreparingCommand(false);
    }
  };

  const handleRegenerateToken = async () => {
    setIsResettingToken(true);

    try {
      const result = await regenerateToken();
      setToken(result.token);
      if (copiedResetTimeoutRef.current) {
        clearTimeout(copiedResetTimeoutRef.current);
        copiedResetTimeoutRef.current = null;
      }
      setIsCommandCopied(false);
      toast.success("Access token reset. Existing connections were stopped.");
    } catch (error) {
      console.error("Failed to regenerate token:", error);
      toast.error("Failed to reset access token");
    } finally {
      setIsResettingToken(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Section Header */}
      <div className="flex items-center justify-between border-b pb-3">
        <div className="flex items-center gap-2">
          <Server className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">Remote Control</h3>
        </div>
        <a
          href="https://help.hackerai.co/en/articles/12961920-connecting-a-hackerai-agent-to-your-local-machine"
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
        >
          <span>Learn more</span>
          <ExternalLink className="h-3 w-3" />
        </a>
      </div>

      {/* Active Connections */}
      <div className="space-y-3">
        <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
          Connections
        </h4>
        {activeConnections.some((connection) => !connection.isDesktop) && (
          <p className="text-xs text-muted-foreground">
            Match the connection ID with the one printed in your terminal before
            selecting a runner.
          </p>
        )}
        {activeConnections.length > 0 ? (
          <div className="space-y-2">
            {activeConnections.map((conn) => (
              <div
                key={conn.connectionId}
                className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg"
              >
                <div className="relative">
                  <Circle className="h-2.5 w-2.5 fill-green-500 text-green-500" />
                  <Circle className="h-2.5 w-2.5 fill-green-500 text-green-500 absolute inset-0 animate-ping motion-reduce:animate-none opacity-75" />
                </div>
                <Server className="h-4 w-4 text-muted-foreground shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="font-medium text-sm">
                    {conn.osInfo?.hostname || conn.name}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {conn.isDesktop
                      ? "Desktop app connected"
                      : "Remote Control connected"}
                  </div>
                  {!conn.isDesktop && (
                    <div className="text-xs text-muted-foreground font-mono">
                      {conn.connectionId.slice(0, 8)}
                    </div>
                  )}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={
                    sandboxPreference === environmentPreference(conn) &&
                    chatMode === "agent"
                  }
                  onClick={() => {
                    setSandboxPreference(environmentPreference(conn), {
                      remember: true,
                    });
                    if (
                      chatModeAccessResolved &&
                      subscription === "free" &&
                      selectedModel !== "auto"
                    ) {
                      setSelectedModel("auto");
                    }
                    if (chatMode !== "agent") setChatMode("agent");
                    toast.success("Computer selected for Agent mode.");
                  }}
                >
                  {sandboxPreference === environmentPreference(conn) &&
                  chatMode === "agent"
                    ? "Selected"
                    : "Select"}
                </Button>
              </div>
            ))}
            {!showConnectSetup ? (
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={() => setShowConnectSetup(true)}
              >
                <Terminal className="mr-2 h-3.5 w-3.5" />
                Connect another machine
              </Button>
            ) : null}
          </div>
        ) : connections === undefined ? (
          <div
            role="status"
            className="flex flex-col items-center justify-center py-6 px-4 bg-muted/30 rounded-lg"
          >
            <div className="h-8 w-8 rounded-full bg-muted flex items-center justify-center mb-2">
              <LoaderCircle
                className="h-4 w-4 animate-spin text-muted-foreground motion-reduce:animate-none"
                aria-hidden="true"
              />
            </div>
            <p className="text-sm font-medium">Checking connections...</p>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-6 px-4 bg-muted/30 rounded-lg">
            <div className="h-8 w-8 rounded-full bg-muted flex items-center justify-center mb-2">
              <Server className="h-4 w-4 text-muted-foreground" />
            </div>
            <p className="text-sm font-medium">No active connections</p>
            <p className="text-xs text-muted-foreground">
              Connect using the commands below
            </p>
          </div>
        )}
      </div>

      {/* Quick Connect */}
      {activeConnections.length === 0 || showConnectSetup ? (
        <div className="space-y-3">
          <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
            {activeConnections.length > 0
              ? "Connect Another Machine"
              : "Quick Start"}
          </h4>
          <div className="overflow-hidden rounded-lg border bg-muted/30">
            <div className="flex items-center gap-2 p-2">
              <Terminal className="ml-1 h-4 w-4 shrink-0 text-muted-foreground" />
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap py-2 font-mono text-xs text-foreground">
                {`${runCommand} --token <token>${convexUrlFlag}`}
              </code>
              <Button
                size="sm"
                className="shrink-0 gap-1.5"
                onClick={handleCopyConnectCommand}
                disabled={isPreparingCommand || isResettingToken}
                aria-label={
                  isPreparingCommand
                    ? "Preparing connect command"
                    : isCommandCopied
                      ? "Connect command copied"
                      : "Copy connect command"
                }
              >
                {isPreparingCommand ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                ) : isCommandCopied ? (
                  <Check className="h-4 w-4" />
                ) : (
                  <Copy className="h-4 w-4" />
                )}
                <span aria-live="polite">
                  {isPreparingCommand
                    ? "Preparing..."
                    : isCommandCopied
                      ? "Copied"
                      : "Copy command"}
                </span>
              </Button>
            </div>
            <p className="border-t px-3 py-2 text-xs text-muted-foreground">
              {isPreparingCommand
                ? "Preparing connect command..."
                : "Secure token included automatically when copied."}
            </p>
          </div>
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              Paste and run it in your terminal to connect this machine.
            </p>
            {token ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={handleRegenerateToken}
                disabled={isPreparingCommand || isResettingToken}
              >
                <RefreshCw
                  className={`mr-1 h-3 w-3 ${isResettingToken ? "animate-spin" : ""}`}
                />
                {isResettingToken ? "Resetting..." : "Reset token"}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Security Notice - Compact */}
      <div className="flex items-start gap-2 p-3 bg-yellow-500/10 rounded-lg text-xs">
        <AlertTriangle className="h-4 w-4 text-yellow-600 dark:text-yellow-400 shrink-0 mt-0.5" />
        <div className="text-yellow-800 dark:text-yellow-200 space-y-1">
          <span className="font-medium">Security:</span>{" "}
          <span className="text-yellow-700 dark:text-yellow-300">
            Commands run directly on your OS. Stop anytime with Ctrl+C.
          </span>
        </div>
      </div>
    </div>
  );
};

export { RemoteControlTab };

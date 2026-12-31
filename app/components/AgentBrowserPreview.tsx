import { useQuery } from "convex/react";
import {
  Keyboard,
  Maximize2,
  MousePointerClick,
  RefreshCw,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { api } from "@/convex/_generated/api";
import { hasSavedLoginRuntimeIsolation } from "@/lib/security/saved-login-runtime-isolation";
import { normalizeBrowserInputBatch } from "@/lib/ai/browser-handoff/input";
import {
  previewActivationMask,
  previewCaptureUrl,
} from "@/lib/ai/browser-handoff/preview-activation-diagnostics";
import type {
  SidebarTerminal,
  SidebarTerminalCommandSource,
} from "@/types/chat";
import type { AgentBrowserPreviewIntent } from "@/lib/utils/agent-browser-command";
import {
  readBrowserRelay,
  sendBrowserRelayInput,
} from "@/lib/ai/browser-handoff/relay-client";
import {
  EMPTY_SAVE_LOGIN_DRAFT,
  SaveLoginFields,
  SavedLoginSaveResult,
  buildSaveLoginRequest,
} from "@/app/components/saved-logins/SaveLoginFields";
import {
  clearSavedLoginReauth,
  getSavedLoginReauth,
  savedLoginReauthBelongsTo,
  transferSavedLoginReauthToBrowserSession,
} from "@/app/hooks/useSavedLogins";
import {
  isVisuallyActive,
  subscribeVisualActivity,
  useIsVisuallyActive,
} from "@/lib/utils/visual-activity";
import { isShortcutLetter } from "@/lib/keyboard-shortcuts";

type BrowserFrame = {
  image: string;
  width: number;
  height: number;
  capturedAt: number;
  browserSessionName: string;
};

type BrowserInput =
  | { kind: "down" | "up"; x: number; y: number }
  | { kind: "move"; x: number; y: number; buttons?: 0 | 1 }
  | { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: "key"; key: string; code: string; modifiers: number }
  | { kind: "text"; text: string };

const FRAME_STALE_MS = 10_000;
const FRAME_REFRESH_MS = 4_000;

/**
 * Only a negotiated frameless 202 deferral: the unchanged WAIT body (no reason
 * key) when WAIT was requested, or reason "open" when OPEN was requested.
 * Anything else stays a real failure.
 */
function refreshDeferralReason(
  response: Response,
  data: unknown,
): "wait" | "open" | null {
  if (
    response.status !== 202 ||
    typeof data !== "object" ||
    data === null ||
    Array.isArray(data) ||
    (data as Record<string, unknown>).refreshDeferred !== true ||
    (data as Record<string, unknown>).state !== "agent" ||
    Object.prototype.hasOwnProperty.call(data, "frame")
  )
    return null;
  if (!Object.prototype.hasOwnProperty.call(data, "refreshDeferredReason"))
    return "wait";
  return (data as Record<string, unknown>).refreshDeferredReason === "open"
    ? "open"
    : null;
}

class BrowserRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The server refused only the saved login, before resuming. */
    readonly saveLoginRejected = false,
  ) {
    super(message);
  }
}

// Abort the transport and settle the UI even if a suspended fetch (or its
// response body) never reacts to abort. Late completions cannot win this race.
async function withBrowserDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  timeoutMs = 35_000,
  timeoutMessage = "Browser request timed out. Please try again.",
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    abort = () => {
      reject(signal?.reason ?? new Error("Browser request cancelled"));
      controller.abort();
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
      controller.abort();
    }, timeoutMs);
  });
  try {
    if (controller.signal.aborted) return await deadline;
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

type AgentBrowserPreviewProps = {
  chatId: string;
  agentId: string;
  liveSelection: boolean;
  browserRequested?: boolean;
  /** Diagnostic-only producer tag of the text that set browserRequested. */
  browserRequestSource?: SidebarTerminalCommandSource;
  /** Diagnostic-only closed shape of the same text's browser invocations. */
  browserRequestIntent?: AgentBrowserPreviewIntent | null;
  /** Diagnostic-only displayed phase of the selected terminal; UI state only. */
  browserRequestPhase?: SidebarTerminal["executionPhase"];
  takeoverRequest?: { requestId: string; sessionId: string };
  onTakeoverRequestConsumed?: (requestId: string) => void;
  onVisibilityChange?: (visible: boolean) => void;
  onReturnToChat?: () => void;
  runActive?: boolean;
  onJumpToLive?: () => void;
  onContinue?: (message: { id: string; text: string }) => Promise<void>;
};

type AgentBrowserPreviewInnerProps = AgentBrowserPreviewProps & {
  session: ReturnType<typeof useQuery<typeof api.browserHandoffs.getForUser>>;
};

/**
 * Displays a session's live browser and handoff controls, keeping preview
 * retries bounded and input gated by verified image freshness and control.
 */
function AgentBrowserPreviewInner({
  chatId,
  agentId,
  liveSelection,
  browserRequested = false,
  browserRequestSource,
  browserRequestIntent,
  browserRequestPhase,
  takeoverRequest,
  onTakeoverRequestConsumed,
  runActive = false,
  onJumpToLive,
  onContinue,
  onVisibilityChange,
  onReturnToChat,
  session,
}: AgentBrowserPreviewInnerProps) {
  const [frame, setFrame] = useState<BrowserFrame | null>(null);
  const [frameStaleState, setFrameStaleState] = useState(false);
  const lastObservedFrame = useRef<BrowserFrame | null>(null);
  const displayedFrameRef = useRef<BrowserFrame | null>(null);
  const lastFreshFrameAt = useRef(0);
  const frameEpoch = useRef(0);
  const lastObservedCacheRef = useRef<{
    frameHash: string | null;
    etag: string | null;
  }>({ frameHash: null, etag: null });
  const lastFreshCacheRef = useRef<{
    frameHash: string | null;
    etag: string | null;
  }>({ frameHash: null, etag: null });
  const pausedForHiddenRef = useRef(false);
  const resumedFromHiddenAtRef = useRef(-Infinity);
  const acceptFrame = useCallback(
    (
      next: BrowserFrame,
      authoritative = false,
      cache?: { frameHash?: string | null; etag?: string | null },
    ) => {
      const previous = lastObservedFrame.current;
      if (!authoritative) {
        lastObservedFrame.current = next;
        lastObservedCacheRef.current =
          cache !== undefined
            ? {
                frameHash: cache.frameHash ?? null,
                etag: cache.etag ?? null,
              }
            : { frameHash: null, etag: null };
        // Streams and ordinary GETs may replay their cache. Do not let that
        // replace a newer screenshot or renew the age of a frozen image.
        if (
          previous?.image === next.image &&
          previous.width === next.width &&
          previous.height === next.height &&
          previous.browserSessionName === next.browserSessionName
        ) {
          return;
        }
        // Displayed frame changed via ordinary GET / relay; drop any prior
        // fresh-screenshot validator so the next ?fresh=1 check cannot match a
        // stale screenshot if the page reverts.
        lastFreshCacheRef.current = { frameHash: null, etag: null };
      } else {
        lastFreshCacheRef.current =
          cache !== undefined
            ? {
                frameHash: cache.frameHash ?? null,
                etag: cache.etag ?? null,
              }
            : { frameHash: null, etag: null };
      }
      displayedFrameRef.current = next;
      frameEpoch.current++;
      lastFreshFrameAt.current = Date.now();
      setFrame(next);
      setFrameStaleState(false);
      setPreviewState("ready");
    },
    [],
  );
  const [now, setNow] = useState(Date.now);
  const visuallyActive = useIsVisuallyActive();
  const [previewState, setPreviewState] = useState("loading");
  const [controlBlocked, setControlBlocked] = useState(false);
  // The latest passive refresh yielded to the Agent's active browser WAIT, or
  // its status lookup was queued behind the Agent's still-running OPEN. It
  // never renews the frame's age or enables input; it only replaces the
  // disconnected wording while the server still reports that kind.
  const [refreshDeferred, setRefreshDeferred] = useState<
    "wait" | "open" | null
  >(null);
  const previewHealthRef = useRef({ previewState });
  useLayoutEffect(() => {
    previewHealthRef.current = { previewState };
  }, [previewState]);
  const [fullScreen, setFullScreen] = useState(false);
  const inputRef = useRef<HTMLDivElement>(null);
  const keyboardRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const keyboardActiveRef = useRef(false);
  const keyboardBeforeInputRef = useRef<
    ((event: InputEvent, element: HTMLTextAreaElement) => void) | null
  >(null);
  const attachKeyboard = useCallback((element: HTMLTextAreaElement | null) => {
    keyboardRef.current = element;
    if (!element) return;
    const listener = (event: InputEvent) =>
      keyboardBeforeInputRef.current?.(event, element);
    element.addEventListener("beforeinput", listener);
    return () => {
      element.removeEventListener("beforeinput", listener);
      if (keyboardRef.current === element) keyboardRef.current = null;
    };
  }, []);
  const touchRef = useRef<{
    id: number;
    x: number;
    y: number;
    moved: boolean;
  } | null>(null);
  const resizingRef = useRef(false);
  const [resizing, setResizing] = useState(false);
  const [touchDevice, setTouchDevice] = useState(false);
  const [touchMode, setTouchMode] = useState<"scroll" | "drag">("scroll");
  const [visibleViewport, setVisibleViewport] = useState<{
    width: number;
    height: number;
    top: number;
    left: number;
  } | null>(null);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const [relayUrl, setRelayUrl] = useState<string | null>(null);
  const relaySequence = useRef(0);
  const [relayReconnect, setRelayReconnect] = useState(0);
  const [grant, setGrant] = useState<string | null>(null);
  const [renewalPending, setRenewalPending] = useState(false);
  const [exitOpen, setExitOpen] = useState(false);
  const [note, setNote] = useState("");
  const [saveLoginDraft, setSaveLoginDraft] = useState(EMPTY_SAVE_LOGIN_DRAFT);
  const [signInToSaveNotice, setSignInToSaveNotice] = useState(false);
  const isolationEnabled = hasSavedLoginRuntimeIsolation();
  const pendingSignInDraft = useRef<{
    scope: string;
    runId: string;
    fromSessionId: string;
    draft: typeof EMPTY_SAVE_LOGIN_DRAFT;
  } | null>(null);
  const [hasTakenControl, setHasTakenControl] = useState(false);
  const exitRequestId = useRef<string | null>(null);
  const continuing = useRef<{
    requestId: string;
    started: Promise<void>;
  } | null>(null);
  const [exitRetryAvailable, setExitRetryAvailable] = useState(false);
  const lastSession = useRef<{
    scope: string;
    id: string;
    runId: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [takingControl, setTakingControl] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const grantRef = useRef<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const exposedRef = useRef<string | null>(null);
  const inputQueue = useRef<Promise<void>>(Promise.resolve());
  const bufferedInputs = useRef<BrowserInput[]>([]);
  const drainingInputs = useRef(false);
  const lastMoveAt = useRef(0);
  const mouseRef = useRef<{
    id: number;
    x: number;
    y: number;
    moved: boolean;
  } | null>(null);
  const releaseMouseRef = useRef<(() => void) | null>(null);
  const wheelHandlerRef = useRef<
    ((event: WheelEvent, element: HTMLImageElement) => void) | null
  >(null);
  const attachWheelListener = useCallback(
    (element: HTMLImageElement | null) => {
      if (!element) return;
      const listener = (event: WheelEvent) =>
        wheelHandlerRef.current?.(event, element);
      element.addEventListener("wheel", listener, { passive: false });
      return () => element.removeEventListener("wheel", listener);
    },
    [],
  );
  const resumeButtonRef = useRef<HTMLButtonElement>(null);
  const resumingRef = useRef(false);
  const scope = `${chatId}:${agentId}`;
  if (session?.sessionId)
    lastSession.current = {
      scope,
      id: session.sessionId,
      runId: session.runId,
    };
  const currentSession =
    lastSession.current?.scope === scope ? lastSession.current : null;
  const sessionId = currentSession?.id;
  const runId = currentSession?.runId;
  const activeSessionId = session?.sessionId;
  const protectedViewer = isolationEnabled && session?.isolatedBrowser === true;
  const noteStorageKey = sessionId
    ? `hackerai:browser-handoff-note:${scope}:${sessionId}`
    : null;
  const endpoint = sessionId
    ? `/api/agent/browser/${encodeURIComponent(sessionId)}`
    : null;

  // A registered browser can outlive the tool that opened it. Only show it
  // for browser tools or a handoff that still needs the user's attention.
  const showPreview =
    browserRequested ||
    fullScreen ||
    hasTakenControl ||
    session?.state === "waiting" ||
    session?.state === "claiming" ||
    session?.state === "human" ||
    session?.state === "recovery" ||
    session?.state === "resuming";
  // Diagnostic-only copy of those committed sources, read when a capture GET is
  // dispatched. Kept out of the polling effect so it never restarts its timers.
  const activationMask = previewActivationMask({
    browserRequested,
    fullScreen,
    hasTakenControl,
    sessionState: session?.state,
  });
  const activationMaskRef = useRef(activationMask);
  useLayoutEffect(() => {
    activationMaskRef.current = activationMask;
  }, [activationMask]);
  // Sent only beside the browserRequested bit (an absent tag is reported as
  // unavailable); read at dispatch like the mask so it never restarts polling.
  // The intent travels only for a live command source; the phase for any
  // command source on a non-fresh request.
  const textSourceRef = useRef({
    source: browserRequestSource,
    liveSelection,
    intent: browserRequestIntent,
    phase: browserRequestPhase,
  });
  useLayoutEffect(() => {
    textSourceRef.current = {
      source: browserRequestSource,
      liveSelection,
      intent: browserRequestIntent,
      phase: browserRequestPhase,
    };
  }, [
    browserRequestSource,
    liveSelection,
    browserRequestIntent,
    browserRequestPhase,
  ]);
  // Read at dispatch like the mask, so a state change never restarts polling.
  const sessionStateRef = useRef(session?.state);
  useLayoutEffect(() => {
    sessionStateRef.current = session?.state;
  }, [session?.state]);

  useLayoutEffect(() => {
    onVisibilityChange?.(showPreview);
    return () => onVisibilityChange?.(false);
  }, [showPreview, onVisibilityChange]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    sessionIdRef.current = sessionId ?? null;
  }, [sessionId]);

  // An ordinary viewer change in the same run must not erase an unsent draft.
  useEffect(() => {
    setSaveLoginDraft(EMPTY_SAVE_LOGIN_DRAFT);
  }, [scope, runId]);

  useEffect(() => {
    setFullScreen(false);
    setFrame(null);
    setFrameStaleState(false);
    lastObservedFrame.current = null;
    displayedFrameRef.current = null;
    lastFreshFrameAt.current = 0;
    lastObservedCacheRef.current = { frameHash: null, etag: null };
    lastFreshCacheRef.current = { frameHash: null, etag: null };
    pausedForHiddenRef.current = false;
    frameEpoch.current++;
    setPreviewState("loading");
    setControlBlocked(false);
    setRefreshDeferred(null);
    setExitOpen(false);
    const pending = pendingSignInDraft.current;
    pendingSignInDraft.current = null;
    const transferredDraft =
      protectedViewer &&
      pending &&
      pending.scope === scope &&
      pending.runId === runId &&
      pending.fromSessionId !== sessionId
        ? pending.draft
        : null;
    if (transferredDraft && pending && sessionId) {
      transferSavedLoginReauthToBrowserSession(
        chatId,
        pending.fromSessionId,
        sessionId,
      );
    }
    // Replacement prefills belong to one browser session. Only an explicit
    // protected sign-in transition carries them to a new viewer.
    setSaveLoginDraft((draft) => {
      if (transferredDraft) return transferredDraft;
      return isolationEnabled || draft.replaceSavedLoginId
        ? EMPTY_SAVE_LOGIN_DRAFT
        : draft;
    });
    setSignInToSaveNotice(!!transferredDraft);
    let savedRequestId: string | null = null;
    try {
      savedRequestId = noteStorageKey
        ? sessionStorage.getItem(`${noteStorageKey}:request`)
        : null;
      const saved = noteStorageKey
        ? sessionStorage.getItem(noteStorageKey)
        : null;
      setNote(saved?.slice(0, 4000) ?? "");
    } catch {
      setNote("");
    }
    exitRequestId.current = savedRequestId;
    continuing.current = null;
    setExitRetryAvailable(!!savedRequestId);
    setHasTakenControl(!!savedRequestId);
    setBusy(false);
    setTakingControl(false);
    setError(null);
    setPasteError(null);
    setGrant(null);
    setRenewalPending(false);
    setRelayUrl(null);
    relaySequence.current = 0;
    grantRef.current = null;
    exposedRef.current = null;
    resumingRef.current = false;
    resizingRef.current = false;
    setResizing(false);
    keyboardActiveRef.current = false;
    composingRef.current = false;
    inputQueue.current = Promise.resolve();
    bufferedInputs.current = [];
    drainingInputs.current = false;
    mouseRef.current = null;
    touchRef.current = null;
    setTouchMode("scroll");
  }, [
    chatId,
    sessionId,
    noteStorageKey,
    scope,
    runId,
    isolationEnabled,
    protectedViewer,
  ]);

  const post = useCallback(
    async (
      body: Record<string, unknown>,
      keepalive = false,
      signal?: AbortSignal,
    ) => {
      if (!endpoint) throw new Error("Browser session expired");
      return withBrowserDeadline(async (requestSignal) => {
        const response = await fetch(endpoint, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          cache: "no-store",
          keepalive,
          signal: requestSignal,
        });
        const data = await response.json().catch(() => null);
        if (!data || typeof data !== "object" || Array.isArray(data))
          throw new BrowserRequestError("Browser unavailable", response.status);
        if (!response.ok)
          throw new BrowserRequestError(
            data.state ?? data.error ?? "Browser unavailable",
            response.status,
            data.saveLoginRejected === true,
          );
        return data;
      }, signal);
    },
    [endpoint],
  );

  const effectiveState =
    session &&
    (((session.state === "human" || session.state === "claiming") &&
      (session.grantExpiresAt ?? 0) <= now) ||
      (session.state === "resuming" && session.updatedAt + 30_000 <= now))
      ? "recovery"
      : session?.state;
  // A pending TAKE has its own capture. Suspend passive reads during the
  // transition, with the last frame retaining its original age.
  const previewPollingSuspended =
    takingControl || (!grant && effectiveState === "claiming");

  useEffect(() => {
    if (
      !showPreview ||
      !endpoint ||
      !activeSessionId ||
      previewPollingSuspended
    )
      return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let inFlight = false;
    let refreshRequested = false;
    const relayActive = !!grant && !!relayUrl;
    let captureFailures = 0;
    const nextPollDelay = () => {
      const interval = relayActive ? 1000 : grantRef.current ? 200 : 1600;
      const untilRefresh =
        FRAME_REFRESH_MS - (Date.now() - lastFreshFrameAt.current);
      return untilRefresh > 0 ? Math.min(interval, untilRefresh) : interval;
    };
    const poll = async () => {
      if (stopped) return;
      if (!isVisuallyActive()) {
        pausedForHiddenRef.current = true;
        return;
      }
      pausedForHiddenRef.current = false;
      const fresh =
        lastObservedFrame.current !== null &&
        (Date.now() - lastFreshFrameAt.current >= FRAME_REFRESH_MS ||
          previewHealthRef.current.previewState !== "ready");
      // A quiet page or stalled screencast may emit heartbeats without frames.
      // Only actual frames advance freshness; verify with a conditional ?fresh=1
      // screenshot (carrying ifFrameHash / If-None-Match) once the window expires.
      if (relayActive && !fresh) {
        timer = setTimeout(poll, nextPollDelay());
        return;
      }
      const epoch = frameEpoch.current;
      let captureFailed = false;
      // Only a passive refresh while the Agent drives the browser may yield to
      // its active WAIT or OPEN; the server re-checks the state and run itself.
      const canDeferRefresh =
        fresh &&
        !relayActive &&
        !grantRef.current &&
        sessionStateRef.current === "agent";
      inFlight = true;
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 8_000);
      try {
        const baseUrl = previewCaptureUrl(
          endpoint,
          fresh,
          activationMaskRef.current,
          process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT,
          canDeferRefresh,
          textSourceRef.current,
          canDeferRefresh,
        );
        // Ordinary GETs read the sandbox stream cache while ?fresh=1 runs a
        // live screenshot capture whose JPEG encoding can differ even on an
        // unchanged page. Keep separate validators so neither source invalidates
        // the other's 304 / ifFrameHash hits.
        const displayedMatchesObserved =
          displayedFrameRef.current !== null &&
          lastObservedFrame.current !== null &&
          displayedFrameRef.current.image === lastObservedFrame.current.image &&
          displayedFrameRef.current.width === lastObservedFrame.current.width &&
          displayedFrameRef.current.height ===
            lastObservedFrame.current.height &&
          displayedFrameRef.current.browserSessionName ===
            lastObservedFrame.current.browserSessionName;
        const useObservedFallbackForFresh =
          fresh &&
          lastFreshCacheRef.current.frameHash === null &&
          lastFreshCacheRef.current.etag === null &&
          displayedMatchesObserved;
        const activeCache =
          displayedFrameRef.current === null
            ? { frameHash: null, etag: null }
            : fresh
              ? useObservedFallbackForFresh
                ? lastObservedCacheRef.current
                : lastFreshCacheRef.current
              : lastObservedFrame.current !== null
                ? lastObservedCacheRef.current
                : { frameHash: null, etag: null };
        const knownFrameHash = activeCache.frameHash;
        const requestUrl = knownFrameHash
          ? `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}ifFrameHash=${encodeURIComponent(knownFrameHash)}`
          : baseUrl;
        const knownEtag = activeCache.etag;
        const response = await fetch(requestUrl, {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
          ...(knownEtag ? { headers: { "If-None-Match": knownEtag } } : {}),
        });
        if (stopped || frameEpoch.current !== epoch) return;
        const responseEtag = response.headers?.get?.("etag") ?? null;
        if (response.status === 304) {
          captureFailures = 0;
          setRefreshDeferred(null);
          if (displayedFrameRef.current !== null) {
            if (fresh) {
              lastFreshCacheRef.current = {
                frameHash: activeCache.frameHash,
                etag: responseEtag ?? activeCache.etag,
              };
              const nowAt = Date.now();
              lastFreshFrameAt.current = nowAt;
              setFrameStaleState(false);
              setPreviewState("ready");
            } else if (responseEtag) {
              lastObservedCacheRef.current = {
                frameHash: lastObservedCacheRef.current.frameHash,
                etag: responseEtag,
              };
            }
          } else {
            lastObservedCacheRef.current = { frameHash: null, etag: null };
            lastFreshCacheRef.current = { frameHash: null, etag: null };
          }
          return;
        }
        const data = await response.json();
        // A stream/viewport response arriving during capture is newer than
        // this request. Its image and connection state must win.
        if (stopped || frameEpoch.current !== epoch) return;
        // No new image: a deferral keeps the current frame, its age and input
        // rules, and retries the strict screenshot at the normal cadence.
        const deferred = canDeferRefresh
          ? refreshDeferralReason(response, data)
          : null;
        setRefreshDeferred(deferred);
        if (deferred) return;
        if (data.frame) setControlBlocked(data.controlBlocked === true);
        if (
          response.ok &&
          response.status !== 202 &&
          data.frameUnchanged === true
        ) {
          // acceptFrame alone records validators, and only when it accepts this
          // metadata or confirms it matches the tracked frame.
          captureFailures = 0;
          const existing = fresh
            ? displayedFrameRef.current
            : lastObservedFrame.current;
          if (existing !== null && displayedFrameRef.current !== null) {
            const meta =
              data.frame && typeof data.frame === "object"
                ? (data.frame as Partial<BrowserFrame>)
                : undefined;
            const merged: BrowserFrame = {
              image: existing.image,
              width:
                typeof meta?.width === "number" ? meta.width : existing.width,
              height:
                typeof meta?.height === "number"
                  ? meta.height
                  : existing.height,
              capturedAt:
                typeof meta?.capturedAt === "number"
                  ? meta.capturedAt
                  : existing.capturedAt,
              browserSessionName:
                typeof meta?.browserSessionName === "string"
                  ? meta.browserSessionName
                  : existing.browserSessionName,
            };
            acceptFrame(merged, fresh, {
              frameHash:
                typeof data.frameHash === "string"
                  ? data.frameHash
                  : activeCache.frameHash,
              etag: responseEtag ?? activeCache.etag,
            });
          } else {
            if (fresh) {
              lastFreshCacheRef.current = { frameHash: null, etag: null };
            } else {
              lastObservedCacheRef.current = { frameHash: null, etag: null };
            }
          }
          return;
        }
        if (!response.ok || response.status === 202 || !data.frame) {
          captureFailed = true;
          const transient =
            response.status >= 500 ||
            response.status === 408 ||
            response.status === 429;
          // A failed watchdog capture is not proof the live relay is lost.
          // Keep the last verified image usable only within its stale deadline.
          if (!relayActive || !transient)
            setPreviewState(data.state ?? "disconnected");
        } else {
          captureFailures = 0;
          acceptFrame(data.frame as BrowserFrame, fresh, {
            frameHash:
              typeof data.frameHash === "string" ? data.frameHash : null,
            etag: responseEtag,
          });
        }
      } catch {
        if (!stopped && isVisuallyActive() && frameEpoch.current === epoch) {
          captureFailed = true;
          setRefreshDeferred(null);
          if (!relayActive) setPreviewState("disconnected");
        }
      } finally {
        inFlight = false;
        clearTimeout(timeout);
        if (!stopped && isVisuallyActive()) {
          if (refreshRequested) {
            refreshRequested = false;
            void poll();
          } else {
            // Fast failures must not turn initial polling or the watchdog into
            // a screenshot loop.
            // Retry promptly once, then back off without renewing image freshness.
            const delay = captureFailed
              ? 1000 * 2 ** Math.min(captureFailures++, 3)
              : nextPollDelay();
            timer = setTimeout(poll, delay);
          }
        }
      }
    };
    const onVisibilityChange = () => {
      if (stopped) return;
      if (!isVisuallyActive()) {
        pausedForHiddenRef.current = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        controller?.abort();
      } else if (pausedForHiddenRef.current) {
        pausedForHiddenRef.current = false;
        if (!relayActive) resumedFromHiddenAtRef.current = Date.now();
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (inFlight) {
          refreshRequested = true;
        } else {
          void poll();
        }
      }
    };
    const unsubscribeVisibility = subscribeVisualActivity(onVisibilityChange);
    if (!isVisuallyActive()) {
      pausedForHiddenRef.current = true;
    } else {
      void poll();
    }
    return () => {
      stopped = true;
      pausedForHiddenRef.current = false;
      unsubscribeVisibility();
      if (timer) clearTimeout(timer);
      controller?.abort();
    };
  }, [
    showPreview,
    endpoint,
    activeSessionId,
    previewPollingSuspended,
    grant,
    relayUrl,
    relayReconnect,
    acceptFrame,
  ]);

  useEffect(() => {
    if (!showPreview) return;
    let lastRestartAt = -Infinity;
    const wake = () => {
      if (!isVisuallyActive()) return;
      const wokeAt = Date.now();
      setNow(wokeAt);
      const health = previewHealthRef.current;
      const lastSeenAt = lastFreshFrameAt.current;
      if (lastSeenAt > 0 && wokeAt - lastSeenAt > FRAME_STALE_MS) {
        setFrameStaleState(true);
      }
      if (
        wokeAt - resumedFromHiddenAtRef.current < 50 ||
        (health.previewState === "ready" &&
          lastSeenAt > 0 &&
          wokeAt - lastSeenAt <= FRAME_STALE_MS) ||
        wokeAt - lastRestartAt < 250
      )
        return;
      lastRestartAt = wokeAt;
      // Mobile browsers can suspend a pending fetch while backgrounded. Start
      // a new preview transport rather than waiting for that request to settle.
      setRelayReconnect((value) => value + 1);
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    const unsubscribeVisibility = subscribeVisualActivity(wake);
    return () => {
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
      unsubscribeVisibility();
    };
  }, [showPreview]);

  useEffect(() => {
    if (!relayUrl || !grant || !activeSessionId || !visuallyActive) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stream = async () => {
      try {
        await readBrowserRelay(
          relayUrl,
          grant,
          controller.signal,
          (nextFrame) => {
            if (controller.signal.aborted) return;
            acceptFrame(nextFrame);
          },
          // Heartbeats prove transport health, not image freshness.
          () => undefined,
        );
      } catch {
        if (controller.signal.aborted) return;
        setPreviewState("disconnected");
        timer = setTimeout(stream, 500);
      }
    };
    void stream();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [
    relayUrl,
    grant,
    activeSessionId,
    visuallyActive,
    relayReconnect,
    acceptFrame,
  ]);

  const hasSession = !!session;
  const hasFrame = !!frame;
  const sessionState = session?.state;
  const sessionGrantExpiresAt = session?.grantExpiresAt;
  const sessionUpdatedAt = session?.updatedAt;

  // Schedule one-shot wakes for session expiry deadlines independent of frame churn.
  useEffect(() => {
    if (!visuallyActive || !hasSession) return;

    const candidates: number[] = [];

    if (
      (sessionState === "human" || sessionState === "claiming") &&
      typeof sessionGrantExpiresAt === "number"
    ) {
      candidates.push(sessionGrantExpiresAt);
    }

    if (sessionState === "resuming" && typeof sessionUpdatedAt === "number") {
      candidates.push(sessionUpdatedAt + 30_000);
    }

    const deadlines = candidates
      .filter((deadline) => deadline > now)
      .sort((a, b) => a - b);

    if (deadlines.length === 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (targetIndex: number) => {
      if (targetIndex >= deadlines.length) return;
      const delay = Math.max(0, deadlines[targetIndex] - Date.now());
      timer = setTimeout(() => {
        const firedAt = Date.now();
        setNow(firedAt);
        let nextIndex = targetIndex + 1;
        while (
          nextIndex < deadlines.length &&
          deadlines[nextIndex] <= firedAt
        ) {
          nextIndex++;
        }
        arm(nextIndex);
      }, delay);
    };

    arm(0);

    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [
    visuallyActive,
    hasSession,
    sessionState,
    sessionGrantExpiresAt,
    sessionUpdatedAt,
    now,
  ]);

  // Self-rearming frame staleness timer: incoming video frames advance
  // lastFreshFrameAt without tearing down and recreating setTimeout per frame.
  useEffect(() => {
    if (
      !visuallyActive ||
      !hasSession ||
      !hasFrame ||
      previewState !== "ready" ||
      frameStaleState
    ) {
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleStaleCheck = () => {
      const seenAt = lastFreshFrameAt.current;
      if (seenAt <= 0) return;
      const remaining = seenAt + FRAME_STALE_MS + 1 - Date.now();
      if (remaining <= 0) {
        setFrameStaleState(true);
        return;
      }
      timer = setTimeout(() => {
        const currentSeenAt = lastFreshFrameAt.current;
        if (currentSeenAt <= 0) return;
        const nextRemaining = currentSeenAt + FRAME_STALE_MS + 1 - Date.now();
        if (nextRemaining <= 0) {
          setFrameStaleState(true);
        } else {
          scheduleStaleCheck();
        }
      }, remaining);
    };

    scheduleStaleCheck();

    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [visuallyActive, hasSession, hasFrame, previewState, frameStaleState]);

  useEffect(() => {
    if (!endpoint || !grant || !activeSessionId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    let inFlight = false;
    let failures = 0;
    let confirmedUntil = Date.now() + 20_000;
    const current = () =>
      !stopped &&
      !resumingRef.current &&
      mountedRef.current &&
      sessionIdRef.current === sessionId &&
      grantRef.current === grant;
    const renew = async () => {
      if (!current() || inFlight) return;
      clearTimeout(timer);
      inFlight = true;
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 8_000);
      const startedAt = performance.now();
      try {
        const data = await post(
          { action: "heartbeat", grant },
          false,
          controller.signal,
        );
        if (!current()) return;
        const roundTrip = Math.max(0, performance.now() - startedAt);
        const serverWork = Number.isFinite(data.processingDurationMs)
          ? Math.max(0, Math.min(roundTrip, data.processingDurationMs))
          : 0;
        // The server's remaining lease already excludes its processing time.
        // Subtract only the rest of the round trip as a conservative bound on
        // response transit, without requiring synchronized machine clocks.
        const remaining = Number.isFinite(data.leaseValidForMs)
          ? Math.max(
              0,
              Math.min(25_000, data.leaseValidForMs) - (roundTrip - serverWork),
            )
          : 20_000 - roundTrip;
        if (remaining <= 0) throw new Error("Renewal arrived after its lease");
        confirmedUntil = Date.now() + remaining;
        failures = 0;
        setRenewalPending(false);
        setError((previous) =>
          previous === "Reconnecting browser control. Input is paused."
            ? null
            : previous,
        );
        timer = setTimeout(
          renew,
          Math.max(250, Math.min(8_000, remaining / 3)),
        );
      } catch (cause) {
        if (!current()) return;
        const status = cause instanceof BrowserRequestError ? cause.status : 0;
        const rejected =
          status >= 400 && status < 500 && status !== 408 && status !== 429;
        // A temporary transport failure is not proof that ownership expired.
        // Pause input while retrying, but never renew concurrently or forever.
        if (!rejected && ++failures < 3 && Date.now() < confirmedUntil) {
          setRenewalPending(true);
          setError("Reconnecting browser control. Input is paused.");
          timer = setTimeout(
            renew,
            Math.min(1_000, confirmedUntil - Date.now()),
          );
          return;
        }
        grantRef.current = null;
        setGrant(null);
        setRenewalPending(false);
        setPreviewState("recovery");
        setError(
          rejected
            ? "Control expired. Reconnect or choose Exit takeover to continue."
            : "Browser connection lost. Reconnect or choose Exit takeover to continue.",
        );
        // Relinquish only this grant, keeping the Agent paused. This avoids a
        // fresh 30-second wait when the database renewed but its relay failed.
        if (!rejected)
          void post({ action: "release", grant }, true).catch(() => undefined);
      } finally {
        clearTimeout(timeout);
        inFlight = false;
      }
    };
    const wake = () => {
      if (isVisuallyActive()) void renew();
    };
    // Renew promptly after acquisition and after returning from a throttled tab.
    timer = setTimeout(renew, 1_000);
    window.addEventListener("focus", wake);
    const unsubscribeVisibility = subscribeVisualActivity(wake);
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller?.abort();
      window.removeEventListener("focus", wake);
      unsubscribeVisibility();
    };
  }, [endpoint, grant, post, sessionId, activeSessionId]);

  // Closing the sidebar or changing runs releases input without resuming the
  // Agent. A lost network is covered by the short lease and paused gate.
  useEffect(() => {
    return () => {
      const activeGrant = grantRef.current;
      if (!activeGrant || !endpoint) return;
      grantRef.current = null;
      void fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "release", grant: activeGrant }),
        keepalive: true,
        cache: "no-store",
      }).catch(() => undefined);
    };
  }, [endpoint]);

  const frameStale =
    (!!grant && renewalPending) ||
    !session ||
    !frame ||
    previewState !== "ready" ||
    frameStaleState;
  const human = !!grant && !!session;
  // Tool history does not change this live, owner-scoped browser session.
  const canTake =
    !controlBlocked &&
    !frameStale &&
    !human &&
    !exitRetryAvailable &&
    (effectiveState === "agent" ||
      effectiveState === "waiting" ||
      effectiveState === "recovery");
  const canResume =
    (!!session && !frameStale && (human || effectiveState === "recovery")) ||
    (!session && hasTakenControl) ||
    (effectiveState === "agent" && exitRetryAvailable);
  // Saving needs this tab's live grant and a run whose worker takes the save.
  const offerSaveLogin = !!session && runActive && human;

  // Clear Sign in again only once the worker finishes saving (or reports the
  // target was deleted), so a transient export/filter failure can be retried.
  // Another browser session's outcome never clears a target this one claimed.
  const loginSave = session?.loginSave;
  const loginSaveStatus = loginSave?.status;
  const loginSaveCode =
    loginSave && "code" in loginSave ? loginSave.code : undefined;
  useEffect(() => {
    if (!activeSessionId) return;
    if (loginSaveStatus !== "saved" && loginSaveCode !== "not_found") return;
    const reauth = getSavedLoginReauth();
    if (reauth && savedLoginReauthBelongsTo(reauth, chatId, activeSessionId)) {
      clearSavedLoginReauth();
    }
  }, [chatId, activeSessionId, loginSaveStatus, loginSaveCode]);

  useLayoutEffect(() => {
    if (grant && fullScreen) inputRef.current?.focus({ preventScroll: true });
  }, [grant, fullScreen]);

  const takeControl = useCallback(async () => {
    if (!canTake || !frame || busy) return;
    if (!liveSelection) onJumpToLive?.();
    setTakingControl(true);
    setFullScreen(true);
    setBusy(true);
    setError(null);
    try {
      const data = await post({
        action: "take",
        browserSessionName: frame.browserSessionName,
      });
      if (!mountedRef.current || sessionIdRef.current !== sessionId) {
        void post({ action: "release", grant: data.grant }, true).catch(
          () => undefined,
        );
        return;
      }
      // A reconnect can replace a grant before its old request settles. Give
      // the new grant its own queue and buffer; old finally blocks compare the
      // buffer identity before cleaning up, so they cannot drop new input.
      inputQueue.current = Promise.resolve();
      bufferedInputs.current = [];
      drainingInputs.current = false;
      grantRef.current = data.grant;
      setGrant(data.grant);
      setRenewalPending(false);
      setRelayUrl(data.relayUrl ?? null);
      relaySequence.current = 0;
      setFullScreen(true);
      acceptFrame(data.frame, true);
      setExitOpen(false);
      setHasTakenControl(true);
    } catch (cause) {
      if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
      if (!hasTakenControl) setFullScreen(false);
      setError(
        cause instanceof Error ? cause.message : "Could not take control",
      );
    } finally {
      if (mountedRef.current && sessionIdRef.current === sessionId) {
        setBusy(false);
        setTakingControl(false);
      }
    }
  }, [
    canTake,
    frame,
    busy,
    liveSelection,
    onJumpToLive,
    post,
    sessionId,
    hasTakenControl,
    acceptFrame,
  ]);

  const consumedTakeoverRequest = useRef<string | null>(null);
  useEffect(() => {
    if (
      !takeoverRequest ||
      consumedTakeoverRequest.current === takeoverRequest.requestId
    )
      return;
    if (session === undefined) return;
    if (
      takeoverRequest.sessionId !== activeSessionId ||
      human ||
      (effectiveState !== "waiting" && effectiveState !== "recovery")
    ) {
      consumedTakeoverRequest.current = takeoverRequest.requestId;
      onTakeoverRequestConsumed?.(takeoverRequest.requestId);
      return;
    }
    if (!canTake || busy) return;
    // A fresh frame and the same waiting session must still match the click.
    // Consume before posting: a failed request needs another explicit click.
    consumedTakeoverRequest.current = takeoverRequest.requestId;
    onTakeoverRequestConsumed?.(takeoverRequest.requestId);
    void takeControl();
  }, [
    takeoverRequest,
    onTakeoverRequestConsumed,
    session,
    activeSessionId,
    human,
    effectiveState,
    canTake,
    busy,
    takeControl,
  ]);

  const resumeAgent = async () => {
    if (!canResume || resumingRef.current) return;
    // A save needs the live run that takes it; otherwise nothing is sent.
    const saveLogin = offerSaveLogin
      ? buildSaveLoginRequest(saveLoginDraft)
      : { request: undefined };
    if ("error" in saveLogin) {
      setError(saveLogin.error);
      return;
    }
    releaseMouseRef.current?.();
    resumingRef.current = true;
    const activeGrant = grantRef.current;
    setBusy(true);
    setError(null);
    try {
      // Finish accepted keystrokes before revoking control. Once resume starts,
      // new input is ignored so the queue cannot grow while it drains.
      await withBrowserDeadline(
        () => inputQueue.current,
        undefined,
        10_000,
        "Browser input timed out. Some clicks or text may not have been sent. Reconnect and check the page before continuing.",
      );
      if (
        !mountedRef.current ||
        sessionIdRef.current !== sessionId ||
        grantRef.current !== activeGrant
      )
        return;
      setExitRetryAvailable(true);
      const requestId = (exitRequestId.current ??= crypto.randomUUID());
      try {
        if (noteStorageKey)
          sessionStorage.setItem(`${noteStorageKey}:request`, requestId);
      } catch {
        // Retain the in-memory retry key when storage is unavailable.
      }
      // The worker can register a replacement before the HTTP response arrives.
      pendingSignInDraft.current =
        isolationEnabled && !protectedViewer && saveLogin.request && session
          ? {
              scope,
              runId: session.runId,
              fromSessionId: session.sessionId,
              draft: saveLoginDraft,
            }
          : null;
      const data = await post({
        action: "resume",
        grant: activeGrant,
        browserSessionName: frame?.browserSessionName,
        requestId,
        note,
        ...(saveLogin.request && { saveLogin: saveLogin.request }),
      });
      if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
      if (data.protectedSignInTransition !== true)
        pendingSignInDraft.current = null;
      grantRef.current = null;
      setGrant(null);
      if (data.restart) {
        if (!onContinue)
          throw new Error(
            "Your note is saved. Reopen this chat to continue the Agent.",
          );
        // A UI deadline does not cancel admission. Retry the same promise so
        // a slow or late success cannot submit a second Agent turn.
        if (continuing.current?.requestId !== requestId) {
          const started = onContinue(data.continuation);
          continuing.current = { requestId, started };
          void started.catch(() => {
            if (continuing.current?.started === started)
              continuing.current = null;
          });
        }
        const started = continuing.current.started;
        await withBrowserDeadline(() => started, undefined, 30_000);
      }
      // Starting a run can register a new browser before admission resolves.
      // A completion from the old session must not close or clear its takeover.
      if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
      setFullScreen(false);
      setExitOpen(false);
      setNote("");
      if (data.protectedSignInTransition === true && isolationEnabled) {
        setPreviewState("loading");
      } else {
        setSaveLoginDraft(EMPTY_SAVE_LOGIN_DRAFT);
        setSignInToSaveNotice(false);
      }
      try {
        if (noteStorageKey) {
          sessionStorage.removeItem(noteStorageKey);
          sessionStorage.removeItem(`${noteStorageKey}:request`);
        }
      } catch {
        // Storage may be unavailable; the submitted context is already saved.
      }
      exitRequestId.current = null;
      continuing.current = null;
      setExitRetryAvailable(false);
      setError(null);
      setHasTakenControl(false);
      if (data.frame && data.protectedSignInTransition !== true) {
        acceptFrame(data.frame, true);
      }
    } catch (cause) {
      if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
      pendingSignInDraft.current = null;
      if (cause instanceof BrowserRequestError && cause.saveLoginRejected) {
        // Nothing was resumed or saved: keep control and note, but remove this
        // attempt's persisted retry key so reopening the sidebar does not
        // restore a stale resume retry state.
        try {
          if (noteStorageKey) {
            sessionStorage.removeItem(`${noteStorageKey}:request`);
          }
        } catch {
          // Storage may be unavailable; in-memory retry state is cleared below.
        }
        exitRequestId.current = null;
        continuing.current = null;
        setExitRetryAvailable(false);
        setError(cause.message);
        return;
      }
      grantRef.current = null;
      setGrant(null);
      setError(
        cause instanceof Error ? cause.message : "Could not resume Agent",
      );
      setPreviewState("recovery");
    } finally {
      if (mountedRef.current && sessionIdRef.current === sessionId) {
        resumingRef.current = false;
        setBusy(false);
      }
    }
  };

  const sendInput = (input: BrowserInput, coalesceMove = true) => {
    const activeGrant = grantRef.current;
    if (
      !activeGrant ||
      (frameStale && input.kind !== "up") ||
      resumingRef.current
    )
      return;
    if (resizingRef.current && ["move", "down", "wheel"].includes(input.kind))
      return;
    // Hover is advisory. Held movement must survive a slow request, or a drag
    // becomes a press/release without any displacement. Native HTML5 dragging
    // also needs an initial move to start dragging before moving over a target.
    // Keep the first and latest adjacent held moves; never coalesce across a
    // press, release, wheel event or keystroke.
    if (input.kind === "move" && !input.buttons && drainingInputs.current)
      return;
    const buffer = bufferedInputs.current;
    const previous = buffer.at(-1);
    const penultimate = buffer.at(-2);
    if (
      coalesceMove &&
      input.kind === "move" &&
      previous?.kind === "move" &&
      previous.buttons === input.buttons &&
      (!input.buttons ||
        (penultimate?.kind === "move" && penultimate.buttons === input.buttons))
    )
      buffer[buffer.length - 1] = input;
    else buffer.push(input);
    if (drainingInputs.current) return;
    drainingInputs.current = true;
    // Keep one ordered request in flight. Input arriving during its round trip
    // is sent together next, rather than adding a round trip per character.
    inputQueue.current = inputQueue.current
      .catch(() => undefined)
      .then(async () => {
        while (buffer.length && grantRef.current === activeGrant) {
          const inputs: BrowserInput[] = [];
          while (buffer.length && inputs.length < 16) {
            // Share the server's event AND serialized-size bounds. Newline key
            // pairs are larger than ordinary text and can hit the byte limit first.
            if (!normalizeBrowserInputBatch([...inputs, buffer[0]])) {
              if (!inputs.length) throw new Error("Unsupported browser input");
              break;
            }
            inputs.push(buffer.shift()!);
          }
          if (relayUrl) {
            await sendBrowserRelayInput(
              relayUrl,
              activeGrant,
              ++relaySequence.current,
              inputs,
            );
          } else {
            await post({ action: "input", grant: activeGrant, inputs });
          }
        }
      })
      .catch(() => {
        if (
          !mountedRef.current ||
          sessionIdRef.current !== sessionId ||
          grantRef.current !== activeGrant
        )
          return;
        grantRef.current = null;
        setGrant(null);
        setRenewalPending(false);
        setPreviewState("recovery");
        setError("Browser input disconnected. Reconnect before continuing.");
      })
      .finally(() => {
        if (bufferedInputs.current === buffer) {
          bufferedInputs.current = [];
          drainingInputs.current = false;
        }
      });
  };

  const releaseMouse = () => {
    const mouse = mouseRef.current;
    mouseRef.current = null;
    if (!mouse) return;
    // Flush the final position before release, even if the last pointermove
    // was throttled or a request was still in flight.
    if (mouse.moved) {
      sendInput({ kind: "move", x: mouse.x, y: mouse.y, buttons: 1 });
      // Entering a new native drop target only fires dragenter. A distinct
      // final move must deliver dragover before release, even at the same point.
      sendInput({ kind: "move", x: mouse.x, y: mouse.y, buttons: 1 }, false);
    }
    sendInput({ kind: "up", x: mouse.x, y: mouse.y });
  };
  useLayoutEffect(() => {
    releaseMouseRef.current = releaseMouse;
  });
  useEffect(() => {
    const release = () => releaseMouseRef.current?.();
    const visibility = () => {
      if (!isVisuallyActive()) release();
    };
    window.addEventListener("blur", release);
    const unsubscribeVisibility = subscribeVisualActivity(visibility);
    return () => {
      window.removeEventListener("blur", release);
      unsubscribeVisibility();
    };
  }, []);
  useLayoutEffect(() => {
    if (frameStale || !human || exitOpen || resizing)
      releaseMouseRef.current?.();
  }, [frameStale, human, exitOpen, resizing]);

  // Layout follows the visible area, including keyboard occlusion and rotation.
  useEffect(() => {
    if (!fullScreen && !exitOpen) return;
    setTouchDevice(
      window.matchMedia?.("(any-pointer: coarse)").matches ?? false,
    );
    const measure = () => {
      const viewport = window.visualViewport;
      setVisibleViewport({
        width: Math.round(viewport?.width ?? window.innerWidth),
        height: Math.round(viewport?.height ?? window.innerHeight),
        top: viewport?.offsetTop ?? 0,
        left: viewport?.offsetLeft ?? 0,
      });
    };
    measure();
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("scroll", measure);
    return () => {
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("scroll", measure);
    };
  }, [fullScreen, exitOpen]);

  // Keep this viewport on resume: the Agent must inspect the layout the user
  // just edited, taking a fresh snapshot instead of reusing old coordinates.
  const viewportWidth = visibleViewport?.width;
  const viewportHeight = visibleViewport?.height;
  useEffect(() => {
    if (exitOpen) {
      // The note keyboard only changes the local dialog. Keep the remote page
      // at the last visible size until the user returns to the browser.
      resizingRef.current = false;
      setResizing(false);
      return;
    }
    if (!fullScreen || !grant || !viewportWidth || !viewportHeight) return;
    const width = Math.max(240, Math.min(2560, viewportWidth));
    const height = Math.max(240, Math.min(2560, viewportHeight));
    let cancelled = false;
    resizingRef.current = true;
    setResizing(true);
    // Coalesce keyboard animation and rotation. Serialize with input so no click
    // can use coordinates from a frame captured before the resize.
    const timer = setTimeout(() => {
      inputQueue.current = inputQueue.current
        .catch(() => undefined)
        .then(async () => {
          if (cancelled || grantRef.current !== grant || resumingRef.current)
            return;
          try {
            const data = await post({
              action: "viewport",
              grant,
              width,
              height,
            });
            if (cancelled || grantRef.current !== grant) return;
            if (!data.frame) throw new Error("Browser resize unavailable");
            acceptFrame(data.frame, true);
          } catch {
            // Even after the note opens, a failed in-flight resize leaves this
            // grant unsafe for input or resume. A replacement grant is isolated.
            if (grantRef.current !== grant) return;
            grantRef.current = null;
            setGrant(null);
            setPreviewState("recovery");
            setError(
              "Browser resize disconnected. Reconnect before continuing.",
            );
          } finally {
            if (!cancelled) {
              resizingRef.current = false;
              setResizing(false);
            }
          }
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    fullScreen,
    exitOpen,
    grant,
    visibleViewport?.width,
    visibleViewport?.height,
    viewportWidth,
    viewportHeight,
    post,
    acceptFrame,
  ]);

  const sendText = (text: string) => {
    const chars = [...text.replace(/\r\n?/g, "\n")];
    for (let i = 0; i < chars.length; i += 31)
      sendInput({ kind: "text", text: chars.slice(i, i + 31).join("") });
  };

  const commitKeyboard = (element: HTMLTextAreaElement, inputType?: string) => {
    const text = element.value;
    // Reset after commit, never while the IME is still composing.
    element.value = "";
    if (inputType === "deleteContentBackward")
      sendInput({
        kind: "key",
        key: "Backspace",
        code: "Backspace",
        modifiers: 0,
      });
    else if (inputType === "deleteContentForward")
      sendInput({ kind: "key", key: "Delete", code: "Delete", modifiers: 0 });
    else if (inputType === "insertLineBreak" || inputType === "insertParagraph")
      sendInput({ kind: "key", key: "Enter", code: "Enter", modifiers: 0 });
    else if (text) sendText(text);
  };

  useLayoutEffect(() => {
    keyboardBeforeInputRef.current = (event, element) => {
      // Empty editable elements may emit beforeinput but no input on deletion.
      // Handle those edits without inserting a sentinel into the user's text.
      if (!event.cancelable || event.isComposing || composingRef.current)
        return;
      if (
        [
          "deleteContentBackward",
          "deleteContentForward",
          "insertLineBreak",
          "insertParagraph",
        ].includes(event.inputType)
      ) {
        event.preventDefault();
        commitKeyboard(element, event.inputType);
      }
    };
  });

  const point = (event: {
    currentTarget: HTMLImageElement;
    clientX: number;
    clientY: number;
  }) => {
    if (!frame) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    // CDP's screencast metadata can report a taller device viewport than the
    // encoded frame. Input coordinates must follow the pixels the user sees.
    const width = event.currentTarget.naturalWidth || frame.width;
    const height = event.currentTarget.naturalHeight || frame.height;
    return {
      x: Math.max(
        0,
        Math.min(width, ((event.clientX - rect.left) * width) / rect.width),
      ),
      y: Math.max(
        0,
        Math.min(height, ((event.clientY - rect.top) * height) / rect.height),
      ),
    };
  };

  useLayoutEffect(() => {
    // Keep the native non-passive listener stable while using the latest grant,
    // frame and input queue. React's delegated wheel listener is passive.
    wheelHandlerRef.current = (event, element) => {
      if (!human) return;
      event.preventDefault();
      if (frameStale || !frame) return;
      const xy = point({
        currentTarget: element,
        clientX: event.clientX,
        clientY: event.clientY,
      });
      if (!xy) return;
      const unit =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.height : 1;
      sendInput({
        kind: "wheel",
        ...xy,
        deltaX: Math.max(-2000, Math.min(2000, event.deltaX * unit)),
        deltaY: Math.max(-2000, Math.min(2000, event.deltaY * unit)),
      });
    };
  });

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (
      !human ||
      frameStale ||
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229 ||
      event.key === "Unidentified" ||
      event.key === "Process" ||
      event.key === "Dead"
    )
      return;
    if (event.key === "Escape") {
      event.preventDefault();
      resumeButtonRef.current?.focus();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && isShortcutLetter(event, "v"))
      return;
    if (
      event.target === keyboardRef.current &&
      event.key.length === 1 &&
      ((!event.metaKey && !event.ctrlKey && !event.altKey) ||
        event.getModifierState("AltGraph"))
    )
      return;
    event.preventDefault();
    if (
      event.key.length === 1 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      sendInput({ kind: "text", text: event.key });
    } else {
      sendInput({
        kind: "key",
        key: event.key,
        code: event.code,
        modifiers:
          (event.altKey ? 1 : 0) +
          // The Cloud browser runs on Linux, so Cmd shortcuts use Ctrl.
          (event.ctrlKey || event.metaKey ? 2 : 0) +
          (event.shiftKey ? 8 : 0),
      });
    }
  };

  if (!showPreview) return null;

  // Wording only: frameStale, its age and every input rule stay unchanged. Only
  // a real WAIT is described as waiting; an OPEN uses the existing loading words.
  const deferredKind =
    !human && effectiveState === "agent" ? refreshDeferred : null;
  const waitDeferred = deferredKind === "wait";
  const showLoading = deferredKind === "open" || previewState === "loading";
  const statusLabel = !session
    ? session === undefined
      ? "Checking browser…"
      : runActive
        ? "Browser unavailable"
        : "Session ended"
    : human
      ? "You control this browser"
      : effectiveState === "claiming"
        ? "Pausing Agent…"
        : effectiveState === "resuming"
          ? "Resuming Agent…"
          : frameStale
            ? waitDeferred
              ? "Agent is waiting…"
              : showLoading
                ? "Connecting browser…"
                : "Preview unavailable"
            : effectiveState === "recovery"
              ? "Paused for handoff"
              : effectiveState === "human"
                ? "Waiting for browser control…"
                : effectiveState === "waiting"
                  ? "Waiting for you"
                  : "Live preview";

  const showTouchControls =
    fullScreen &&
    human &&
    (touchDevice || (visibleViewport?.width ?? 1024) < 1024);
  const narrowTouchToolbar = (visibleViewport?.width ?? 1024) < 360;

  const browserContent = (
    <section
      className={
        fullScreen
          ? "flex h-full min-h-0 flex-col bg-background"
          : "mt-3 overflow-hidden rounded-xl border border-border bg-background"
      }
      aria-label="Agent browser preview"
    >
      {!fullScreen && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2 text-xs">
          <span className="font-medium text-foreground">Agent browser</span>
          <span className="text-muted-foreground" role="status">
            {statusLabel}
          </span>
          {human && !fullScreen && (
            <button
              ref={openButtonRef}
              type="button"
              onClick={() => setFullScreen(true)}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Maximize2 size={14} aria-hidden /> Open browser
            </button>
          )}
          {!human && !controlBlocked && (
            <button
              type="button"
              ref={openButtonRef}
              onClick={() => void takeControl()}
              disabled={!canTake || busy}
              aria-label="Take control of Agent browser"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              <MousePointerClick className="h-3.5 w-3.5" aria-hidden />
              {busy ? "Taking control…" : "Take control"}
            </button>
          )}
        </div>
      )}
      <div
        className={`relative bg-muted/30 ${fullScreen ? "flex min-h-0 flex-1 items-center justify-center overflow-hidden" : "max-h-[38vh] overflow-auto"} ${session && !frame ? "min-h-24" : ""}`}
      >
        {frame && (
          <div
            ref={inputRef}
            role={human ? "application" : undefined}
            tabIndex={human ? 0 : -1}
            aria-label={
              human
                ? "Control Agent browser. Escape moves focus to Exit takeover."
                : undefined
            }
            className={`${fullScreen ? "flex h-full w-full min-h-0 items-center justify-center" : ""} ${human ? "cursor-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" : ""}`}
            onKeyDown={onKeyDown}
            onPaste={(event) => {
              if (!human) return;
              event.preventDefault();
              if (frameStale || resumingRef.current) return;
              const text = event.clipboardData
                .getData("text")
                .replace(/\r\n?/g, "\n");
              if (text.length > 2048) {
                setPasteError(
                  "Nothing was pasted. Paste a smaller section (up to 2,048 characters) at a time.",
                );
                return;
              }
              setPasteError(null);
              const chars = [...text];
              for (let i = 0; i < chars.length; i += 31) {
                sendInput({
                  kind: "text",
                  text: chars.slice(i, i + 31).join(""),
                });
              }
            }}
          >
            {human && (
              <textarea
                ref={attachKeyboard}
                aria-label="Type in remote browser"
                tabIndex={-1}
                onFocus={() => {
                  keyboardActiveRef.current = true;
                }}
                disabled={frameStale || busy}
                defaultValue=""
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                className="absolute left-0 top-0 h-px w-px resize-none overflow-hidden opacity-0 text-base"
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={(event) => {
                  composingRef.current = false;
                  commitKeyboard(event.currentTarget);
                }}
                onInput={(event) => {
                  const native = event.nativeEvent as InputEvent;
                  if (!composingRef.current && !native.isComposing)
                    commitKeyboard(event.currentTarget, native.inputType);
                }}
              />
            )}
            {/* Dynamic frames are authenticated data URLs from the server. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={frame.image}
              alt="Current Agent browser viewport"
              draggable={false}
              className={
                fullScreen
                  ? "block h-auto max-h-full w-auto max-w-full touch-none select-none"
                  : "block h-auto w-full touch-none select-none"
              }
              onLoad={() => {
                if (exposedRef.current === sessionId) return;
                exposedRef.current = sessionId ?? null;
                void post({ action: "exposure" }).catch(() => undefined);
              }}
              onPointerDown={(event) => {
                if (!human || frameStale || resizingRef.current) return;
                if (event.button !== 0) return;
                if (
                  (mouseRef.current &&
                    mouseRef.current.id !== event.pointerId) ||
                  (touchRef.current && touchRef.current.id !== event.pointerId)
                )
                  return;
                event.preventDefault();
                const isTouch = event.pointerType === "touch";
                if (isTouch) setTouchDevice(true);
                if (isTouch && touchMode === "scroll") {
                  touchRef.current = {
                    id: event.pointerId,
                    x: event.clientX,
                    y: event.clientY,
                    moved: false,
                  };
                  event.currentTarget.setPointerCapture(event.pointerId);
                  return;
                }
                // A touch drag must not open the keyboard and resize the page
                // underneath the gesture. Mobile typing has its own control.
                if (!isTouch)
                  keyboardRef.current?.focus({ preventScroll: true });
                const xy = point(event);
                if (!xy) return;
                releaseMouse();
                mouseRef.current = { id: event.pointerId, ...xy, moved: false };
                lastMoveAt.current = -Infinity;
                event.currentTarget.setPointerCapture(event.pointerId);
                sendInput({ kind: "down", ...xy });
              }}
              onPointerUp={(event) => {
                if (!human || frameStale || resizingRef.current) return;
                if (event.button !== 0) return;
                const xy = point(event);
                const touch = touchRef.current;
                if (touch && touch.id === event.pointerId) {
                  if (!touch.moved && xy) {
                    sendInput({ kind: "down", ...xy });
                    sendInput({ kind: "up", ...xy });
                  }
                  touchRef.current = null;
                } else if (mouseRef.current?.id === event.pointerId) {
                  if (xy) {
                    const mouse = mouseRef.current;
                    mouse.moved ||= mouse.x !== xy.x || mouse.y !== xy.y;
                    Object.assign(mouse, xy);
                  }
                  releaseMouse();
                }
                if (event.currentTarget.hasPointerCapture?.(event.pointerId))
                  event.currentTarget.releasePointerCapture(event.pointerId);
              }}
              onPointerCancel={(event) => {
                if (touchRef.current?.id === event.pointerId)
                  touchRef.current = null;
                if (mouseRef.current?.id === event.pointerId) releaseMouse();
              }}
              onLostPointerCapture={(event) => {
                if (touchRef.current?.id === event.pointerId)
                  touchRef.current = null;
                if (mouseRef.current?.id === event.pointerId) releaseMouse();
              }}
              onPointerMove={(event) => {
                const touch = touchRef.current;
                if (touch && touch.id !== event.pointerId) return;
                if (touch && touch.id === event.pointerId) {
                  const dx = touch.x - event.clientX,
                    dy = touch.y - event.clientY;
                  if (!touch.moved && Math.hypot(dx, dy) < 8) return;
                  touch.moved = true;
                  touch.x = event.clientX;
                  touch.y = event.clientY;
                  const xy = point(event);
                  if (xy)
                    sendInput({
                      kind: "wheel",
                      ...xy,
                      deltaX: Math.max(-2000, Math.min(2000, dx)),
                      deltaY: Math.max(-2000, Math.min(2000, dy)),
                    });
                  return;
                }
                const mouse = mouseRef.current;
                if (mouse && mouse.id !== event.pointerId) return;
                if (
                  mouse &&
                  event.pointerType !== "touch" &&
                  event.buttons === 0
                ) {
                  releaseMouse();
                  return;
                }
                const xy = point(event);
                if (mouse && mouse.id === event.pointerId && xy) {
                  mouse.moved ||= mouse.x !== xy.x || mouse.y !== xy.y;
                  Object.assign(mouse, xy);
                }
                if (
                  !human ||
                  frameStale ||
                  Date.now() - lastMoveAt.current < (mouse ? 16 : 120)
                )
                  return;
                lastMoveAt.current = Date.now();
                if (xy)
                  sendInput({ kind: "move", ...xy, buttons: mouse ? 1 : 0 });
              }}
              ref={attachWheelListener}
            />
          </div>
        )}
        {resizing && human && !takingControl && (
          <div
            role="status"
            className="pointer-events-none absolute top-4 rounded-full bg-background/90 px-3 py-1 text-xs text-muted-foreground"
          >
            Adjusting browser…
          </div>
        )}
        {takingControl && (
          <div
            role="status"
            className="absolute inset-0 flex items-center justify-center bg-background/70 px-6 text-center text-sm text-foreground backdrop-blur-sm"
          >
            {effectiveState === "claiming"
              ? "Pausing Agent and connecting browser…"
              : "Requesting control…"}
          </div>
        )}
        {session && frameStale && !takingControl && (
          <div className="absolute inset-0 flex min-h-24 items-center justify-center bg-background/80 px-4 text-center text-xs text-muted-foreground backdrop-blur-sm">
            {waitDeferred
              ? "The Agent is waiting on this page. The preview refreshes when it continues."
              : showLoading
                ? "Waiting for Agent browser…"
                : previewState === "closed"
                  ? "Browser session closed"
                  : previewState === "stale"
                    ? "Browser changed. Waiting for a current frame…"
                    : "Browser preview disconnected. Input is paused."}
          </div>
        )}
      </div>
      <div
        className={
          fullScreen
            ? "pointer-events-none absolute inset-x-0 bottom-[calc(2rem+env(safe-area-inset-bottom))] z-20 flex flex-col-reverse items-center gap-2 px-4"
            : "flex shrink-0 flex-col gap-2 px-3 py-2 text-xs text-muted-foreground"
        }
      >
        <div
          className={
            showTouchControls
              ? `pointer-events-auto flex w-[358px] max-w-full flex-wrap items-center justify-center gap-2 border border-white/10 bg-neutral-950/95 p-2 shadow-lg ${narrowTouchToolbar ? "rounded-3xl" : "rounded-full"}`
              : fullScreen
                ? "flex items-center justify-center gap-2"
                : "contents"
          }
        >
          {takingControl ||
          human ||
          effectiveState === "recovery" ||
          hasTakenControl ? (
            <button
              ref={resumeButtonRef}
              type="button"
              onClick={() => {
                setExitOpen(true);
                setError(null);
              }}
              disabled={busy}
              className={`${showTouchControls ? `min-h-12 min-w-0 flex-1 bg-white px-3 py-2 text-sm font-semibold text-neutral-950 focus-visible:ring-white/80 ${narrowTouchToolbar ? "basis-full" : "basis-[120px] whitespace-nowrap"}` : `${fullScreen ? "pointer-events-auto min-h-11 shadow-lg" : "self-start"} bg-foreground px-5 py-2.5 text-sm font-medium text-background focus-visible:ring-ring`} rounded-full hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50`}
            >
              Exit takeover
            </button>
          ) : !fullScreen ? (
            <span>
              {!session
                ? session === undefined
                  ? "Checking whether this Agent has an active browser session."
                  : runActive
                    ? "Take control is available after an eligible Cloud Agent opens its browser."
                    : "This Agent run has ended, so browser control is unavailable. Ask the Agent to reopen the page and wait for you to take control."
                : controlBlocked
                  ? "You can watch but not take control while this task’s internet access is limited."
                  : effectiveState === "human" && !human
                    ? "If you just reloaded, controls will recover shortly. Otherwise, continue in the window already controlling this browser. The Agent stays paused."
                    : !liveSelection
                      ? "This browser is live. Take control to pause the Agent; the tool history below is earlier."
                      : frameStale
                        ? "Take control will be available when the live browser preview connects."
                        : "Take control to click and type. The Agent’s browser actions pause until you resume."}
            </span>
          ) : null}
          {showTouchControls && (
            <>
              <div
                role="group"
                aria-label="Touch gesture mode"
                className="flex h-11 w-[132px] max-w-full shrink-0 rounded-full bg-white/10"
              >
                {(["scroll", "drag"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={touchMode === mode}
                    onClick={() => {
                      releaseMouse();
                      touchRef.current = null;
                      setTouchMode(mode);
                    }}
                    className={`relative h-11 min-w-0 flex-1 rounded-full text-sm font-medium before:absolute before:inset-[3px] before:rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 ${touchMode === mode ? "text-neutral-950 before:bg-neutral-200" : "text-white hover:bg-white/10"}`}
                  >
                    <span className="relative">
                      {mode === "scroll" ? "Scroll" : "Drag"}
                    </span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                aria-label="Show browser keyboard"
                title="Show keyboard"
                onClick={() =>
                  keyboardRef.current?.focus({ preventScroll: true })
                }
                className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-white/5 text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
              >
                <Keyboard size={20} aria-hidden />
              </button>
            </>
          )}
        </div>
        {session && !liveSelection && onJumpToLive && (
          <button
            type="button"
            onClick={onJumpToLive}
            className="self-start font-medium text-foreground underline underline-offset-2"
          >
            Return to live browser
          </button>
        )}
        {fullScreen && session && !human && hasTakenControl && (
          <div className="pointer-events-auto flex max-w-sm flex-col items-center gap-2 rounded-xl border border-border bg-background px-4 py-3 text-center text-sm shadow-lg">
            <p role="status" className="text-muted-foreground">
              {exitRetryAvailable
                ? "Finish the pending exit or return to chat before taking control again."
                : effectiveState === "human" || effectiveState === "claiming"
                  ? "Waiting for the previous control session to release…"
                  : "Browser control disconnected. Reconnect to click and type."}
            </p>
            <button
              type="button"
              onClick={() => void takeControl()}
              disabled={!canTake || busy}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-2 font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw size={14} aria-hidden />
              {busy ? "Reconnecting…" : "Reconnect control"}
            </button>
          </div>
        )}
        {session?.loginSave && (
          <SavedLoginSaveResult result={session.loginSave} />
        )}
        {signInToSaveNotice &&
          protectedViewer &&
          !session?.loginSave &&
          (session?.state === "waiting" ||
            session?.state === "claiming" ||
            session?.state === "human") && (
            <p role="status" className="text-sm text-muted-foreground">
              Sign in once on this page to save this login.
            </p>
          )}
        {(error || pasteError) && (
          <span
            role="alert"
            className={`text-sm text-destructive ${fullScreen ? "max-w-sm rounded-xl border border-border bg-background px-4 py-3 text-center shadow-lg" : ""}`}
          >
            {error || pasteError}
          </span>
        )}
        {session && frameStale && (
          <button
            type="button"
            onClick={() => {
              lastFreshFrameAt.current = 0;
              lastObservedCacheRef.current = { frameHash: null, etag: null };
              lastFreshCacheRef.current = { frameHash: null, etag: null };
              setFrameStaleState(false);
              setPreviewState("loading");
              setRelayReconnect((value) => value + 1);
            }}
            className={`pointer-events-auto inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline ${fullScreen ? "rounded-lg border border-border bg-background px-3 py-2 text-sm shadow-lg" : "self-start"}`}
          >
            <RefreshCw size={12} aria-hidden /> Reconnect preview
          </button>
        )}
      </div>
    </section>
  );

  // Keep the controller mounted while switching views. A route navigation
  // would release the grant and interrupt queued input and the Agent pause.
  return (
    <>
      <Dialog open={fullScreen} onOpenChange={setFullScreen}>
        {!fullScreen && browserContent}
        <DialogContent
          showCloseButton={false}
          style={
            visibleViewport
              ? {
                  width: visibleViewport.width,
                  height: visibleViewport.height,
                  top: visibleViewport.top,
                  left: visibleViewport.left,
                }
              : undefined
          }
          className="inset-0 top-0 left-0 flex h-dvh w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-0 p-0 duration-0 sm:max-w-none"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            inputRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = openButtonRef.current?.disabled
              ? resumeButtonRef.current
              : openButtonRef.current;
            target?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(event) => {
            // Escape leaves remote keyboard control, rather than silently
            // dismissing the workspace or resuming the Agent.
            event.preventDefault();
            resumeButtonRef.current?.focus();
          }}
        >
          <DialogTitle className="sr-only">Browser control</DialogTitle>
          <DialogDescription className="sr-only">
            Interact with the Agent browser while the Agent is paused. Choose
            Exit takeover to continue the Agent.
          </DialogDescription>
          {fullScreen && browserContent}
        </DialogContent>
      </Dialog>
      <Dialog
        open={exitOpen}
        onOpenChange={(open) => {
          if (!busy) setExitOpen(open);
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
          style={
            visibleViewport
              ? {
                  maxHeight: Math.max(0, visibleViewport.height - 32),
                  maxWidth: Math.min(
                    512,
                    Math.max(0, visibleViewport.width - 32),
                  ),
                  top: visibleViewport.top + visibleViewport.height / 2,
                  left: visibleViewport.left + visibleViewport.width / 2,
                }
              : undefined
          }
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            // This dialog has no Radix trigger. Restore remote keyboard input
            // on cancel, or the preview control after a successful handoff.
            const target = fullScreen
              ? human
                ? keyboardActiveRef.current
                  ? keyboardRef.current
                  : inputRef.current
                : resumeButtonRef.current
              : openButtonRef.current?.disabled
                ? resumeButtonRef.current
                : openButtonRef.current;
            target?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-2 sm:px-6">
            <DialogTitle className="text-xl">
              Tell HackerAI what you did
            </DialogTitle>
            <DialogClose asChild>
              <button
                type="button"
                aria-label="Close"
                disabled={busy}
                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              >
                <X size={18} aria-hidden />
              </button>
            </DialogClose>
          </div>
          <div className="min-h-0 overflow-y-auto px-4 pt-2 pb-4 sm:px-6 space-y-4">
            <DialogDescription>
              Add an optional note, such as “I signed in,” to help HackerAI
              continue. You can also continue without a note.
            </DialogDescription>
            <textarea
              aria-label="What did you do? (optional)"
              placeholder="e.g. I've signed in…"
              value={note}
              onChange={(event) => {
                const value = event.target.value;
                setNote(value);
                // Keep unsent context through reconnect/remount, scoped to this
                // browser session and tab. Never persist the control grant.
                try {
                  if (noteStorageKey) {
                    if (value) sessionStorage.setItem(noteStorageKey, value);
                    else sessionStorage.removeItem(noteStorageKey);
                  }
                } catch {
                  // Typing and continuing still work when browser storage is blocked.
                }
              }}
              maxLength={4000}
              disabled={busy || exitRetryAvailable}
              className="h-24 min-h-20 w-full resize-y rounded-xl border border-input bg-muted/40 p-3 text-base sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            {offerSaveLogin && (
              <SaveLoginFields
                chatId={chatId}
                browserSessionId={activeSessionId}
                value={saveLoginDraft}
                onChange={setSaveLoginDraft}
                disabled={busy || exitRetryAvailable}
              />
            )}
            {!session && (
              <p className="text-sm text-muted-foreground">
                This run has ended. Continue will start a new Agent turn with
                your saved context.
              </p>
            )}
            {session && !canResume && !busy && (
              <p role="status" className="text-sm text-muted-foreground">
                {exitRetryAvailable
                  ? "Your note is saved. Check the chat before trying to continue again."
                  : "Reconnect the browser preview to continue. You can return to chat while the Agent stays paused. Your note is saved."}
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-col justify-end gap-2 border-t px-4 py-3 sm:flex-row sm:px-6">
            {fullScreen && (!canResume || exitRetryAvailable) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  // The server resets the pointer on the next take/resume.
                  mouseRef.current = null;
                  touchRef.current = null;
                  const activeGrant = grantRef.current;
                  grantRef.current = null;
                  setGrant(null);
                  setRenewalPending(false);
                  setExitOpen(false);
                  setFullScreen(false);
                  // Leaving the UI must work offline. Revoke this tab's input
                  // when reachable; lease expiry covers a failed release.
                  // Only Send and continue may resume the Agent.
                  if (activeGrant)
                    void post(
                      { action: "release", grant: activeGrant },
                      true,
                    ).catch(() => undefined);
                  onReturnToChat?.();
                }}
                className="rounded-xl border border-border px-5 py-3 font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              >
                Return to chat
              </button>
            )}
            <button
              type="button"
              disabled={!canResume || busy}
              onClick={() => void resumeAgent()}
              className="justify-self-end rounded-xl bg-foreground px-5 py-3 font-medium text-background hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? "Continuing…" : "Send and continue"}
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function areAgentBrowserPreviewPropsEqual(
  prev: AgentBrowserPreviewInnerProps,
  next: AgentBrowserPreviewInnerProps,
): boolean {
  return (
    prev.session === next.session &&
    prev.chatId === next.chatId &&
    prev.agentId === next.agentId &&
    prev.liveSelection === next.liveSelection &&
    prev.browserRequested === next.browserRequested &&
    prev.browserRequestSource === next.browserRequestSource &&
    prev.browserRequestIntent === next.browserRequestIntent &&
    prev.browserRequestPhase === next.browserRequestPhase &&
    prev.takeoverRequest?.requestId === next.takeoverRequest?.requestId &&
    prev.takeoverRequest?.sessionId === next.takeoverRequest?.sessionId &&
    prev.onTakeoverRequestConsumed === next.onTakeoverRequestConsumed &&
    prev.runActive === next.runActive &&
    prev.onJumpToLive === next.onJumpToLive &&
    prev.onContinue === next.onContinue &&
    prev.onVisibilityChange === next.onVisibilityChange &&
    prev.onReturnToChat === next.onReturnToChat
  );
}

const MemoizedAgentBrowserPreview = memo(
  AgentBrowserPreviewInner,
  areAgentBrowserPreviewPropsEqual,
);

export function AgentBrowserPreview(props: AgentBrowserPreviewProps) {
  const session = useQuery(api.browserHandoffs.getForUser, {
    chatId: props.chatId,
    agentId: props.agentId,
  });
  return <MemoizedAgentBrowserPreview {...props} session={session} />;
}

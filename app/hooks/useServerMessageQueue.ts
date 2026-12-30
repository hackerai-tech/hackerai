"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { v4 as uuidv4 } from "uuid";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { QueuedMessage } from "@/types/chat";
import type { FileMessagePart } from "@/types/file";
import { useMutationAuthDiagnostic } from "@/app/hooks/useMutationAuthDiagnostic";
import { QUEUED_MESSAGE_ENQUEUE_AUTH_DIAGNOSTIC } from "@/lib/analytics/agent-follow-up-auth-diagnostics";
import {
  captureQueuedAuthenticatedEvent,
  getPermittedAnalyticsScope,
  getPermittedAnalyticsUserId,
} from "@/lib/analytics/client";
import {
  QUEUED_MESSAGE_DISPATCH_CLAIM_TTL_MS,
  QUEUED_MESSAGE_MAX_COUNT,
  isUnavailableLocalAttachment,
  sanitizeQueuedFiles,
  type QueuedMessageSettings,
} from "@/lib/chat/queued-message";

// Messages this page session may send without the user's action: the ones it
// queued, and unread steers it sent during the current visit. Anything else on
// the server queue (another tab or device, or before a reload) waits for the
// user, so an old message is never sent behind their back.
const queuedHere = new Set<string>();
const queuedHereListeners = new Set<() => void>();
const STORE_RETRY_MS = 3_000;
const MAX_STORE_ATTEMPTS = 40;
export const markQueuedHere = (id: string) => {
  if (queuedHere.has(id)) return;
  queuedHere.add(id);
  // A row already on screen as held must be shown as sendable again.
  for (const listener of queuedHereListeners) listener();
};
export const isQueuedHere = (id: string) => queuedHere.has(id);

type LocalEntry = {
  /** Present while this tab's own message is not yet confirmed stored. */
  draft?: {
    text: string;
    files?: FileMessagePart[];
    timestamp: number;
  };
  /** Full parts, including local desktop paths that are never stored. */
  files?: FileMessagePart[];
  /** The latest edit awaiting a response from Convex. */
  pendingEdit?: { text: string };
  /** Seen in a server snapshot; a later absence means it was sent or removed. */
  persisted?: boolean;
  removed?: boolean;
  removalFailed?: boolean;
  storing?: boolean;
  /** The server accepted it; its snapshot may not list it yet. */
  stored?: boolean;
  storeFailed?: boolean;
  storeAttempts?: number;
  nextStoreAt?: number;
  /** The owner's analytics consent lifetime at the first store attempt. */
  storeScope?: symbol;
  deliveryStatus?: QueuedMessage["deliveryStatus"];
  firstAttemptAt?: number;
};

const CANONICAL_UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const readStoreScope = (ownerId: string): symbol | undefined => {
  try {
    return getPermittedAnalyticsUserId() === ownerId
      ? (getPermittedAnalyticsScope() ?? undefined)
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Counts drafts whose first store was refused with ACCESS_DENIED and how their
 * retries ended: at most two events per draft. A scope is never reused, so one
 * that still matches means consent and account held since the first attempt.
 * `retry_acknowledged` means the enqueue mutation resolved, not that the
 * message was sent.
 */
const captureStoreOutcome = (
  ownerId: string,
  scope: symbol | undefined,
  id: string,
  attempt: number,
  outcome:
    | "access_denied"
    | "retry_acknowledged"
    | "retry_exhausted"
    | "retry_rejected",
) => {
  try {
    if (
      !scope ||
      readStoreScope(ownerId) !== scope ||
      typeof id !== "string" ||
      !CANONICAL_UUID_V4.test(id)
    )
      return;
    captureQueuedAuthenticatedEvent({
      event: "queued_follow_up_store_diagnostic",
      properties: {
        queued_follow_up_store_diagnostic_version: 1,
        outcome,
        attempt,
        follow_up_id: id,
      },
      dedupeKey: `${outcome}:${id}`,
      userId: ownerId,
    });
  } catch {
    // Diagnostics must not change how a draft is stored or retried.
  }
};

const errorMessage = (error: unknown) =>
  error instanceof ConvexError &&
  typeof (error.data as { message?: unknown })?.message === "string"
    ? (error.data as { message: string }).message
    : undefined;

/**
 * The follow-up queue for accounts with mid-run steering, stored in Convex so
 * it survives reloads and appears on every device. This tab still delivers
 * the messages it queued; the user sends anything else explicitly.
 */
const SETTINGS_RETRY_BASE_MS = 1_000;
const SETTINGS_RETRY_MAX_MS = 30_000;

const isUnauthorized = (error: unknown) =>
  error instanceof ConvexError &&
  (error.data as { code?: unknown })?.code === "UNAUTHORIZED";

export function useServerMessageQueue({
  userId,
  chatId,
  enabled,
  settings,
}: {
  userId: string | undefined;
  chatId: string | null;
  enabled: boolean;
  /** The user's current Agent settings; see QueuedMessageSettings. */
  settings?: QueuedMessageSettings;
}) {
  const active = enabled && !!userId && !!chatId;
  const rows = useQuery(
    api.queuedMessages.list,
    active ? { chatId: chatId! } : "skip",
  );
  const enqueue = useMutationAuthDiagnostic(
    useMutation(api.queuedMessages.enqueue),
    QUEUED_MESSAGE_ENQUEUE_AUTH_DIAGNOSTIC,
  );
  const update = useMutation(api.queuedMessages.update);
  const remove = useMutation(api.queuedMessages.remove);
  const applySettings = useMutation(api.queuedMessages.applySettings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // Messages already waiting follow a settings change, so a server send never
  // uses a permission mode or sandbox the user has since switched away from.
  // Mounting sends nothing: another device's choice stays until this one
  // queues, steers or changes a setting. Writes wait for Convex to confirm the
  // session. A retry or a full-access write delayed by auth recovery could
  // replace a stricter choice saved on another device since. It holds sends
  // instead, so queued messages wait for the browser, which sends them with
  // its current settings.
  const convexAuth = useConvexAuth();
  const authReady =
    convexAuth.isAuthenticated &&
    !convexAuth.isLoading &&
    !convexAuth.isRefreshing;
  const settingsKey = settings ? JSON.stringify(settings) : "";
  const requestedSettingsKey = useRef<string | null>(settingsKey);
  const heldSettingsKey = useRef<string | null>(null);
  const deferredFullAccessKey = useRef<string | null>(null);
  const settingsRequest = useRef(0);
  const settingsFailures = useRef(0);
  const settingsRetryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [settingsRetry, setSettingsRetry] = useState(0);
  // Counts the times Convex settled authentication for this account. A write
  // the server refused as unauthenticated waits for the next one (Convex
  // re-fetches a rejected token) or a new choice, instead of retrying.
  const authSettlements = useRef(0);
  const unauthorizedAt = useRef<{ key: string; settlement: number } | null>(
    null,
  );
  const settingsOwner = useRef(userId);
  useEffect(() => {
    if (!userId || userId === settingsOwner.current) return;
    const previous = settingsOwner.current;
    settingsOwner.current = userId;
    if (previous === undefined) return;
    // Another account: its settings are a mount, and nothing pending for the
    // previous account is written or retried.
    requestedSettingsKey.current = settingsKey;
    heldSettingsKey.current = null;
    deferredFullAccessKey.current = null;
    unauthorizedAt.current = null;
    settingsFailures.current = 0;
    settingsRequest.current++;
    clearTimeout(settingsRetryTimer.current);
    // Only an account change resets; settingsKey is read as of that change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);
  useEffect(() => {
    if (authReady) authSettlements.current++;
  }, [authReady]);
  useEffect(
    () => () => {
      settingsRequest.current++;
      clearTimeout(settingsRetryTimer.current);
    },
    [],
  );
  useEffect(() => {
    if (!enabled || !userId || !settings) return;
    if (requestedSettingsKey.current === settingsKey) {
      deferredFullAccessKey.current = null;
      return;
    }
    if (!authReady) {
      deferredFullAccessKey.current =
        settings.agentPermissionMode === "full_access" ? settingsKey : null;
      return;
    }
    const refused = unauthorizedAt.current;
    if (
      refused?.key === settingsKey &&
      refused.settlement === authSettlements.current
    )
      return;
    unauthorizedAt.current = null;
    clearTimeout(settingsRetryTimer.current);
    requestedSettingsKey.current = settingsKey;
    // A hold covers only retries of the choice that failed; choosing these
    // settings again later is a new choice.
    const held =
      heldSettingsKey.current === settingsKey ||
      deferredFullAccessKey.current === settingsKey;
    heldSettingsKey.current = null;
    deferredFullAccessKey.current = null;
    const sent = held
      ? { ...settings, agentPermissionMode: "ask_approval" as const }
      : settings;
    // Only the latest request's outcome counts: an older one may share these
    // settings yet fail after a newer request for them was sent.
    const request = ++settingsRequest.current;
    const settlement = authSettlements.current;
    applySettings({ settings: sent }).then(
      () => {
        if (settingsRequest.current === request) settingsFailures.current = 0;
      },
      (error: unknown) => {
        if (settingsRequest.current !== request) return;
        console.warn("Could not update queued message settings", error);
        if (held || sent.agentPermissionMode === "full_access")
          heldSettingsKey.current = settingsKey;
        requestedSettingsKey.current = null;
        if (isUnauthorized(error)) {
          unauthorizedAt.current = { key: settingsKey, settlement };
          // Auth may have settled again while this request was in flight.
          if (authSettlements.current !== settlement)
            setSettingsRetry((count) => count + 1);
          return;
        }
        const delay = Math.min(
          SETTINGS_RETRY_MAX_MS,
          SETTINGS_RETRY_BASE_MS * 2 ** settingsFailures.current++,
        );
        settingsRetryTimer.current = setTimeout(
          () => setSettingsRetry((count) => count + 1),
          delay,
        );
      },
    );
    // settingsKey captures every field of settings.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applySettings, authReady, enabled, settingsKey, settingsRetry, userId]);

  // Local state per account and chat, so async work keeps its original key.
  const key = JSON.stringify([userId ?? null, chatId]);
  const entriesRef = useRef(new Map<string, Map<string, LocalEntry>>());
  const [version, refresh] = useState(0);
  const hasPendingDrafts = useCallback(() => {
    if (!userId) return false;
    // Read the latest entries from every chat before allowing a reload. A
    // failed enqueue can leave the draft entirely in this tab.
    for (const [queueKey, queueEntries] of entriesRef.current) {
      const [ownerId] = JSON.parse(queueKey) as [string | null, string | null];
      if (ownerId !== userId) continue;
      for (const entry of queueEntries.values()) {
        if (entry.pendingEdit) return true;
        // Convex omits local paths even when the queued message is saved.
        if (
          entry.files?.some(
            (file) =>
              file.storage === "local-desktop" &&
              !isUnavailableLocalAttachment(file),
          )
        )
          return true;
        // Removing a draft during enqueue still needs the completion handler
        // to remove the server copy if the write succeeds.
        if (
          entry.draft &&
          (entry.removed || (!entry.stored && !entry.persisted))
        )
          return true;
      }
    }
    return false;
  }, [userId]);
  const entriesFor = useCallback((queueKey: string) => {
    let entries = entriesRef.current.get(queueKey);
    if (!entries) {
      entries = new Map();
      entriesRef.current.set(queueKey, entries);
    }
    return entries;
  }, []);
  const patchEntry = useCallback(
    (queueKey: string, id: string, patch: Partial<LocalEntry> | null) => {
      const entries = entriesFor(queueKey);
      if (patch === null) entries.delete(id);
      else entries.set(id, { ...entries.get(id), ...patch });
      refresh((current) => current + 1);
    },
    [entriesFor],
  );

  const removeStoredMessage = useCallback(
    (queueKey: string, chatId: string, id: string) => {
      void remove({ chatId, id })
        .then(() => patchEntry(queueKey, id, null))
        .catch((error: unknown) => {
          // Make a failed removal visible and let the user retry it. This
          // tab only sends the held message after an explicit user action.
          patchEntry(queueKey, id, { removed: false, removalFailed: true });
          toast.error(errorMessage(error) ?? "Could not remove the message.");
        });
    },
    [patchEntry, remove],
  );

  useEffect(() => {
    const listener = () => refresh((current) => current + 1);
    queuedHereListeners.add(listener);
    return () => {
      queuedHereListeners.delete(listener);
    };
  }, []);

  // When each server send's claim ends on this device's clock. The server
  // lists only live claims, so one that looks over or not yet started here
  // means this clock is wrong. It then gets a full lease from its first sight.
  // A deadline further away than one lease means the clock was set back since.
  const claimsRef = useRef(
    new Map<string, { claimedAt: number; endsAt: number }>(),
  );
  const claimEndsAt = useCallback(
    (row: { id: string; dispatchClaimedAt?: number }, now: number) => {
      const claimedAt = row.dispatchClaimedAt;
      if (claimedAt === undefined) return 0;
      let claim = claimsRef.current.get(row.id);
      if (
        claim?.claimedAt !== claimedAt ||
        claim.endsAt - now > QUEUED_MESSAGE_DISPATCH_CLAIM_TTL_MS
      ) {
        const age = now - claimedAt;
        const clockAgrees =
          age >= 0 && age < QUEUED_MESSAGE_DISPATCH_CLAIM_TTL_MS;
        const startedAt = clockAgrees ? claimedAt : now;
        claim = {
          claimedAt,
          endsAt: startedAt + QUEUED_MESSAGE_DISPATCH_CLAIM_TTL_MS,
        };
        claimsRef.current.set(row.id, claim);
      }
      return claim.endsAt;
    },
    [],
  );

  const entries = entriesFor(key);
  const messageQueue = useMemo<QueuedMessage[]>(() => {
    if (!active) return [];
    const now = Date.now();
    const queue: QueuedMessage[] = [];
    const stored = new Set<string>();
    for (const row of rows ?? []) {
      stored.add(row.id);
      const local = entries.get(row.id);
      if (local?.removed) continue;
      queue.push({
        id: row.id,
        text: local?.pendingEdit?.text ?? row.text,
        files: local?.files ?? (row.files as FileMessagePart[] | undefined),
        timestamp: row.sentAt,
        ...(local?.deliveryStatus
          ? {
              deliveryStatus: local.deliveryStatus,
              firstAttemptAt: local.firstAttemptAt,
            }
          : {}),
        ...(row.fromSteer ? { fromSteer: true } : {}),
        // A timer below re-renders when the claim ends.
        ...(now < claimEndsAt(row, now) ? { dispatching: true } : {}),
        onServer: true,
        ...(row.editId ? { editId: row.editId } : {}),
        ...(!row.editId &&
        authReady &&
        queuedHere.has(row.id) &&
        !local?.removalFailed
          ? {}
          : { held: true }),
      });
    }
    for (const [id, local] of entries) {
      if (stored.has(id) || !local.draft || local.removed) continue;
      // Only an authenticated snapshot can tell whether a saved draft left
      // the queue. Keep its local copy visible without auto-sending it while
      // the server may already have claimed or consumed it.
      const hasAuthenticatedSnapshot = authReady && rows !== undefined;
      if (local.persisted && hasAuthenticatedSnapshot) continue;
      const awaitingSnapshot =
        !hasAuthenticatedSnapshot && (local.persisted || local.stored);
      queue.push({
        id,
        text: local.pendingEdit?.text ?? local.draft.text,
        files: local.files ?? local.draft.files,
        timestamp: local.draft.timestamp,
        ...(local.removalFailed || awaitingSnapshot ? { held: true } : {}),
        ...(local.deliveryStatus
          ? {
              deliveryStatus: local.deliveryStatus,
              firstAttemptAt: local.firstAttemptAt,
            }
          : {}),
      });
    }
    return queue.sort((a, b) => a.timestamp - b.timestamp);
    // `entries` mutates in place; `version` changes with each update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, authReady, claimEndsAt, rows, entries, version]);

  // A send that died never writes its row again, so end "Sending…" when its
  // lease expires instead of waiting for another queue change. Deadlines come
  // from rows this render shows as sending: one that expired since the render
  // still gets a refresh, and the refreshed render shows none, so no loop.
  useEffect(() => {
    const shownSending = new Set(
      messageQueue
        .filter((message) => message.dispatching)
        .map((message) => message.id),
    );
    const now = Date.now();
    const leaseEnds = (rows ?? []).flatMap((row) =>
      shownSending.has(row.id) ? [claimEndsAt(row, now)] : [],
    );
    if (!leaseEnds.length) return;
    const timer = setTimeout(
      () => refresh((current) => current + 1),
      Math.max(0, Math.min(...leaseEnds) - now) + 50,
    );
    return () => clearTimeout(timer);
  }, [claimEndsAt, messageQueue, rows]);

  // Track which of this tab's drafts the server has stored, and drop local
  // state for rows that left the queue.
  useEffect(() => {
    // An unauthenticated queue query can look empty while token recovery
    // still owns the tab's drafts and their local file paths.
    if (!rows || !authReady) return;
    const stored = new Set(rows.map((row) => row.id));
    let changed = false;
    for (const [id, local] of entries) {
      if (stored.has(id)) {
        if (!local.persisted) {
          entries.set(id, { ...local, persisted: true });
          changed = true;
        }
      } else if (local.persisted || (local.removed && !local.draft)) {
        entries.delete(id);
        changed = true;
      }
    }
    if (changed) refresh((current) => current + 1);
  }, [authReady, rows, entries]);

  // Store drafts for every chat of this account, not only the open one, so a
  // reload cannot lose one adopted for another chat. The server refuses a
  // draft until it has created the chat, so one queued during a new chat's
  // first response retries shortly.
  useEffect(() => {
    if (!enabled || !userId) return;
    const now = Date.now();
    let nextRetryAt = Infinity;
    for (const [queueKey, queueEntries] of entriesRef.current) {
      const [ownerId, draftChatId] = JSON.parse(queueKey) as [
        string | null,
        string | null,
      ];
      if (ownerId !== userId || !draftChatId) continue;
      const isOpenChat = queueKey === key;
      // The open chat's snapshot shows which drafts are already stored.
      if (isOpenChat && rows === undefined) continue;
      const storedIds = new Set(isOpenChat ? rows!.map((row) => row.id) : []);
      for (const [id, local] of queueEntries) {
        if (
          !local.draft ||
          local.removed ||
          local.storing ||
          local.stored ||
          local.storeFailed ||
          local.persisted ||
          storedIds.has(id)
        )
          continue;
        if (local.nextStoreAt !== undefined && local.nextStoreAt > now) {
          nextRetryAt = Math.min(nextRetryAt, local.nextStoreAt);
          continue;
        }
        const attempts = (local.storeAttempts ?? 0) + 1;
        const storeScope =
          attempts === 1 ? readStoreScope(userId) : local.storeScope;
        patchEntry(queueKey, id, {
          storing: true,
          storeAttempts: attempts,
          storeScope,
        });
        void enqueue({
          chatId: draftChatId,
          id,
          text: local.draft.text,
          ...(local.draft.files?.length
            ? { files: sanitizeQueuedFiles(local.draft.files) }
            : {}),
          sentAt: local.draft.timestamp,
          // Queuing sets the user's current settings for every waiting message.
          ...(settingsRef.current ? { settings: settingsRef.current } : {}),
        })
          .then(() => {
            patchEntry(queueKey, id, { storing: false, stored: true });
            const current = entriesFor(queueKey).get(id);
            // Removed while it was being stored: remove the stored copy too.
            if (current?.removed)
              removeStoredMessage(queueKey, draftChatId, id);
            else if (current && attempts > 1)
              captureStoreOutcome(
                userId,
                storeScope,
                id,
                attempts,
                "retry_acknowledged",
              );
          })
          .catch((error: unknown) => {
            const current = entriesFor(queueKey).get(id);
            if (current?.removed) {
              if (error instanceof ConvexError && !current.persisted) {
                patchEntry(queueKey, id, null);
              } else {
                // The write may have committed before the response was lost.
                // Remove is idempotent even if the row was never created.
                patchEntry(queueKey, id, { storing: false, storeFailed: true });
                removeStoredMessage(queueKey, draftChatId, id);
              }
              return;
            }
            const code =
              error instanceof ConvexError
                ? (error.data as { code?: unknown })?.code
                : undefined;
            // The draft still sends from this tab; storing only adds recovery.
            const denied = code === "ACCESS_DENIED";
            const giveUp = !denied || attempts >= MAX_STORE_ATTEMPTS;
            patchEntry(queueKey, id, {
              storing: false,
              ...(giveUp
                ? { storeFailed: true }
                : { nextStoreAt: Date.now() + STORE_RETRY_MS }),
            });
            // Only a denial is retried, so any retry follows a first denial.
            if (current && (attempts === 1 ? denied : giveUp))
              captureStoreOutcome(
                userId,
                storeScope,
                id,
                attempts,
                attempts === 1
                  ? "access_denied"
                  : denied
                    ? "retry_exhausted"
                    : "retry_rejected",
              );
          });
      }
    }
    if (nextRetryAt === Infinity) return;
    const timer = setTimeout(
      () => refresh((current) => current + 1),
      Math.max(0, nextRetryAt - now),
    );
    return () => clearTimeout(timer);
  }, [
    enabled,
    userId,
    rows,
    version,
    key,
    enqueue,
    removeStoredMessage,
    entriesFor,
    patchEntry,
  ]);

  const queueMessage = useCallback(
    (text: string, files?: FileMessagePart[]) => {
      if (!active) return undefined;
      if (messageQueue.length >= QUEUED_MESSAGE_MAX_COUNT) {
        toast.error("Queue is full", {
          description:
            "Please wait for queued messages to send before adding more.",
        });
        return undefined;
      }
      const id = uuidv4();
      markQueuedHere(id);
      patchEntry(key, id, {
        draft: { text, files, timestamp: Date.now() },
        ...(files?.length ? { files } : {}),
      });
      return id;
    },
    [active, key, messageQueue.length, patchEntry],
  );

  const updateQueuedMessage = useCallback(
    (id: string, text: string) => {
      const local = entries.get(id);
      if (!chatId || local?.deliveryStatus) return;
      if (local?.draft && !local.persisted && !local.stored) {
        patchEntry(key, id, { draft: { ...local.draft, text } });
        // Not stored yet: the pending store sends the edited text.
        if (!local.storing) return;
      }
      const pendingEdit = { text };
      patchEntry(key, id, { pendingEdit });
      void update({ chatId, id, text }).then(
        () => {
          const current = entries.get(id);
          if (current?.pendingEdit !== pendingEdit) return;
          // Convex resolves after applying the mutation's transition. The
          // server row may already include another edit. Only update the
          // draft used when that row is temporarily unavailable.
          patchEntry(key, id, {
            pendingEdit: undefined,
            draft: current.draft && { ...current.draft, text },
          });
        },
        (error: unknown) => {
          if (entries.get(id)?.pendingEdit !== pendingEdit) return;
          patchEntry(key, id, { pendingEdit: undefined });
          toast.error(errorMessage(error) ?? "Could not edit the message.");
        },
      );
    },
    [chatId, entries, key, patchEntry, update],
  );

  const removeQueuedMessage = useCallback(
    (id: string) => {
      const local = entries.get(id);
      if (local?.removed) return;
      const unstored =
        !!local?.draft &&
        !local.persisted &&
        !local.stored &&
        !local.removalFailed;
      // Never stored and not being stored: nothing to remove on the server.
      if (unstored && !local?.storing) {
        patchEntry(key, id, null);
        return;
      }
      patchEntry(key, id, { removed: true });
      // Still being stored: the store's completion removes the stored copy.
      if (!chatId || unstored) return;
      removeStoredMessage(key, chatId, id);
    },
    [chatId, entries, key, patchEntry, removeStoredMessage],
  );

  const setQueuedMessageDelivery = useCallback(
    (
      id: string,
      deliveryStatus: NonNullable<QueuedMessage["deliveryStatus"]>,
      firstAttemptAt: number,
    ) => patchEntry(key, id, { deliveryStatus, firstAttemptAt }),
    [key, patchEntry],
  );

  const clearQueue = useCallback(() => {
    for (const message of messageQueue) removeQueuedMessage(message.id);
  }, [messageQueue, removeQueuedMessage]);

  /**
   * Takes over messages this tab queued in its session-only queue before the
   * steering rollout resolved, keeping their IDs and delivery state.
   */
  const adoptLocalMessages = useCallback(
    (adoptChatId: string, messages: QueuedMessage[]) => {
      if (!userId) return;
      const queueKey = JSON.stringify([userId, adoptChatId]);
      const adopted = entriesFor(queueKey);
      for (const message of messages) {
        if (adopted.has(message.id)) continue;
        markQueuedHere(message.id);
        adopted.set(message.id, {
          draft: {
            text: message.text,
            files: message.files,
            timestamp: message.timestamp,
          },
          ...(message.files?.length ? { files: message.files } : {}),
          ...(message.deliveryStatus
            ? {
                deliveryStatus: message.deliveryStatus,
                firstAttemptAt: message.firstAttemptAt,
              }
            : {}),
        });
      }
      refresh((current) => current + 1);
    },
    [entriesFor, userId],
  );

  return {
    adoptLocalMessages,
    hasPendingDrafts,
    messageQueue,
    queueMessage,
    updateQueuedMessage,
    removeQueuedMessage,
    setQueuedMessageDelivery,
    clearQueue,
  };
}

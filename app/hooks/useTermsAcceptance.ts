"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { isTauriEnvironment } from "@/app/hooks/useTauri";
import {
  CURRENT_TERMS_VERSION,
  TERMS_ACCEPTANCE_REQUIRED_EVENT,
  accountMayRequireTerms,
  type TermsAcceptanceKind,
} from "@/lib/legal/terms-acceptance";

export type TermsAcceptanceState =
  | { status: "clear" }
  | { status: "checking" }
  | { status: "required"; kind: TermsAcceptanceKind };

export type TermsAcceptanceOutcome = "accepted" | "reloading";

const isAcceptanceKind = (value: unknown): value is TermsAcceptanceKind =>
  value === "new_account" || value === "updated_terms";

// Remembers a cleared check so returning accounts open without waiting.
const clearedStorageKey = (userId: string) =>
  `hackerai:terms-cleared:${userId}:${CURRENT_TERMS_VERSION}`;

const readCleared = (userId: string) => {
  try {
    return window.localStorage.getItem(clearedStorageKey(userId)) === "1";
  } catch {
    return false;
  }
};

// Storage is read once per render; this hook writes it only alongside state.
const subscribeToNothing = () => () => {};

const writeCleared = (userId: string) => {
  try {
    window.localStorage.setItem(clearedStorageKey(userId), "1");
  } catch {
    // Without storage the next load checks again.
  }
};

/**
 * Whether the signed-in account must accept the Terms before using the app.
 * Accounts that cannot owe acceptance never call the API. An unavailable status
 * leaves the app open; the server still refuses Ask and Agent requests, and
 * that refusal triggers a fresh check.
 */
export function useTermsAcceptance() {
  const { user } = useAuth();
  const userId = user?.id;
  const mayRequire = accountMayRequireTerms(user?.createdAt);
  const [refusedByServer, setRefusedByServer] = useState(false);
  const [checkCount, setCheckCount] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    state: TermsAcceptanceState;
  }>();
  const [clearedUserId, setClearedUserId] = useState<string>();

  useEffect(() => {
    const onRequired = () => {
      setRefusedByServer(true);
      setCheckCount((count) => count + 1);
    };
    window.addEventListener(TERMS_ACCEPTANCE_REQUIRED_EVENT, onRequired);
    return () =>
      window.removeEventListener(TERMS_ACCEPTANCE_REQUIRED_EVENT, onRequired);
  }, []);

  // The server render has no storage, so it starts unchecked and hydrates.
  const storedCleared = useSyncExternalStore(
    subscribeToNothing,
    () => !!userId && readCleared(userId),
    () => false,
  );
  const cleared = !!userId && (storedCleared || clearedUserId === userId);
  const shouldCheck = !!userId && (refusedByServer || (mayRequire && !cleared));
  const checkKey = `${userId}:${checkCount}`;

  useEffect(() => {
    if (!shouldCheck || !userId) return;
    const controller = new AbortController();
    void fetch("/api/terms-acceptance", {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        const body = response.ok ? await response.json() : undefined;
        if (body?.requirement === "none") writeCleared(userId);
        setResult({
          key: checkKey,
          state: isAcceptanceKind(body?.requirement)
            ? { status: "required", kind: body.requirement }
            : { status: "clear" },
        });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setResult({ key: checkKey, state: { status: "clear" } });
      });
    return () => controller.abort();
  }, [shouldCheck, checkKey, userId]);

  const accept = useCallback(
    async (
      authorizedTestingConfirmed: boolean,
    ): Promise<TermsAcceptanceOutcome> => {
      const response = await fetch("/api/terms-acceptance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          termsVersion: CURRENT_TERMS_VERSION,
          authorizedTestingConfirmed,
          surface: isTauriEnvironment() ? "desktop" : "web",
        }),
      });
      if (response.status === 409) {
        // This page predates the current Terms; reload to show them.
        window.location.reload();
        return "reloading";
      }
      if (!response.ok) throw new Error("Terms acceptance was not saved");
      if (userId) {
        writeCleared(userId);
        setClearedUserId(userId);
      }
      setRefusedByServer(false);
      setResult({ key: checkKey, state: { status: "clear" } });
      return "accepted";
    },
    [checkKey, userId],
  );

  const state: TermsAcceptanceState = !shouldCheck
    ? { status: "clear" }
    : result?.key === checkKey
      ? result.state
      : { status: "checking" };

  return { state, accept };
}

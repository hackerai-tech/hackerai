"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { isTauriEnvironment } from "@/app/hooks/useTauri";
import {
  TERMS_ACCEPTANCE_REQUIRED_EVENT,
  TERMS_RELEASE,
  accountMayRequireTerms,
  termsReleaseRequiresEveryAccount,
  type TermsAcceptanceKind,
} from "@/lib/legal/terms-acceptance";

export type TermsAcceptanceState =
  | { status: "clear" }
  | { status: "checking" }
  | { status: "required"; kind: TermsAcceptanceKind };

export type TermsAcceptanceOutcome = "accepted" | "reloading";

const isAcceptanceKind = (value: unknown): value is TermsAcceptanceKind =>
  value === "new_account" || value === "updated_terms";

// Remembers a server-verified receipt so returning accounts open without waiting.
const clearedStorageKey = (userId: string, version: string) =>
  `hackerai:terms-accepted:${userId}:${version}`;

const readCleared = (userId: string, version: string) => {
  try {
    return (
      window.localStorage.getItem(clearedStorageKey(userId, version)) === "1"
    );
  } catch {
    return false;
  }
};

// Storage is read once per render; this hook writes it only alongside state.
const subscribeToNothing = () => () => {};

const writeCleared = (userId: string, version: string) => {
  try {
    window.localStorage.setItem(clearedStorageKey(userId, version), "1");
  } catch {
    // Without storage the next load checks again.
  }
};

/**
 * Reloads once to load the Terms the server now enforces. False when this tab
 * already reloaded for that version, so a lasting mismatch cannot loop.
 */
const reloadForServerTerms = (version: string, serverVersion: string) => {
  const key = `hackerai:terms-reloaded:${version}:${serverVersion}`;
  try {
    if (window.sessionStorage.getItem(key) === "1") return false;
    window.sessionStorage.setItem(key, "1");
  } catch {
    return false;
  }
  window.location.reload();
  return true;
};

/**
 * Whether the signed-in account must accept the Terms before using the app.
 * Accounts that cannot owe acceptance never call the API. Once a release
 * requires every account, an unavailable or stale status keeps the loading
 * shell. The introductory version leaves the app open in that case, and the
 * server refusal of an Ask or Agent request triggers a fresh check.
 */
export function useTermsAcceptance() {
  const { user } = useAuth();
  const userId = user?.id;
  const release = TERMS_RELEASE;
  const version = release.version;
  const mayRequire = accountMayRequireTerms(user?.createdAt, release);
  const failClosed = termsReleaseRequiresEveryAccount(release);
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
    () => !!userId && readCleared(userId, version),
    () => false,
  );
  const cleared = !!userId && (storedCleared || clearedUserId === userId);
  const shouldCheck = !!userId && (refusedByServer || (mayRequire && !cleared));
  const checkKey = `${userId}:${checkCount}`;

  useEffect(() => {
    if (!shouldCheck || !userId) return;
    const controller = new AbortController();
    const settle = (state: TermsAcceptanceState) => {
      if (!controller.signal.aborted) setResult({ key: checkKey, state });
    };
    const unavailable = () =>
      settle(failClosed ? { status: "checking" } : { status: "clear" });
    void fetch("/api/terms-acceptance", {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        const body = response.ok ? await response.json() : undefined;
        // A response for an earlier user or check is not this account's status.
        if (controller.signal.aborted) return;
        if (body?.termsVersion !== version) {
          if (
            typeof body?.termsVersion === "string" &&
            reloadForServerTerms(version, body.termsVersion)
          )
            return;
          return unavailable();
        }
        if (isAcceptanceKind(body.requirement)) {
          return settle({ status: "required", kind: body.requirement });
        }
        if (
          body.requirement !== "none" ||
          (failClosed && body.accepted !== true)
        )
          return unavailable();
        if (body.accepted === true) writeCleared(userId, version);
        settle({ status: "clear" });
      })
      .catch(() => unavailable());
    return () => controller.abort();
  }, [shouldCheck, checkKey, userId, version, failClosed]);

  const accept = useCallback(
    async (
      authorizedTestingConfirmed: boolean,
    ): Promise<TermsAcceptanceOutcome> => {
      const response = await fetch("/api/terms-acceptance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          termsVersion: version,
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
      const body = await response.json().catch(() => undefined);
      if (body?.accepted !== true)
        throw new Error("Terms acceptance was not saved");
      if (userId) {
        writeCleared(userId, version);
        setClearedUserId(userId);
      }
      setRefusedByServer(false);
      setResult({ key: checkKey, state: { status: "clear" } });
      return "accepted";
    },
    [checkKey, userId, version],
  );

  const state: TermsAcceptanceState = !shouldCheck
    ? { status: "clear" }
    : result?.key === checkKey
      ? result.state
      : { status: "checking" };

  return { state, accept };
}

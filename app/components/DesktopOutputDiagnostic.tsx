"use client";

import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { isTauriEnvironment } from "@/app/hooks/useTauri";
import { useGlobalState } from "@/app/contexts/GlobalState";
import { OutputDiagnosticRow } from "./OutputDiagnosticRow";

const id = z.string().regex(/^[a-f0-9]{24}$/);
const status = z.object({ previous: id.nullable() });
const proof = z.object({
  id,
  lines: z.literal(3000),
  bytes: z.literal(132000),
  notice: z.string().min(1).max(256),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type OutputProof = z.infer<typeof proof>;
type Action = "run" | "verify";

function request(
  connectionId: string,
  action: Action | "status",
  previous?: string | null,
) {
  return fetch("/api/desktop/output-diagnostic", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action,
      connectionId,
      id: action === "verify" ? previous : undefined,
    }),
    signal: AbortSignal.timeout(action === "run" ? 120_000 : 25_000),
  });
}

function ConnectedDiagnostic({ connectionId }: { connectionId: string }) {
  const [previous, setPrevious] = useState<string | null>();
  const [result, setResult] = useState<OutputProof | null>(null);
  const [verified, setVerified] = useState(false);
  const [pending, setPending] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    let current = true;
    // Opening settings only checks eligibility. Verification always reads the
    // actual file and requires an explicit action, including after reload.
    request(connectionId, "status")
      .then(async (response) => {
        if (!response.ok || response.status === 204) return;
        const value = status.safeParse(await response.json());
        if (current && value.success) setPrevious(value.data.previous);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [connectionId]);

  if (previous === undefined) return null;
  const check = async (action: Action) => {
    if (busy.current || (action === "verify" && !previous)) return;
    busy.current = true;
    setPending(action);
    setResult(null);
    setVerified(false);
    setError(null);
    try {
      const response = await request(connectionId, action, previous);
      if (response.status === 429) {
        setError(
          action === "run"
            ? "Wait a few minutes before running another check."
            : "Wait a few seconds before verifying again.",
        );
        return;
      }
      if (!response.ok || response.status === 204) throw new Error();
      const value = proof.parse(await response.json());
      if (action === "verify" && value.id !== previous) throw new Error();
      if (action === "run" && value.id === previous) throw new Error();
      setVerified(action === "verify");
      setResult(value);
      setPrevious(value.id);
    } catch {
      if (action === "run") setPrevious(null);
      setError(
        action === "run"
          ? "Couldn’t confirm the save. Reopen settings to check before retrying."
          : "Couldn’t verify the saved file. Check the connection and try again.",
      );
    } finally {
      setPending(null);
      busy.current = false;
    }
  };
  return (
    <OutputDiagnosticRow
      verified={verified}
      previous={previous}
      result={result}
      pending={pending}
      error={error}
      onCheck={check}
    />
  );
}

export function DesktopOutputDiagnostic() {
  const { desktopBridgeStatus, desktopEnvironmentId, localConnections } =
    useGlobalState();
  if (
    desktopBridgeStatus !== "connected" ||
    !desktopEnvironmentId ||
    !isTauriEnvironment()
  )
    return null;
  const matching = localConnections?.filter(
    (c) => c.isDesktop && c.environmentId === desktopEnvironmentId,
  );
  if (
    matching?.length !== 1 ||
    matching[0].osInfo?.platform !== "win32" ||
    !matching[0].capabilities.files
  )
    return null;
  const { connectionId } = matching[0];
  return <ConnectedDiagnostic key={connectionId} connectionId={connectionId} />;
}

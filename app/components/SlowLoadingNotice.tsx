"use client";

import { useEffect, useState } from "react";

/** Keep brief loads and auth refreshes quiet, but never leave a failed load unexplained. */
export function SlowLoadingNotice({
  label = "Loading task…",
  delayMs = 0,
  showSkeleton = false,
}: {
  label?: string;
  delayMs?: number;
  showSkeleton?: boolean;
}) {
  const [elapsedDelayMs, setElapsedDelayMs] = useState<number | null>(null);
  const [isSlow, setIsSlow] = useState(false);

  useEffect(() => {
    if (delayMs <= 0) return;
    const delayTimer = setTimeout(() => setElapsedDelayMs(delayMs), delayMs);
    return () => clearTimeout(delayTimer);
  }, [delayMs]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setIsSlow(true);
    }, 15_000);
    return () => clearTimeout(timer);
  }, []);

  const isVisible = delayMs <= 0 || isSlow || elapsedDelayMs === delayMs;

  return (
    <div
      data-loading-visible={isVisible ? "true" : "false"}
      className={`w-full max-w-[768px] space-y-3 p-4 text-center text-sm text-muted-foreground transition-opacity duration-200 motion-reduce:transition-none ${
        isVisible ? "opacity-100" : "opacity-0 pointer-events-none"
      }`}
      role="status"
    >
      {showSkeleton && !isSlow && (
        <div
          aria-hidden="true"
          className="mx-auto flex w-full max-w-[640px] flex-col gap-5 pb-2 text-left"
        >
          <div className="flex justify-end">
            <div className="h-9 w-48 max-w-[65%] rounded-2xl bg-muted/60 animate-pulse motion-reduce:animate-none" />
          </div>
          <div className="space-y-2.5">
            <div className="h-4 w-3/4 rounded-md bg-muted/50 animate-pulse motion-reduce:animate-none" />
            <div className="h-4 w-11/12 rounded-md bg-muted/40 animate-pulse motion-reduce:animate-none" />
            <div className="h-4 w-2/3 rounded-md bg-muted/40 animate-pulse motion-reduce:animate-none" />
          </div>
        </div>
      )}
      <p>{isSlow ? "This is taking longer than expected." : label}</p>
      {isSlow && (
        <>
          <p>Check your connection, then reload to reconnect.</p>
          <button
            type="button"
            className="rounded-md border px-3 py-2 text-foreground hover:bg-accent"
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
        </>
      )}
    </div>
  );
}

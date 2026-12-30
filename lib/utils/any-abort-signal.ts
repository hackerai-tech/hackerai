/** AbortSignal.any for browser code, which Safari only has since version 17.4. */
export function anyAbortSignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const combined = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      combined.abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => combined.abort(signal.reason), {
      once: true,
      // Drop the listener from longer-lived signals once this one is done.
      signal: combined.signal,
    });
  }
  return combined.signal;
}

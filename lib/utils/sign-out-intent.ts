/**
 * Sign-out as page code sees it. Signing out navigates away, and work an
 * unloading page starts may never leave it (WebKit closes the page's sockets
 * first), so code that must announce a sign-out registers a handler here and
 * the sign-out waits for it, within a bound, before navigating.
 */
let signingOut = false;
const handlers = new Set<() => Promise<void>>();

/** How long a sign-out waits for its handlers before navigating anyway. */
export const SIGN_OUT_HANDLERS_TIMEOUT_MS = 1_500;

/** Never cleared: the page is leaving. */
export const markSigningOut = (): void => {
  signingOut = true;
};

/** Whether this page is navigating away to sign out. */
export const isSigningOut = (): boolean => signingOut;

/** Runs `handler` before a sign-out navigates. Returns its removal. */
export function onSignOut(handler: () => Promise<void>): () => void {
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
  };
}

/** Runs every handler, bounded by the timeout. Never rejects. */
export async function runSignOutHandlers(
  timeoutMs = SIGN_OUT_HANDLERS_TIMEOUT_MS,
): Promise<void> {
  if (!handlers.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...handlers].map((handler) => handler())),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}

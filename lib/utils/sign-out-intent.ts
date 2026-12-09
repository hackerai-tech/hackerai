/**
 * Whether this page is navigating away to sign out. Unload handlers read it
 * to tell a sign-out, which ends Desktop work on purpose, from a reload. It is
 * never cleared: the page is leaving.
 */
let signingOut = false;

export const markSigningOut = (): void => {
  signingOut = true;
};

export const isSigningOut = (): boolean => signingOut;

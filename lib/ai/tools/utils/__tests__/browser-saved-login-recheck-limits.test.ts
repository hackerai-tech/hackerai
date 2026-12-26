import { existsSync } from "node:fs";
import {
  browserSessionCommand,
  savedLoginCommand,
} from "../browser-session-program";
import type { ProtectedBrowserAction } from "../browser-sessions";
import {
  accountUrl,
  app,
  broker,
  dashboard,
  linux,
  login,
  saved,
  scenario,
} from "./support/browser-saved-login-harness";

describe("a saved login the site stops accepting during the run", () => {
  linux("returns a snapshot whose refs still work after the recheck", () =>
    scenario(({ h, site, act }) => {
      act({ action: "open", url: dashboard });
      site({ cookies: ["sid"], passwords: [dashboard] });
      const result = act({ action: "snapshot" });
      expect(result.ok).toBe(true);
      expect(Object.keys(result.signIn)).not.toContain("output");
      // The CLI forgets every ref when it opens or switches tabs.
      const ops = h.calls().map((c) => c.args[2]);
      expect(ops.lastIndexOf("snapshot")).toBeGreaterThan(
        ops.lastIndexOf("tab"),
      );
    }),
  );
  linux("ignores cookies the browser never listed, even after loading", () =>
    scenario(({ site, act, load, rechecks }) => {
      site({ cookies: ["theme"] });
      expect(load()).toEqual({ url: accountUrl, marker: null });
      for (const action of ["open", "get_text", "reload"])
        expect(act({ action, url: dashboard }).signIn).toBeUndefined();
      expect(rechecks()).toBe(0);
    }),
  );
  linux("answers once when the browser dies during an action", () =>
    scenario(({ h, act }) => {
      act({ action: "open", url: dashboard });
      h.resetCalls();
      const result = broker(
        h,
        {
          action: "hover",
          target: "@e1",
          login: saved,
        } as ProtectedBrowserAction,
        { FAKE_CRASH: "1" },
      );
      expect(result).toEqual({
        ok: false,
        error: "Browser command failed (exit 1).",
      });
      expect(h.calls().length).toBeLessThan(10);
    }),
  );
  linux("still warns about a sign-in page when it cannot be rechecked", () =>
    scenario(({ site, act, rechecks }) => {
      site({ redirects: { [dashboard]: login }, unreadable: true });
      const result = act({ action: "open", url: dashboard });
      expect(result.url).toBe(login);
      expect(result.signIn.check).toEqual({ url: null, marker: null });
      expect(rechecks()).toBe(0);
    }),
  );
  linux("does not take a refused page for a sign-out", () =>
    scenario(({ site, act, rechecks }) => {
      act({ action: "open", url: dashboard });
      site({
        cookies: ["sid"],
        redirects: { [app + "/users"]: app + "/unauthorized" },
        text: "403 Forbidden",
      });
      for (const path of ["/admin", "/users"]) {
        const result = act({ action: "open", url: app + path });
        expect(result.ok).toBe(true);
        expect(result.signIn).toBeUndefined();
        expect(act({ action: "get_text" }).output).toBe("403 Forbidden");
      }
      expect(rechecks()).toBe(0);
    }),
  );
  linux("reports a login that still works when one page asks to sign in", () =>
    scenario(({ site, act, rechecks }) => {
      act({ action: "open", url: dashboard });
      // Some apps send a user without permission to the sign-in page.
      site({ cookies: ["sid"], redirects: { [app + "/admin"]: login } });
      const { signIn } = act({ action: "open", url: app + "/admin" });
      expect(signIn).toEqual({
        check: { url: accountUrl, marker: null },
        previous: false,
        cookiesGone: false,
      });
      expect(act({ action: "snapshot" }).signIn).toBeUndefined();
      expect(rechecks()).toBe(1);
    }),
  );
  linux("leaves a sign-in session on its sign-in page alone", () =>
    scenario(({ h, site, act }) => {
      site({ passwords: [login] });
      for (const action of ["open", "snapshot", "get_text", "reload"]) {
        const result = act({ action, url: login }, null);
        expect(result.ok).toBe(true);
        expect(result.signIn).toBeUndefined();
      }
      const used = h.calls().map((c) => c.args[2]);
      expect(used).not.toContain("tab");
      expect(used).not.toContain("cookies");
    }),
  );
  linux("closing the login releases a takeover nobody can verify", () =>
    scenario(({ h, act }) => {
      act({ action: "open", url: dashboard });
      h.shell(browserSessionCommand("pause", h.root, 0));
      h.shell(browserSessionCommand("resume", h.root, 0));
      const close = (name: string) =>
        h.shell(savedLoginCommand("close-login", h.root, name)).status;
      expect(close("saved-other")).toBe(0);
      expect(existsSync(h.root + "/verify-required")).toBe(true);
      expect(close("saved-admin")).toBe(0);
      expect(existsSync(h.root + "/verify-required")).toBe(false);
    }),
  );
  linux(
    "reports check-page HTTP 429, 503 and 403 statuses without marking cookies gone or re-opening previous",
    () =>
      scenario(({ site, act, load }) => {
        const marked = { ...saved, marker: "Signed in as Alice" };
        for (const statusCode of [429, 503, 403]) {
          site({
            cookies: ["sid"],
            statuses: { [accountUrl]: statusCode },
            text: "Temporarily blocked",
          });
          expect(load()).toEqual({
            url: accountUrl,
            marker: null,
            status: statusCode,
          });
          site({
            cookies: [],
            passwords: [dashboard],
            statuses: { [accountUrl]: statusCode },
            text: "Temporarily blocked",
          });
          const { signIn } = act({ action: "open", url: dashboard }, marked);
          expect(signIn).toEqual({
            check: { url: accountUrl, marker: false, status: statusCode },
            previous: false,
            cookiesGone: false,
          });
        }
      }),
  );
});

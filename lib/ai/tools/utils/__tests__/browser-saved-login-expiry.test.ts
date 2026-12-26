import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  dashboard,
  login,
  saved,
  scenario,
  signedIn,
} from "./support/saved-login-expiry";
import { accountUrl, linux } from "./support/saved-login-harness";

describe("a saved login the site stops accepting during the run", () => {
  linux.each(["reload", "open", "snapshot"])(
    "asks the check page again when %s lands on the sign-in page",
    (action) =>
      scenario(({ h, site, act }) => {
        expect(act({ action: "open", url: dashboard }).signIn).toBeUndefined();
        site({ redirects: { [accountUrl]: login, [dashboard]: login } });
        // The page can also redirect by itself while the Agent is idle.
        if (action === "snapshot") writeFileSync(h.bin + "/current-url", login);
        const result = act({ action, url: dashboard });
        expect(result.signIn.check).toEqual({ url: login, marker: null });
        // The check ran elsewhere: the Agent's page is still in front.
        expect(readFileSync(h.bin + "/current-url", "utf8")).toBe(login);
        expect(existsSync(h.bin + "/other-tab-url")).toBe(false);
        expect(h.calls().every((c) => c.locked)).toBe(true);
      }),
  );
  linux("notices a sign-in form shown in place and a lost marker", () =>
    scenario(({ site, act }) => {
      const marked = { ...saved, marker: "Signed in" };
      expect(act({ action: "open", url: dashboard }, marked).ok).toBe(true);
      site({ cookies: ["sid"], passwords: [dashboard], text: "Welcome" });
      expect(act({ action: "reload" }, marked).signIn.check).toEqual({
        url: accountUrl,
        marker: false,
      });
    }),
  );
  linux("notices a redirect to a sign-in service outside the site", () =>
    scenario(({ site, act }) => {
      act({ action: "open", url: dashboard });
      const service = "https://id.example.net/authorize";
      site({ redirects: { [accountUrl]: service, [dashboard]: service } });
      const result = act({ action: "reload" });
      expect(result).toMatchObject({ ok: false, blocked: true });
      expect(result.signIn.check.blocked).toBe(true);
    }),
  );
  linux("opens the last good page again when the check page is public", () =>
    scenario(({ site, act }) => {
      act({ action: "open", url: dashboard + "?tab=1" });
      site({ redirects: { [dashboard + "?tab=1"]: login } });
      const { signIn } = act({ action: "reload" });
      expect(signIn.check).toEqual({ url: accountUrl, marker: null });
      expect(signIn.previous).toBe(true);
    }),
  );
  linux("notices that the site removed the sign-in cookies", () =>
    scenario(({ site, act, rechecks }) => {
      // Never seen in the browser: nothing was removed.
      site({ cookies: ["theme"] });
      expect(act({ action: "open", url: dashboard }).signIn).toBeUndefined();
      site(signedIn);
      expect(act({ action: "get_text" }).signIn).toBeUndefined();
      site({ cookies: ["theme"] });
      expect(act({ action: "get_text" }).signIn.cookiesGone).toBe(true);
      expect(rechecks()).toBe(1);
    }),
  );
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
  linux("notices cookies that are already gone at the first action", () =>
    scenario(({ site, act, load, rechecks }) => {
      expect(load()).toEqual({ url: accountUrl, marker: null });
      site({ cookies: ["theme"] });
      const { signIn } = act({ action: "open", url: dashboard });
      expect(signIn.check).toEqual({ url: accountUrl, marker: null });
      expect(signIn.cookiesGone).toBe(true);
      expect(rechecks()).toBe(1);
    }),
  );
});

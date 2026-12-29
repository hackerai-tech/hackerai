import { existsSync } from "node:fs";
import { browserSessionCommand } from "../browser-session-program";
import { browserStateValues } from "@/lib/saved-logins/browser-state";
import {
  SAVED_LOGIN_REDACTION,
  SavedLoginRedactor,
} from "@/lib/saved-logins/shared/redactor";
import {
  accountUrl,
  broker,
  linux,
  withHarness,
  type FakeSite,
} from "./support/browser-saved-login-harness";

describe("values a site changes during the run", () => {
  const COOKIE = "synthetic-rotated-cookie-4d7e";
  const NESTED = "synthetic-rotated-nested-83bc";
  const TAB = "synthetic-rotated-tab-19fa";
  const FRAME = "synthetic-rotated-frame-c05d";
  const site: FakeSite = {
    cookies: [{ name: "refresh", value: COOKIE, httpOnly: true }],
    frames: [
      {
        origin: "https://app.example.test",
        local: { auth: JSON.stringify({ user: { token: NESTED } }) },
        session: { tab_token: TAB },
      },
      { origin: "https://login.example.test", local: { idp_session: FRAME } },
      { origin: "https://ads.example.test", local: { ad: "third-party-ad" } },
    ],
  };
  const page = `cookie ${COOKIE} nested ${NESTED} tab ${TAB} frame ${FRAME}`;
  const masked = (result: { output: string; state: unknown }) => {
    const redactor = new SavedLoginRedactor();
    redactor.add(browserStateValues(result.state));
    return redactor.redact(result.output);
  };
  const hidden = page.replace(/synthetic-[\w-]+/g, () => SAVED_LOGIN_REDACTION);

  linux.each(["click", "snapshot", "get_text"])(
    "come back with the %s that made the site change them",
    (action) => {
      withHarness((h) => {
        expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(
          true,
        );
        const result = broker(h, action, {
          FAKE_ROTATE_ON: action === "get_text" ? "get" : action,
          FAKE_SITE: JSON.stringify(site),
          FAKE_PAGE: page,
        });
        expect(result.output).toBe(page);
        expect(masked(result)).toBe(hidden);
        // Another site's storage stays in the browser.
        expect(JSON.stringify(result)).not.toContain("third-party-ad");
      });
    },
  );
  linux.each(["open", "reload"])("come back with an %s", (action) => {
    withHarness((h) => {
      expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(true);
      const result = broker(h, action, {
        FAKE_NAVIGATION: accountUrl,
        FAKE_ROTATE_ON: action,
        FAKE_SITE: JSON.stringify(site),
        FAKE_PAGE: page,
      });
      expect(browserStateValues(result.state)).toEqual(
        expect.arrayContaining([COOKIE, NESTED, TAB, FRAME]),
      );
    });
  });
  linux("come back with the first snapshot after a takeover", () => {
    withHarness((h) => {
      expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(true);
      h.shell(browserSessionCommand("pause", h.root, 0));
      h.site(site, page);
      h.shell(browserSessionCommand("resume", h.root, 0));
      const snapshot = broker(h, "snapshot");
      expect(snapshot.output).toBe(page);
      expect(masked(snapshot)).toBe(hidden);
      expect(masked(broker(h, "get_text"))).toBe(hidden);
    });
  });
  linux("are hidden on a page that embeds a sandboxed frame", () => {
    withHarness((h) => {
      expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(true);
      const sandboxed = { origin: "https://login.example.test" };
      h.site(
        {
          ...site,
          frames: [site.frames![0], { ...sandboxed, sandboxed: true }],
        },
        COOKIE + " " + NESTED,
      );
      const read = broker(h, "get_text");
      expect(read.ok).toBe(true);
      expect(masked(read)).toBe(
        SAVED_LOGIN_REDACTION + " " + SAVED_LOGIN_REDACTION,
      );
    });
  });
  linux("survive an unreadable frame only when it is another site's", () => {
    withHarness((h) => {
      expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(true);
      h.site({ ...site, unreadable: "https://ads.example.test/ad" }, page);
      // Some browsers announce their endpoint by name.
      const read = broker(h, "get_text", { FAKE_DEVTOOLS_HOST: "localhost" });
      expect(masked(read)).toBe(hidden);
      h.site({ ...site, unreadable: "https://login.example.test/" }, page);
      expect(broker(h, "get_text")).toEqual({
        ok: false,
        error: expect.stringMatching(/could not be checked/),
      });
    });
  });
  linux("hide the page when the browser cannot be read", () => {
    withHarness((h) => {
      expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(true);
      h.site(site, page);
      h.shell(browserSessionCommand("pause", h.root, 0));
      h.shell(browserSessionCommand("resume", h.root, 0));
      const refused = {
        ok: false,
        error: expect.stringMatching(/could not be checked/),
      };
      expect(broker(h, "snapshot", { FAKE_NO_DEVTOOLS: "1" })).toEqual(refused);
      // The takeover is not verified by a snapshot nobody could see.
      expect(existsSync(h.root + "/verify-required")).toBe(true);
      h.site(
        {
          frames: [
            {
              origin: "https://app.example.test",
              local: { big: "x".repeat(5 * 1024 * 1024) },
            },
          ],
        },
        page,
      );
      expect(broker(h, "snapshot")).toEqual(refused);
      h.site(site, page);
      expect(broker(h, "snapshot").ok).toBe(true);
    });
  });
});

import { writeFileSync } from "node:fs";
import { savedLoginCommand } from "../../browser-session-program";
import type { ProtectedBrowserAction } from "../../browser-sessions";
import {
  type Harness,
  accountUrl,
  allowedOrigins,
  broker,
  withHarness,
} from "./saved-login-harness";

export const app = "https://app.example.test";
export const login = app + "/login";
export const dashboard = app + "/dashboard";
type Site = {
  redirects?: Record<string, string>;
  passwords?: string[];
  cookies?: string[];
  statuses?: Record<string, number>;
  text?: string;
  unreadable?: boolean;
};
export const saved = { url: accountUrl, marker: "", cookies: ["sid"] };
export const signedIn: Site = { cookies: ["sid"] };
export const scenario = (
  run: (tools: {
    h: Harness;
    site: (site: Site) => void;
    act: (action: object, login?: object | null) => any;
    load: () => any;
    rechecks: () => number;
  }) => void,
) =>
  withHarness((h) => {
    const site = (value: Site) =>
      writeFileSync(h.bin + "/expiry-site.json", JSON.stringify(value));
    site(signedIn);
    run({
      h,
      site,
      act: (action, watched = saved) =>
        broker(h, {
          ...action,
          ...(watched && { login: watched }),
        } as ProtectedBrowserAction),
      /** The check the worker runs right after it loads the login. */
      load: () =>
        JSON.parse(
          h.shell(
            savedLoginCommand("check-login", h.root, "saved-admin", saved),
            {
              HACKERAI_BROWSER_ALLOWED_ORIGINS: JSON.stringify(allowedOrigins),
              FAKE_NAVIGATION: accountUrl,
            },
          ).stdout,
        ),
      rechecks: () =>
        h.calls().filter((c) => c.args.slice(2).join(" ") === "tab new").length,
    });
  });

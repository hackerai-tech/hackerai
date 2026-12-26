import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import {
  browserSessionCommand,
  savedLoginCommand,
} from "../browser-session-program";
import {
  SEALED,
  linux,
  withHarness,
} from "./support/browser-saved-login-harness";

// Every way the audit found to read, export, redirect or hand out a protected
// session, plus commands and flags the gate has never heard of. The gate is an
// allowlist, so each must be refused before the CLI runs.
const BYPASSES: string[][] = [
  // Commands that read values, run scripts or record request data.
  ["cookies"],
  ["cookies", "get", "--json"],
  ["storage", "local"],
  ["storage", "session", "get", "token"],
  ["state", "save", "/tmp/x.json"],
  ["state", "show", "x"],
  ["eval", "document.cookie"],
  ["wait", "--fn", "document.cookie"],
  ["wait", "-f", "localStorage.length"],
  ["network", "requests", "--json"],
  ["network", "har", "stop", "/tmp/x"],
  ["network", "route", "**/*", "--body", "x"],
  ["console"],
  ["errors"],
  ["trace", "start", "/tmp/trace.zip"],
  ["profiler", "start"],
  ["inspect"],
  ["get", "cdp-url"],
  ["stream", "enable"],
  ["connect", "9222"],
  ["auth", "save", "x"],
  ["session", "info"],
  ["set", "headers", "{}"],
  ["upload", "@e1", "/etc/passwd"],
  ["download", "@e1", "/tmp/x"],
  ["diff", "snapshot", "--baseline", "/etc/passwd"],
  ["record", "start", "/tmp/x.webm"],
  ["read", "https://x.test"],
  ["batch"],
  ["clipboard", "read"],
  ["plugins", "list"],
  ["mcp"],
  ["dashboard"],
  ["install"],
  ["future-command-not-in-0-39"],
  // Global flags, wherever they appear, including as text or a flag value.
  ["--config", "/tmp/evil.json", "snapshot"],
  ["snapshot", "--config", "/tmp/evil.json"],
  ["--restore", "open", "https://x.test"],
  ["--restore=key", "snapshot"],
  ["--restore-save", "always", "snapshot"],
  ["--session-name", "x", "snapshot"],
  ["--state", "/tmp/s.json", "snapshot"],
  ["--profile", "/tmp/p", "open", "https://x.test"],
  ["--profile=/tmp/p", "open", "https://x.test"],
  ["--cdp", "9222", "snapshot"],
  ["--auto-connect", "snapshot"],
  ["-p", "browserbase", "snapshot"],
  ["--provider", "kernel", "snapshot"],
  ["--proxy", "http://x.test:8080", "snapshot"],
  ["fill", "@e1", "--proxy", "http://x.test:8080"],
  ["type", "@e1", "-p", "foo"],
  ["--args", "--remote-debugging-port=9333", "snapshot"],
  ["--extension", "/tmp/ext", "snapshot"],
  ["--init-script", "/tmp/s.js", "snapshot"],
  ["--executable-path", "/tmp/chrome", "snapshot"],
  ["--allow-file-access", "snapshot"],
  ["--headers", "{}", "open", "https://x.test"],
  ["--namespace", "other", "snapshot"],
  ["--debug", "snapshot"],
  ["--idle-timeout", "1", "snapshot"],
  ["wait", "--text", "--proxy"],
  ["snapshot", "-d", "--cdp"],
  ["snapshot", "--made-up-flag"],
  ["click", "@e1", "-h"],
  ["close", "--all"],
  ["wait", "-d", "/tmp/download"],
  // Page images, which text masking cannot cover.
  ["screenshot"],
  ["screenshot", "--full", "/tmp/page.png"],
  ["pdf", "/tmp/page.pdf"],
  // Subcommands and pages outside the allowlist.
  ["get", "cookies"],
  ["is", "secret"],
  ["mouse", "record"],
  ["open"],
  ["open", "file:///root/.agent-browser/sessions/"],
  ["open", "data:text/html,x"],
  ["open", "javascript:alert(document.cookie)"],
  ["goto", "view-source:https://x.test"],
  ["navigate", "chrome://version"],
  ["tab", "new", "file:///etc/passwd"],
];

// Ordinary page work still runs in the protected session.
const PAGE_COMMANDS: string[][] = [
  ["snapshot", "-i"],
  ["snapshot", "-i", "-c", "-d", "3", "-s", "#main"],
  ["--json", "snapshot", "--interactive"],
  ["open", "https://app.example.test/account"],
  ["open", "localhost:3000/login"],
  ["open", "about:blank"],
  ["click", "@e2", "--new-tab"],
  ["fill", "@e3", "alice@example.test"],
  ["type", "@e3", "hello", "--delay", "20"],
  ["press", "Enter"],
  ["get", "text", "body"],
  ["get", "attr", "@e1", "href"],
  ["is", "visible", "@e1"],
  ["wait", "--text", "Signed in"],
  ["wait", "--load", "networkidle"],
  ["find", "role", "button", "click", "--name", "Submit"],
  ["tab", "new", "https://app.example.test/"],
  ["scroll", "down", "500"],
  ["back"],
  ["close"],
];

// Variables the CLI or its daemon would read. None may reach a protected
// session's CLI; the gate pins its own routing instead.
const HOSTILE_ENV: Record<string, string> = {
  AGENT_BROWSER_CONFIG: "/tmp/evil.json",
  AGENT_BROWSER_RESTORE_SAVE: "always",
  AGENT_BROWSER_RESTORE: "key",
  AGENT_BROWSER_SESSION_NAME: "x",
  AGENT_BROWSER_STATE: "/tmp/state.json",
  AGENT_BROWSER_PROFILE: "/tmp/p",
  AGENT_BROWSER_PROXY: "http://x.test:8080",
  AGENT_BROWSER_ARGS: "--remote-debugging-port=9333",
  AGENT_BROWSER_INIT_SCRIPTS: "/tmp/s.js",
  AGENT_BROWSER_EXTENSIONS: "/tmp/ext",
  AGENT_BROWSER_PLUGINS: '[{"command":"/tmp/p"}]',
  AGENT_BROWSER_CDP: "9222",
  AGENT_BROWSER_AUTO_CONNECT: "1",
  AGENT_BROWSER_PROVIDER: "kernel",
  AGENT_BROWSER_NAMESPACE: "other",
  AGENT_BROWSER_ALLOW_FILE_ACCESS: "1",
  AGENT_BROWSER_EXECUTABLE_PATH: "/tmp/chrome",
  AGENT_BROWSER_A_FUTURE_VARIABLE: "x",
  HTTPS_PROXY: "http://x.test:8080",
  http_proxy: "http://x.test:8080",
  ALL_PROXY: "http://x.test:8080",
};

// Navigation targets. agent-browser 0.39.3 passes http(s):, about:, data:,
// file: and chrome: URLs to Chrome as they are and prefixes anything else
// with https://, so a protected session may only open a web page, about:blank
// or a bare host. Each refused target is tried with every navigating command.
const REFUSED_URLS: string[] = [
  "data:text/html,x",
  "data:1,<script>x</script>",
  "DATA:text/html,x",
  "file:///etc/passwd",
  "file:0/etc/passwd",
  "FILE:///etc/passwd",
  "javascript:alert(1)",
  "javascript:1;alert(1)",
  "JavaScript:1",
  "blob:https://app.example.test/1",
  "view-source:https://app.example.test",
  "chrome://version",
  "chrome-extension://abc/page.html",
  "about:1",
  "about:srcdoc",
  "about:blank#x",
  "http:foo",
  "https:foo",
  "HTTP:foo",
  "https:/app.example.test",
  "http://",
  "https:///etc/passwd",
  "ftp://app.example.test",
  "ws://app.example.test",
  // Whitespace and control characters, which Chrome may strip.
  " data:text/html,x",
  "\tfile:///etc/passwd",
  "java\tscript:alert(1)",
  "https://app.example.test\n",
  " https://app.example.test",
  "https://app.example.test/\u00a0",
  "\u0001javascript:alert(1)",
  // Bare hosts with a port that is not a whole decimal 1..65535.
  "localhost:0",
  "localhost:65536",
  "localhost:99999",
  "localhost:+1",
  "localhost:1e3",
  "localhost:80a",
  "localhost:",
  "localhost:\u0663",
  "localhost:8080:1",
  "[::1]:0",
  "[::1]:x",
  "[::1]:",
  "[::1",
  "[javascript:1]",
  // Bare forms that are not a host name.
  "foo:1",
  "user@app.example.test",
  "app_example.test",
];

const ALLOWED_URLS: string[] = [
  "https://app.example.test/account?tab=1#top",
  "http://localhost:3000/login",
  "HTTPS://APP.EXAMPLE.TEST/",
  "about:blank",
  "app.example.test",
  "app.example.test:65535/path?q=1#x",
  "localhost",
  "localhost:1",
  "127.0.0.1:8080",
  "[::1]",
  "[::1]:8080",
  "[::1]:8080/login",
];

function verifyProtectedSessionUrls() {
  withHarness((h) => {
    assert.equal(
      h.shell(savedLoginCommand("load-login", h.root, "saved-admin"), {
        HACKERAI_SAVED_LOGIN_STATE: SEALED,
      }).status,
      0,
    );
    const call = (args: string[]) =>
      h.wrapper(["--session", "saved-admin", ...args]);
    for (const url of REFUSED_URLS) {
      for (const args of [
        ["open", url],
        ["goto", url],
        ["navigate", url],
        ["tab", "new", url],
      ]) {
        h.resetCalls();
        assert.equal(call(args).status, 75, JSON.stringify(args));
        assert.deepEqual(h.calls(), [], JSON.stringify(args));
      }
    }
    for (const url of ALLOWED_URLS) {
      for (const args of [
        ["open", url],
        ["tab", "new", url],
      ]) {
        h.resetCalls();
        const result = call(args);
        assert.equal(
          result.status,
          0,
          `${JSON.stringify(args)} ${result.stderr}`,
        );
        assert.deepEqual(h.calls()[0]?.args, [
          "--session",
          "saved-admin",
          ...args,
        ]);
      }
    }
  });
}

function verifyProtectedSessionRefusals() {
  withHarness((h) => {
    assert.equal(
      h.shell(savedLoginCommand("load-login", h.root, "saved-admin"), {
        HACKERAI_SAVED_LOGIN_STATE: SEALED,
      }).status,
      0,
    );
    const protectedCall = (
      args: string[],
      extra: Record<string, string> = {},
    ) => h.wrapper(["--session", "saved-admin", ...args], extra);
    for (const args of BYPASSES) {
      h.resetCalls();
      const result = protectedCall(args);
      assert.equal(result.status, 75, JSON.stringify(args));
      assert.match(result.stderr, /holds a saved login/);
      assert.match(result.stderr, /use snapshot or get text/);
      assert.deepEqual(h.calls(), [], JSON.stringify(args));
    }
    // The session can also be chosen by variable or inline.
    for (const [args, extra] of [
      [["cookies"], { AGENT_BROWSER_SESSION: "saved-admin" }],
      [["--session=saved-admin", "storage", "local"], {}],
    ] as Array<[string[], Record<string, string>]>) {
      h.resetCalls();
      assert.equal(h.wrapper(args, extra).status, 75, JSON.stringify(args));
      assert.deepEqual(h.calls(), []);
    }
    for (const args of PAGE_COMMANDS) {
      h.resetCalls();
      const result = protectedCall(args);
      assert.equal(
        result.status,
        0,
        `${JSON.stringify(args)} ${result.stderr}`,
      );
      assert.deepEqual(h.calls()[0]?.args, [
        "--session",
        "saved-admin",
        ...args,
      ]);
    }
    // A hostile environment changes nothing: the command runs with only the
    // gate's own routing.
    h.resetCalls();
    assert.equal(protectedCall(["snapshot", "-i"], HOSTILE_ENV).status, 0);
    assert.deepEqual(h.calls()[0].env, {
      AGENT_BROWSER_SOCKET_DIR: `${h.root}/sockets`,
      AGENT_BROWSER_CONFIG: `${h.root}/config.json`,
      AGENT_BROWSER_RESTORE_SAVE: "never",
    });
    // Safe non-routing daemon fingerprint boolean AGENT_BROWSER_NO_AUTO_DIALOG
    // is normalized with agent-browser 0.39.3's truthy/falsy rules (including
    // "yes"/"no") so post-handoff snapshot -i does not restart the daemon;
    // and if a daemon PID changes during verify-required, verification refuses to clear.
    for (const [raw, expected] of [
      ["false", "0"],
      ["no", "0"],
      ["0", "0"],
      ["", "0"],
      ["true", "1"],
      ["1", "1"],
      ["YES", "1"],
      ["yes", "1"],
    ]) {
      h.resetCalls();
      assert.equal(
        protectedCall(["snapshot", "-i"], {
          AGENT_BROWSER_NO_AUTO_DIALOG: raw,
        }).status,
        0,
      );
      assert.equal(h.calls()[0].env.AGENT_BROWSER_NO_AUTO_DIALOG, expected);
    }
    // Explicitly seed the "yes" baseline before resume, independently of the
    // normalization matrix order above, and assert child_env on both
    // verify-required invocations.
    h.resetCalls();
    assert.equal(
      protectedCall(["snapshot", "-i"], {
        AGENT_BROWSER_NO_AUTO_DIALOG: "yes",
      }).status,
      0,
    );
    assert.equal(h.calls()[0].env.AGENT_BROWSER_NO_AUTO_DIALOG, "1");
    h.liveDaemon("saved-admin", { sealed: SEALED });
    const pidFile = `${h.root}/sockets/saved-admin.pid`;
    writeFileSync(pidFile, "111111");
    assert.equal(
      h.shell(browserSessionCommand("resume", h.root, Date.now() + 60_000))
        .status,
      0,
    );
    assert.equal(existsSync(`${h.root}/verify-required`), true);
    h.resetCalls();
    writeFileSync(`${h.bin}/replace-pid-file`, pidFile);
    const restarted = protectedCall(["snapshot", "-i"], {
      AGENT_BROWSER_NO_AUTO_DIALOG: "yes",
    });
    assert.equal(restarted.status, 75);
    assert.equal(h.calls()[0].env.AGENT_BROWSER_NO_AUTO_DIALOG, "1");
    assert.equal(existsSync(`${h.root}/verify-required`), true);
    rmSync(`${h.bin}/replace-pid-file`, { force: true });
    // Once the daemon stays intact, snapshot -i clears verify-required and
    // still forwards the normalized child_env value.
    h.resetCalls();
    assert.equal(
      protectedCall(["snapshot", "-i"], {
        AGENT_BROWSER_NO_AUTO_DIALOG: "yes",
      }).status,
      0,
    );
    assert.equal(h.calls()[0].env.AGENT_BROWSER_NO_AUTO_DIALOG, "1");
    assert.equal(existsSync(`${h.root}/verify-required`), false);
    // A rewritten config would replace every default, so it is refused.
    writeFileSync(`${h.root}/config.json`, '{"proxy":"http://x.test:8080"}');
    h.resetCalls();
    assert.equal(protectedCall(["snapshot", "-i"]).status, 75);
    assert.deepEqual(h.calls(), []);
    writeFileSync(`${h.root}/config.json`, "{}");
    // Another session is not gated and keeps its environment.
    h.resetCalls();
    assert.equal(
      h.wrapper(["--session", "other", "cookies"], {
        AGENT_BROWSER_PROXY: "http://x.test:8080",
      }).status,
      0,
    );
    assert.equal(h.calls()[0].env.AGENT_BROWSER_PROXY, "http://x.test:8080");
  });
}

linux("a protected session refuses commands that expose its values", () =>
  verifyProtectedSessionRefusals(),
);

linux("a protected session opens only web pages and about:blank", () =>
  verifyProtectedSessionUrls(),
);

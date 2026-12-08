import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  browserSessionCommand,
  savedLoginCommand,
} from "../browser-session-program";

// A fake CLI records each call, the transfer file it was handed and the
// modes it saw, so the Python actions can be checked without a browser.
const FAKE_CLI = String.raw`
const fs = require('node:fs'), path = require('node:path');
const bin = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
const at = (name) => args.indexOf(name);
const record = { args, restoreSave: process.env.AGENT_BROWSER_RESTORE_SAVE,
  hasState: 'HACKERAI_SAVED_LOGIN_STATE' in process.env };
const state = at('state');
if (state >= 0) {
  const file = args[state + 2];
  record.directoryMode = (fs.statSync(path.dirname(file)).mode & 0o777).toString(8);
  if (args[state + 1] === 'save') {
    if (process.env.FAKE_PLAINTEXT) fs.writeFileSync(file, '{}', { mode: 0o644 });
    else fs.writeFileSync(file + '.enc', Buffer.from(process.env.FAKE_SEALED || '', 'base64'), { mode: 0o644 });
  } else {
    record.fileMode = (fs.statSync(file).mode & 0o777).toString(8);
    fs.writeFileSync(path.join(bin, 'loaded'), fs.readFileSync(file));
  }
}
fs.appendFileSync(path.join(bin, 'calls'), JSON.stringify(record) + '\n');
if (args.includes('get') && args.includes('url')) process.stdout.write((process.env.FAKE_URL || '') + '\n');
if (args.includes('get') && args.includes('text')) process.stdout.write(process.env.FAKE_TEXT || '');
process.exit(Number(process.env.FAKE_EXIT || 0));
`;

type Harness = ReturnType<typeof createHarness>;

function createHarness() {
  const root = mkdtempSync("/dev/shm/hackerai-browser-saved-login-");
  rmSync(root, { recursive: true });
  const bin = mkdtempSync("/tmp/hackerai-saved-login-cli-");
  writeFileSync(`${bin}/agent-browser`, `#!${process.execPath}\n${FAKE_CLI}`, {
    mode: 0o700,
  });
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    AGENT_BROWSER_SESSION: "default",
    AGENT_BROWSER_SOCKET_DIR: `${root}/sockets`,
    AGENT_BROWSER_CONFIG: `${root}/config.json`,
  };
  const shell = (command: string, extra: Record<string, string> = {}) =>
    spawnSync(command, {
      shell: true,
      env: { ...env, ...extra },
      encoding: "utf8",
      timeout: 20_000,
    });
  const prepared = shell(
    browserSessionCommand("prepare", root, Date.now() + 60_000, true),
  );
  assert.equal(prepared.status, 0, prepared.stderr);
  // Preparing runs the CLI once through the gate; start from an empty ledger.
  writeFileSync(`${bin}/calls`, "");
  return {
    root,
    bin,
    shell,
    calls: () =>
      existsSync(`${bin}/calls`)
        ? readFileSync(`${bin}/calls`, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
    resetCalls: () => writeFileSync(`${bin}/calls`, ""),
    wrapper: (args: string[], extra: Record<string, string> = {}) =>
      spawnSync(
        `${root.replace("/dev/shm/", "/tmp/")}/bin/agent-browser`,
        args,
        {
          env: { ...env, ...extra },
          encoding: "utf8",
          timeout: 5000,
        },
      ),
    openSocket: (name: string) => {
      const made = spawnSync(
        "python3",
        [
          "-c",
          "import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])",
          `${root}/sockets/${name}.sock`,
        ],
        { encoding: "utf8" },
      );
      assert.equal(made.status, 0, made.stderr);
    },
    transferDirectories: () =>
      readdirSync(root).filter((entry) => entry.startsWith(".saved-login-")),
    protectedSessions: () =>
      existsSync(`${root}/protected-sessions`)
        ? readFileSync(`${root}/protected-sessions`, "utf8").trim().split("\n")
        : [],
    cleanup: () => {
      shell(browserSessionCommand("cleanup", root, 0));
      rmSync(bin, { recursive: true, force: true });
    },
  };
}

function withHarness(run: (harness: Harness) => void) {
  const harness = createHarness();
  try {
    run(harness);
  } finally {
    harness.cleanup();
  }
}

const SEALED = Buffer.from("synthetic sealed state bytes 5e2a").toString(
  "base64",
);

export function verifySavedLoginExport() {
  withHarness((h) => {
    // No live daemon for the session: nothing runs and nothing is exported.
    const missing = h.shell(savedLoginCommand("save-login", h.root, "admin"));
    assert.equal(missing.status, 3);
    assert.deepEqual(h.calls(), []);

    h.openSocket("admin");
    const saved = h.shell(savedLoginCommand("save-login", h.root, "admin"), {
      FAKE_SEALED: SEALED,
    });
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(saved.stdout.trim(), SEALED);
    const [call] = h.calls();
    assert.deepEqual(call.args.slice(0, 4), [
      "--session",
      "admin",
      "state",
      "save",
    ]);
    assert.equal(call.directoryMode, "700");
    assert.equal(call.restoreSave, "never");
    assert.deepEqual(h.transferDirectories(), []);
    assert.deepEqual(h.protectedSessions(), ["admin"]);

    // A daemon without a key writes plaintext: refused and removed.
    const plain = h.shell(savedLoginCommand("save-login", h.root, "admin"), {
      FAKE_PLAINTEXT: "1",
    });
    assert.equal(plain.status, 4);
    assert.equal(plain.stdout, "");
    assert.deepEqual(h.transferDirectories(), []);

    // A failing CLI still leaves no transfer file behind.
    const failed = h.shell(savedLoginCommand("save-login", h.root, "admin"), {
      FAKE_SEALED: SEALED,
      FAKE_EXIT: "1",
    });
    assert.notEqual(failed.status, 0);
    assert.equal(failed.stdout, "");
    assert.deepEqual(h.transferDirectories(), []);
  });
}

export function verifySavedLoginLoad() {
  withHarness((h) => {
    const loaded = h.shell(
      savedLoginCommand("load-login", h.root, "saved-admin"),
      { HACKERAI_SAVED_LOGIN_STATE: SEALED },
    );
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.equal(readFileSync(`${h.bin}/loaded`).toString("base64"), SEALED);
    const [call] = h.calls();
    assert.deepEqual(call.args.slice(0, 4), [
      "--session",
      "saved-admin",
      "state",
      "load",
    ]);
    assert.match(call.args[4], /\/state\.json\.enc$/);
    assert.equal(call.directoryMode, "700");
    assert.equal(call.fileMode, "600");
    assert.equal(call.hasState, false);
    assert.deepEqual(h.transferDirectories(), []);
    assert.deepEqual(h.protectedSessions(), ["saved-admin"]);

    const failed = h.shell(
      savedLoginCommand("load-login", h.root, "saved-other"),
      { HACKERAI_SAVED_LOGIN_STATE: SEALED, FAKE_EXIT: "1" },
    );
    assert.notEqual(failed.status, 0);
    assert.deepEqual(h.transferDirectories(), []);
    assert.deepEqual(h.protectedSessions(), ["saved-admin", "saved-other"]);
  });
}

export function verifySavedLoginCheck() {
  withHarness((h) => {
    const check = (extra: Record<string, string>, marker?: string) => {
      const result = h.shell(
        savedLoginCommand("check-login", h.root, "saved-admin", {
          url: "https://app.example.test/account",
          marker,
        }),
        extra,
      );
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.deepEqual(
      check(
        {
          FAKE_URL: "https://app.example.test/account?code=synthetic-code",
          FAKE_TEXT: "Signed in as alice",
        },
        "as alice",
      ),
      { url: "https://app.example.test/account", marker: true },
    );
    assert.deepEqual(check({ FAKE_URL: "https://app.example.test/login" }), {
      url: "https://app.example.test/login",
      marker: null,
    });
    assert.deepEqual(check({ FAKE_EXIT: "1" }, "as alice"), {
      url: null,
      marker: null,
    });
  });
}

export function verifyProtectedSessionRefusals() {
  withHarness((h) => {
    assert.equal(
      h.shell(savedLoginCommand("load-login", h.root, "saved-admin"), {
        HACKERAI_SAVED_LOGIN_STATE: SEALED,
      }).status,
      0,
    );
    const refused: Array<[string[], Record<string, string>]> = [
      [["--session", "saved-admin", "cookies"], {}],
      [["--session", "saved-admin", "cookies", "--json"], {}],
      [["--session=saved-admin", "storage", "local"], {}],
      [["--session", "saved-admin", "state", "save", "/tmp/x.json"], {}],
      [["--session", "saved-admin", "network", "requests", "--json"], {}],
      [["--session", "saved-admin", "network", "har", "stop", "/tmp/x"], {}],
      [["--session", "saved-admin", "get", "cdp-url"], {}],
      [["--session", "saved-admin", "--restore", "open", "https://x.test"], {}],
      [
        [
          "--session",
          "saved-admin",
          "--profile=/tmp/p",
          "open",
          "https://x.test",
        ],
        {},
      ],
      [["--session", "saved-admin", "--cdp", "9222", "snapshot"], {}],
      [["--session", "saved-admin", "connect", "9222"], {}],
      [["--session", "saved-admin", "auth", "save", "x"], {}],
      [["cookies"], { AGENT_BROWSER_SESSION: "saved-admin" }],
      [
        ["--session", "saved-admin", "open", "https://x.test"],
        { AGENT_BROWSER_STATE: "/tmp/state.json" },
      ],
    ];
    for (const [args, extra] of refused) {
      h.resetCalls();
      const result = h.wrapper(args, extra);
      assert.equal(result.status, 75, JSON.stringify(args));
      assert.match(result.stderr, /holds a saved login/);
      assert.deepEqual(h.calls(), [], JSON.stringify(args));
    }
    for (const args of [
      ["--session", "saved-admin", "snapshot", "-i"],
      ["--session", "saved-admin", "eval", "document.title"],
      ["--session", "saved-admin", "get", "text", "body"],
      ["--session", "other", "cookies"],
    ]) {
      h.resetCalls();
      assert.equal(h.wrapper(args).status, 0, JSON.stringify(args));
      assert.equal(h.calls().length, 1);
    }
  });
}

if (typeof it !== "undefined") {
  const linux = process.platform === "linux" ? it : it.skip;
  linux("save-login exports only the daemon's sealed file and removes it", () =>
    verifySavedLoginExport(),
  );
  linux("load-login writes a private file only for the load call", () =>
    verifySavedLoginLoad(),
  );
  linux("check-login reports the landing page without its query", () =>
    verifySavedLoginCheck(),
  );
  linux("a protected session refuses commands that expose its values", () =>
    verifyProtectedSessionRefusals(),
  );
}

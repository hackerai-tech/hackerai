import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  browserSessionCommand,
  savedLoginCommand,
} from "../browser-session-program";
import {
  SEALED,
  accountUrl,
  allowedOrigins,
  linux,
  redirected,
  withHarness,
} from "./support/browser-saved-login-harness";

function verifySavedLoginExport() {
  withHarness((h) => {
    // No live daemon for the session: nothing runs and nothing is exported.
    const missing = h.shell(savedLoginCommand("save-login", h.root, "admin"));
    assert.equal(missing.status, 3);
    assert.deepEqual(h.calls(), []);
    assert.deepEqual(h.protectedSessions(), []);

    // A socket left by an exited daemon is not a live browser. The CLI would
    // start a new blank one and export it, so nothing may run.
    h.openSocket("admin");
    const stale = h.shell(savedLoginCommand("save-login", h.root, "admin"), {
      FAKE_SEALED: SEALED,
    });
    assert.equal(stale.status, 3);
    assert.equal(stale.stdout, "");
    assert.deepEqual(h.calls(), []);
    // Nothing was saved, so the session must not stay protected for the run.
    assert.deepEqual(h.protectedSessions(), []);
    rmSync(`${h.root}/sockets/admin.sock`);

    // A daemon with no launched browser reports unavailable (exit 3) without
    // protecting the session or running the CLI.
    h.liveDaemon("empty", { error: "Browser not launched" });
    const unlaunched = h.shell(
      savedLoginCommand("save-login", h.root, "empty"),
    );
    assert.equal(unlaunched.status, 3);
    assert.equal(unlaunched.stdout, "");
    assert.deepEqual(h.calls(), []);
    assert.deepEqual(h.protectedSessions(), []);
    assert.deepEqual(h.transferDirectories(), []);

    // A daemon whose Chrome died auto-launches a blank browser on state_save
    // (lifecycle.launched = true). Treat that as unavailable (exit 3), close
    // the blank browser, do not protect the session, and remove the file.
    const relaunchedDaemon = h.liveDaemon("relaunched", {
      sealed: SEALED,
      relaunched: true,
    });
    const relaunched = h.shell(
      savedLoginCommand("save-login", h.root, "relaunched"),
    );
    assert.equal(relaunched.status, 3);
    assert.equal(relaunched.stdout, "");
    assert.deepEqual(h.calls(), []);
    assert.deepEqual(
      relaunchedDaemon.requests().map((entry) => entry.cmd.action),
      ["state_save", "close"],
    );
    assert.deepEqual(h.protectedSessions(), []);
    assert.deepEqual(h.transferDirectories(), []);

    // Live daemon export speaks state_save directly over the Unix socket: the
    // CLI is never invoked, so ensure_daemon() cannot restart a live browser.
    const daemon = h.liveDaemon("admin", { sealed: SEALED });
    const saved = h.shell(savedLoginCommand("save-login", h.root, "admin"));
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(saved.stdout.trim(), SEALED);
    assert.deepEqual(h.calls(), []);
    const [request] = daemon.requests();
    assert.equal(request.cmd.action, "state_save");
    assert.equal(request.directoryMode, "700");
    assert.deepEqual(h.transferDirectories(), []);
    assert.deepEqual(h.protectedSessions(), ["admin"]);

    // A daemon without a key writes plaintext: refused (exit 4), removed, and not protected.
    h.liveDaemon("plain", { plaintext: true });
    const plain = h.shell(savedLoginCommand("save-login", h.root, "plain"));
    assert.equal(plain.status, 4);
    assert.equal(plain.stdout, "");
    assert.deepEqual(h.calls(), []);
    assert.deepEqual(h.transferDirectories(), []);
    assert.deepEqual(h.protectedSessions(), ["admin"]);

    // A daemon error fails (exit 5) and still leaves no transfer file behind.
    h.liveDaemon("broken", { error: "CDP disconnected" });
    const failed = h.shell(savedLoginCommand("save-login", h.root, "broken"));
    assert.equal(failed.status, 5);
    assert.equal(failed.stdout, "");
    assert.deepEqual(h.calls(), []);
    assert.deepEqual(h.transferDirectories(), []);
  });
}

function verifySavedLoginLoad() {
  withHarness((h) => {
    writeFileSync(h.root + "/active-session", "ordinary");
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
    assert.equal(readFileSync(h.root + "/active-session", "utf8"), "ordinary");

    const failed = h.shell(
      savedLoginCommand("load-login", h.root, "saved-other"),
      { HACKERAI_SAVED_LOGIN_STATE: SEALED, FAKE_EXIT: "1" },
    );
    assert.notEqual(failed.status, 0);
    assert.deepEqual(h.transferDirectories(), []);
    assert.deepEqual(h.protectedSessions(), ["saved-admin", "saved-other"]);
  });
}

function verifyIsolatedCheck() {
  withHarness((h) => {
    const run = (target: string, extra = {}) => {
      const result = h.shell(
        savedLoginCommand("check-login", h.root, "saved-admin", {
          url: accountUrl,
          marker: "Signed in",
        }),
        {
          HACKERAI_BROWSER_ALLOWED_ORIGINS: JSON.stringify(allowedOrigins),
          FAKE_NAVIGATION: target,
          ...extra,
        },
      );
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const result = run(redirected);
    assert.deepEqual(
      h.calls().flatMap((c) => c.sent ?? []),
      [accountUrl],
    );
    assert.equal(result.blocked, true);
    assert.equal(
      h.calls().some((c) => c.args.includes("text")),
      false,
    );
    const failed = { FAKE_NAVIGATION_ERROR: "1" };
    assert.equal(run(redirected, failed).blocked, true);
    assert.deepEqual(run(accountUrl, failed), { url: null, marker: null });
    assert.deepEqual(run(accountUrl), { url: accountUrl, marker: true });
  });
}

function verifySavedLoginCheck() {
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
    // A navigation between `get url` and `get text body` discards the split pair
    // until both URL reads agree on the same document.
    rmSync(`${h.bin}/url-calls`, { force: true });
    rmSync(`${h.bin}/text-calls`, { force: true });
    assert.deepEqual(
      check(
        {
          FAKE_URL_SEQ: JSON.stringify([
            "https://app.example.test/account",
            "https://app.example.test/login",
            "https://app.example.test/login",
            "https://app.example.test/login",
          ]),
          FAKE_TEXT: "Signed in as alice",
        },
        "as alice",
      ),
      { url: "https://app.example.test/login", marker: true },
    );
    // An error mid-poll after an earlier poll must not reuse a stale marker.
    rmSync(`${h.bin}/url-calls`, { force: true });
    rmSync(`${h.bin}/text-calls`, { force: true });
    assert.deepEqual(
      check(
        {
          FAKE_URL_SEQ: JSON.stringify([
            "https://app.example.test/account",
            "https://app.example.test/account",
            "https://app.example.test/login",
          ]),
          FAKE_TEXT: "Loading...",
          FAKE_TEXT_FAIL_ON: "1",
        },
        "as alice",
      ),
      { url: null, marker: null },
    );
  });
}

linux("prepares and expires without Python 3.10 orig_argv", async () => {
  const dir = mkdtempSync("/tmp/browser-compat-");
  const root = mkdtempSync("/dev/shm/hackerai-browser-compat-");
  rmSync(root, { recursive: true });
  try {
    writeFileSync(
      dir + "/sitecustomize.py",
      "import sys\nif hasattr(sys,'orig_argv'): del sys.orig_argv\n",
    );
    const result = spawnSync(
      browserSessionCommand("prepare", root, Date.now() + 1000, false),
      {
        shell: true,
        encoding: "utf8",
        env: { ...process.env, PYTHONPATH: dir },
      },
    );
    expect(result.status).toBe(0);
    expect(existsSync(root)).toBe(true);
    for (let i = 0; i < 60 && existsSync(root); i++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(root)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps 48 KiB of headroom under Linux's 128 KiB single argument limit", () => {
  const maxArgumentBytes = 128 * 1024;
  const requiredHeadroom = 48 * 1024;
  for (const gate of [false, true]) {
    const command = browserSessionCommand(
      "prepare",
      "/dev/shm/hackerai-browser-" + "a".repeat(24),
      1_900_000_000_999,
      gate,
    );
    expect(Buffer.byteLength(command) + 1).toBeLessThanOrEqual(
      maxArgumentBytes - requiredHeadroom,
    );
    expect(command.match(/def write_cli_at_prepare_receipt/g)).toHaveLength(1);
  }
});

linux(
  "isolated login checks block redirects before reading the destination",
  verifyIsolatedCheck,
);

linux("save-login exports only the daemon's sealed file and removes it", () =>
  verifySavedLoginExport(),
);

linux("load-login writes a private file only for the load call", () =>
  verifySavedLoginLoad(),
);

linux("check-login reports the landing page without its query", () =>
  verifySavedLoginCheck(),
);

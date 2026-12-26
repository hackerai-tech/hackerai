import assert from "node:assert/strict";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  brokerBrowserCommand,
  browserSessionCommand,
  savedLoginCommand,
} from "../browser-session-program";
import type { ProtectedBrowserAction } from "../browser-sessions";
import {
  accountUrl,
  allowedOrigins,
  redirected,
  broker,
  withHarness,
  linux,
  SEALED,
} from "./support/saved-login-harness";

function verifyBrokerGate() {
  withHarness((h) => {
    const target = "https://login.example.test/return";
    const result = broker(h, "open", { FAKE_NAVIGATION: target });
    assert.equal(result.ok, true);
    assert.equal(result.url, target);
    assert.ok(h.calls().length > 0 && h.calls().every((c) => c.locked));
    assert.equal(h.shell(browserSessionCommand("pause", h.root, 0)).status, 0);
    writeFileSync(h.root + "/active-session", "human");
    h.resetCalls();
    assert.equal(broker(h, "get_text").ok, false);
    const loading = h.shell(
      savedLoginCommand("load-login", h.root, "saved-admin"),
      {
        HACKERAI_BROWSER_ALLOWED_ORIGINS: JSON.stringify(allowedOrigins),
        HACKERAI_SAVED_LOGIN_STATE: SEALED,
        FAKE_NAVIGATION: target,
      },
    );
    assert.notEqual(loading.status, 0);
    assert.deepEqual(h.calls(), []);
    assert.equal(readFileSync(h.root + "/active-session", "utf8"), "human");
  });
}

function verifyResumedBroker() {
  withHarness((h) => {
    const marker = h.root + "/verify-required";
    assert.equal(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok, true);
    assert.equal(h.shell(browserSessionCommand("pause", h.root, 0)).status, 0);
    assert.equal(h.shell(browserSessionCommand("resume", h.root, 0)).status, 0);
    h.resetCalls();
    assert.equal(broker(h, "click").ok, false);
    assert.equal(broker(h, "get_text").ok, false);
    assert.equal(broker(h, "snapshot", {}, "saved-other").ok, false);
    // The CLI can exit successfully for help without taking a snapshot.
    const help = broker(h, { action: "snapshot", selector: "--help" });
    assert.equal(existsSync(marker), true);
    assert.equal(help.ok, false);
    assert.equal(broker(h, "click").ok, false);
    assert.deepEqual(h.calls(), []);

    const failed = h.shell(brokerBrowserCommand(h.root, "saved-admin"), {
      FAKE_NAVIGATION: accountUrl,
      FAKE_SNAPSHOT_ERROR: "1",
      HACKERAI_BROWSER_BROKER_ACTION: JSON.stringify({
        action: "snapshot",
        allowedOrigins,
      }),
    });
    assert.equal(failed.status, 0);
    assert.deepEqual(JSON.parse(failed.stdout), {
      ok: false,
      error: "Browser command failed (exit 1).",
    });
    assert.ok(h.calls().some((c) => c.args.includes("snapshot")));
    assert.equal(broker(h, "click").ok, false);
    assert.equal(
      broker(h, "snapshot", { FAKE_SNAPSHOT_REDIRECT: "1" }).blocked,
      true,
    );
    assert.equal(existsSync(marker), true);
    assert.equal(broker(h, "click").ok, false);
    assert.equal(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok, true);
    assert.equal(broker(h, "click").ok, false);
    assert.equal(broker(h, "snapshot").ok, true);
    assert.equal(existsSync(marker), false);
    assert.equal(broker(h, "click").ok, true);
    assert.ok(h.calls().every((c) => c.locked));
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

linux("returns only origin and path for broker URL fields and get_url", () => {
  withHarness((h) => {
    const destination = accountUrl + "?ticket=private#section";
    const opened = broker(h, "open", { FAKE_NAVIGATION: destination });
    expect(opened.url).toBe(accountUrl);
    expect(broker(h, "get_url")).toMatchObject({
      url: accountUrl,
      output: accountUrl,
    });
    expect(
      JSON.stringify(broker(h, { action: "open", url: redirected })),
    ).not.toContain("private");
  });
});

linux.each(["back", "open", "close"] as const)(
  "recovers a blocked takeover with %s under the policy lock",
  (recovery) => {
    withHarness((h) => {
      expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(true);
      expect(h.shell(browserSessionCommand("pause", h.root, 0)).status).toBe(0);
      const ext = readdirSync(h.root).find((file) =>
        /^navigation-[a-f0-9]{64}$/.test(file),
      );
      expect(ext).toBeDefined();
      // The simulated viewer follows an undeclared redirect while paused.
      expect(
        h.shell("agent-browser --session saved-admin open " + accountUrl, {
          AGENT_BROWSER_EXTENSIONS: h.root + "/" + ext,
          FAKE_NAVIGATION: redirected,
        }).status,
      ).toBe(0);
      expect(h.calls().flatMap((c) => c.sent ?? [])).not.toContain(redirected);
      expect(h.shell(browserSessionCommand("resume", h.root, 0)).status).toBe(
        0,
      );
      h.resetCalls();
      expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(false);
      expect(broker(h, "snapshot")).toMatchObject({
        ok: false,
        blocked: true,
      });
      expect(broker(h, "click").ok).toBe(false);
      expect(broker(h, { action: "open", url: redirected }).ok).toBe(false);
      expect(broker(h, recovery, { FAKE_NAVIGATION: accountUrl }).ok).toBe(
        true,
      );
      if (recovery !== "close") {
        expect(broker(h, "click").ok).toBe(false);
        expect(broker(h, "back").ok).toBe(false);
        expect(broker(h, "snapshot").ok).toBe(true);
        expect(broker(h, "click").ok).toBe(true);
      }
      expect(existsSync(h.root + "/verify-required")).toBe(false);
      expect(
        broker(h, "open", { FAKE_NAVIGATION: accountUrl }, "saved-other").ok,
      ).toBe(true);
      expect(h.calls().every((c) => c.locked)).toBe(true);
      expect(h.calls().flatMap((c) => c.sent ?? [])).not.toContain(redirected);
    });
  },
);

linux(
  "passes literal dash-prefixed form values through one stdin command",
  () => {
    withHarness((h) => {
      for (const [action, value] of [
        ["fill", "--help"],
        ["type", "-123"],
        ["select", "-option"],
      ] as const) {
        h.resetCalls();
        expect(
          broker(
            h,
            { action, target: "@e1", value },
            { FAKE_NAVIGATION: accountUrl },
          ).ok,
        ).toBe(true);
        const call = h.calls().find((c) => c.batch);
        expect(call.batch).toEqual([[action, "@e1", value]]);
        expect(call.args).not.toContain(value);
      }
    });
  },
);

linux("reports a useful CLI reason without forwarding raw stderr", () => {
  withHarness((h) => {
    for (const reason of ["Element not found", "Unknown ref"]) {
      const result = broker(h, "click", {
        FAKE_ACTION_ERROR: reason + ": private-fixture",
        FAKE_NAVIGATION: accountUrl,
      });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/element not found.*new snapshot/i);
      expect(JSON.stringify(result)).not.toContain("private-fixture");
    }
  });
});

linux(
  "isolated login checks block redirects before reading the destination",
  verifyIsolatedCheck,
);

linux(
  "broker actions hold the handoff lock through the final check",
  verifyBrokerGate,
);

linux(
  "resumed broker requires a successful snapshot of the same session",
  verifyResumedBroker,
);

linux("broker refuses page images before running the CLI", () => {
  withHarness((h) => {
    expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(true);
    h.resetCalls();
    const result = broker(h, "screenshot", { FAKE_NAVIGATION: accountUrl });
    expect(result).toEqual({
      ok: false,
      error: expect.stringMatching(/use snapshot or get_text/i),
    });
    expect(h.calls()).toEqual([]);
  });
});

linux("broker rejects option-shaped arguments before dispatch", () => {
  withHarness((h) => {
    const actions: ProtectedBrowserAction[] = [
      { action: "click", target: "-h" },
      { action: "type", target: "@e1", value: "--delay" },
      { action: "press", key: "--version" },
      { action: "wait", text: "--help" },
    ];
    for (const action of actions) {
      assert.equal(broker(h, action).ok, false, action.action);
    }
    assert.deepEqual(h.calls(), []);
    const valid = broker(h, {
      action: "snapshot",
      selector: "#account-menu",
      compact: true,
    });
    assert.equal(valid.ok, true);
    assert.ok(h.calls().some((c) => c.args.includes("#account-menu")));
  });
});

linux("a replacement daemon cannot verify the resumed session", () => {
  withHarness((h) => {
    assert.equal(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok, true);
    assert.equal(h.shell(browserSessionCommand("pause", h.root, 0)).status, 0);
    assert.equal(h.shell(browserSessionCommand("resume", h.root, 0)).status, 0);
    rmSync(h.root + "/sockets/saved-admin.sock");
    assert.equal(broker(h, "snapshot").ok, false);
    assert.equal(existsSync(h.root + "/verify-required"), true);
  });
});

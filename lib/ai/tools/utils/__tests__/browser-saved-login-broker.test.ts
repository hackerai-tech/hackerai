import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ProtectedBrowserAction } from "../browser-sessions";
import {
  accountUrl,
  broker,
  linux,
  redirected,
  withHarness,
} from "./support/browser-saved-login-harness";

function verifyBrokerRedirects(action: string) {
  withHarness((h) => {
    const result = broker(h, action);
    assert.deepEqual(
      h.calls().flatMap((c) => c.sent ?? []),
      action === "open" ? [accountUrl] : [],
    );
    assert.equal(result.blocked, true);
  });
}

function verifyPolicyUnavailable() {
  withHarness((h) => {
    // A failed startup can leave a nonblank error page in the daemon.
    const unavailable = { FAKE_UNAVAILABLE: "1", FAKE_NAVIGATION: accountUrl };
    assert.equal(broker(h, "open", unavailable).ok, false);
    assert.equal(broker(h, "open", unavailable).ok, false);
    assert.deepEqual(
      h.calls().flatMap((c) => c.sent ?? []),
      [],
    );
    assert.equal(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok, true);
    rmSync(h.root + "/sockets/saved-admin.sock");
    h.resetCalls();
    assert.equal(broker(h, "open", unavailable).ok, false);
    assert.deepEqual(
      h.calls().flatMap((c) => c.sent ?? []),
      [],
    );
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

linux(
  "a failed extension write leaves no partial policy and a retry succeeds",
  () => {
    withHarness((h) => {
      writeFileSync(
        h.bin + "/sitecustomize.py",
        [
          "from pathlib import Path",
          "write = Path.write_text",
          "def interrupted(self, *args, **kwargs):",
          "    if self.name == 'ready.js': raise OSError('interrupted')",
          "    return write(self, *args, **kwargs)",
          "Path.write_text = interrupted",
        ].join("\n"),
      );
      expect(broker(h, "open", { PYTHONPATH: h.bin }).ok).toBe(false);
      expect(
        readdirSync(h.root).filter((p) => p.includes("navigation-")),
      ).toEqual([]);
      expect(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok).toBe(true);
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

linux(
  "cold-start policy opens the extension document before querying get url",
  () => {
    withHarness((h) => {
      assert.equal(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok, true);
      const calls = h.calls();
      assert.equal(calls[0]?.args[2], "open");
      assert.match(
        calls[0]?.args[3] ?? "",
        /^chrome-extension:\/\/.+\/ready\.html$/,
      );
    });
  },
);

linux(
  "a cold policy retries the local document before any site request",
  () => {
    withHarness((h) => {
      assert.equal(
        broker(h, "open", {
          FAKE_NAVIGATION: accountUrl,
          FAKE_COLD_POLICY: "1",
        }).ok,
        true,
      );
      const calls = h.calls();
      const firstRequest = calls.findIndex((call) => call.sent?.length);
      assert.ok(firstRequest > 0);
      assert.equal(
        calls
          .slice(0, firstRequest)
          .filter((call) => call.args[2] === "get" && call.args[3] === "title")
          .length,
        2,
      );
    });
  },
);

linux("policy readiness requires the expected extension document", () => {
  withHarness((h) => {
    const result = broker(h, "open", {
      FAKE_NAVIGATION: accountUrl,
      FAKE_READY_DOCUMENT: "chrome-extension://other/ready.html",
    });
    assert.equal(result.ok, false);
    assert.deepEqual(
      h.calls().flatMap((c) => c.sent ?? []),
      [],
    );
  });
});

linux("policy readiness requires an enabled navigation ruleset", () => {
  withHarness((h) => {
    assert.equal(broker(h, "open", { FAKE_UNAVAILABLE: "1" }).ok, false);
    const ext = readdirSync(h.root).find((file) =>
      file.startsWith("navigation-"),
    );
    assert.ok(ext);
    const path = h.root + "/" + ext + "/manifest.json";
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.declarative_net_request.rule_resources[0].enabled = false;
    writeFileSync(path, JSON.stringify(manifest));
    assert.equal(broker(h, "open", { FAKE_NAVIGATION: accountUrl }).ok, false);
    assert.deepEqual(
      h.calls().flatMap((c) => c.sent ?? []),
      [],
    );
  });
});

linux(
  "an unavailable origin policy prevents opening the page",
  verifyPolicyUnavailable,
);

for (const action of ["open", "dblclick"]) {
  linux(
    "a protected " + action + " prevents cross-port navigation before commit",
    () => verifyBrokerRedirects(action),
  );
}

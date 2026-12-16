import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { readyWindow } from "./preview-guard.cjs";
import { partition } from "./preview-partition.cjs";

test("the original WebView and two Previews can refresh and clear sessions independently", () => {
  const original = partition("original");
  const first = partition("a".repeat(32));
  const second = partition("b".repeat(32));
  const jar = new Map([["theme", "dark"]]);
  const attributes = "; Path=/; HttpOnly; Secure; SameSite=Lax";
  const expiry = "; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0";
  function write(scope, value) {
    const tail = attributes + (value ? "" : expiry);
    const headers = {
      "set-cookie": [`wos-session=${value}${tail}`, "theme=dark; Path=/"],
    };
    scope.response(headers);
    const [session, theme] = headers["set-cookie"];
    assert.equal(theme, "theme=dark; Path=/");
    const name = session.split("=")[0];
    assert.equal(session, `${name}=${value}${tail}`);
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
  function read(scope) {
    const headers = {
      cookie: [...jar].map(([key, val]) => key + "=" + val).join("; "),
    };
    scope.request(headers);
    return headers.cookie;
  }
  write(original, "enrolled");
  assert.equal(jar.get("wos-session"), "enrolled");
  assert.equal(read(first), "theme=dark");
  write(first, "first");
  write(second, "second");
  write(first, "refreshed==");
  assert.equal(read(original), "theme=dark; wos-session=enrolled");
  assert.equal(read(first), "theme=dark; wos-session=refreshed==");
  assert.equal(read(second), "theme=dark; wos-session=second");
  write(second, "");
  assert.equal(read(second), "theme=dark");
  assert.equal(read(original), "theme=dark; wos-session=enrolled");
  write(original, "");
  assert.equal(read(first), "theme=dark; wos-session=refreshed==");
});

test("only the selected Preview receives its WorkOS cookies and cannot set another slot", () => {
  const slot = "c".repeat(32);
  const scope = partition(slot);
  for (const name of [
    "wos-session-v2",
    "workos-access-token",
    "wos-auth-verifier-xyz",
  ]) {
    const cookie = `${name}=fixture`;
    const response = { "set-cookie": [cookie] };
    scope.response(response);
    const [stored] = response["set-cookie"];
    const headers = { cookie: stored };
    scope.request(headers);
    assert.equal(headers.cookie, cookie);
    const other = { cookie: stored };
    partition("original").request(other);
    assert.equal(other.cookie, undefined);
    partition("d".repeat(32)).response(response);
    assert.equal(response["set-cookie"], undefined);
  }
  for (const invalid of [undefined, [slot], "original-other", ""]) {
    assert.throws(() => partition(invalid), /Invalid preview partition/);
  }
});

test("a verified neutral window needs no new Chrome window", () => {
  assert.equal(
    readyWindow((name, action) => {
      assert.equal(name, "QA-Neutral");
      assert.equal(action, "check");
      return "ready";
    }),
    "QA-Neutral",
  );
});

test("only a displaced neutral window permits preparing and rechecking the offline fallback", () => {
  function run(primary, secondary, prepared, final) {
    const steps = [];
    const window = readyWindow((name, action) => {
      steps.push([name, action]);
      if (name === "QA-Neutral") return primary;
      if (action === "prepare") return prepared;
      return steps.length === 2 ? secondary : final;
    });
    return { window, steps };
  }
  for (const state of ["missing", "changed", "unknown", "unsafe"]) {
    assert.deepEqual(run(state), {
      window: null,
      steps: [["QA-Neutral", "check"]],
    });
  }
  const checks = [
    ["QA-Neutral", "check"],
    ["QA-Focus", "check"],
  ];
  assert.deepEqual(run("behind", "ready"), {
    window: "QA-Focus",
    steps: checks,
  });
  assert.deepEqual(run("behind", "behind"), { window: null, steps: checks });
  const prepare = [...checks, ["QA-Focus", "prepare"]];
  assert.deepEqual(run("behind", "missing", "unknown"), {
    window: null,
    steps: prepare,
  });
  for (const status of ["ready", "behind", "unknown"]) {
    assert.deepEqual(run("behind", "missing", "prepared", status), {
      window: status === "ready" ? "QA-Focus" : null,
      steps: [...prepare, ["QA-Focus", "check"]],
    });
  }
});

test(
  "guest helpers must be trusted files and agree with their exit status",
  { skip: process.platform === "win32" },
  (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "preview-guard-")));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, "QA"));
    const neutral = join(home, "QA", "QA-Neutral");
    const guard = fileURLToPath(
      new URL("./preview-guard.cjs", import.meta.url),
    );
    function check() {
      return execFileSync(
        process.execPath,
        ["-e", "console.log(require(process.argv[1]).readyWindow())", guard],
        { env: { HOME: home }, encoding: "utf8" },
      ).trim();
    }
    const script = '#!/bin/sh\n[ "$1" = check ] || exit 2\necho ready\n';
    writeFileSync(neutral, script + "exit 1\n", { mode: 0o700 });
    assert.equal(check(), "null");
    writeFileSync(neutral, script);
    assert.equal(check(), "QA-Neutral");
    chmodSync(neutral, 0o720);
    assert.equal(check(), "null");
    rmSync(neutral);
    const target = join(home, "other");
    writeFileSync(target, script, { mode: 0o700 });
    symlinkSync(target, neutral);
    assert.equal(check(), "null");
  },
);

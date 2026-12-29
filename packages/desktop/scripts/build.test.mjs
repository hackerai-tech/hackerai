import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("Desktop builds select the requested frontend without rewriting the next build's input", (t) => {
  const root = mkdtempSync(join(tmpdir(), "desktop-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const desktop = fileURLToPath(new URL("../", import.meta.url));
  const config = JSON.parse(
    readFileSync(join(desktop, "src-tauri/tauri.conf.json"), "utf8"),
  );
  const script = join(root, "scripts/build.js");
  cpSync(join(desktop, "scripts/build.js"), script);
  cpSync(join(desktop, "src"), join(root, "src"), { recursive: true });
  const template = join(root, "src/index.html");
  const original = readFileSync(template, "utf8");
  const build = (url) => {
    execFileSync(process.execPath, [script], {
      cwd: root,
      env: { ...process.env, APP_URL: url },
      stdio: "pipe",
    });
    return readFileSync(
      join(root, "src-tauri", config.build.frontendDist, "index.html"),
      "utf8",
    );
  };

  assert.match(
    build("http://localhost:3000"),
    /const APP_URL = "http:\/\/localhost:3000\/"/,
  );
  assert.match(build(undefined), /const APP_URL = "https:\/\/hackerai\.co\/"/);
  assert.equal(readFileSync(template, "utf8"), original);
  assert.throws(() => build("file:///tmp/invalid"), /APP_URL must be/);
  writeFileSync(
    template,
    original.replace("__APP_URL__", '"https://hackerai.co"'),
  );
  assert.throws(() => build("http://localhost:3000"), /Expected exactly one/);
});

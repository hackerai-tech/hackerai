import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkTerminalOutput, outputCommand } from "./terminal-output.mjs";

const job = "1234567890abcdef12345678";
const posix = { skip: process.platform === "win32" };
function fixture(t) {
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "desktop-output-")),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const chat = join(directory, "chat-0123456789abcdef");
  mkdirSync(chat);
  const file = join(chat, "2026-01-01_12-30-00_001Z.txt");
  const started = Date.now() - 1000;
  const stdout = execFileSync("/bin/sh", ["-c", outputCommand(job)], {
    encoding: "utf8",
  });
  const check = (extra = {}) =>
    checkTerminalOutput({
      directory,
      file,
      job,
      started,
      count: stdout.length,
      ...extra,
    });
  return { file, stdout, check };
}

test(
  "stdout alone yields the full numbered artifact with either line ending",
  posix,
  (t) => {
    const { file, stdout, check } = fixture(t);
    assert.equal(stdout.length, 129000);
    assert.ok(
      stdout.startsWith("QA-00001 blue sky 1234567890abcdef12345678\n"),
    );
    assert.ok(stdout.endsWith("QA-03000 blue sky 1234567890abcdef12345678\n"));
    assert.equal(check().status, "no-file");
    for (const eol of ["LF", "CRLF"]) {
      const bytes = eol === "LF" ? stdout : stdout.replaceAll("\n", "\r\n");
      writeFileSync(file, bytes);
      assert.deepEqual(check({ count: bytes.length }), {
        status: "compared",
        size: bytes.length,
        lines: 3000,
        eol,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
  },
);

test(
  "a plausible notice cannot hide dropped, repeated or extra output",
  posix,
  (t) => {
    const { file, stdout, check } = fixture(t);
    for (const content of [
      stdout.slice(0, -43),
      stdout.replace("QA-01501", "QA-01500"),
      stdout + "extra\n",
    ]) {
      writeFileSync(file, content);
      assert.equal(check({ count: content.length }).status, "mismatch");
    }
    writeFileSync(file, stdout);
    assert.equal(check({ count: 129001 }).status, "mismatch");
    assert.equal(check({ job: "fedcba098765432112345678" }).status, "mismatch");
    assert.throws(() => outputCommand("not a job"), /job ID/);
  },
);

test(
  "reject stale files, paths outside the expected directory and links",
  posix,
  (t) => {
    const { file, stdout, check } = fixture(t);
    writeFileSync(file, stdout);
    assert.equal(check({ started: Date.now() + 10000 }).status, "unobserved");
    assert.equal(check({ directory: "/another-project" }).status, "unobserved");
    renameSync(file, file + ".original");
    symlinkSync(file + ".original", file);
    assert.equal(check().status, "unobserved");
    rmSync(file);
    linkSync(file + ".original", file);
    assert.equal(check().status, "unobserved");
  },
);

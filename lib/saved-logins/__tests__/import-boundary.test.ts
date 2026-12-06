import { describe, expect, it } from "@jest/globals";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Only the Trigger worker may hold SAVED_LOGIN_KEYS. The browser bundle
// (app/) and Convex (convex/) must never import the keyring or the crypto.
const ROOT = join(__dirname, "../../..");
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const IMPORT =
  /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["'][^"']*saved-logins\/[^"']*["']/;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory())
      return entry.name === "node_modules" ? [] : sourceFiles(path);
    return SOURCE.test(entry.name) ? [path] : [];
  });
}

describe("saved login key custody", () => {
  it("the import pattern matches each import form", () => {
    for (const line of [
      'import { x } from "@/lib/saved-logins/keyring";',
      "const c = require('../../lib/saved-logins/crypto');",
      'await import("../lib/saved-logins/keyring")',
    ]) {
      expect(IMPORT.test(line)).toBe(true);
    }
    expect(IMPORT.test('import { v } from "./savedLogins";')).toBe(false);
  });

  it.each(["app", "convex"])(
    "%s/ never imports lib/saved-logins",
    (directory) => {
      const files = sourceFiles(join(ROOT, directory));
      expect(files.length).toBeGreaterThan(10);
      const offenders = files
        .filter((file) => IMPORT.test(readFileSync(file, "utf8")))
        .map((file) => relative(ROOT, file));
      expect(offenders).toEqual([]);
    },
  );
});

import { describe, expect, it } from "@jest/globals";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Only the Trigger worker may hold SAVED_LOGIN_KEYS. The browser bundle
// (app/) may use lib/saved-logins/shared/ only, and Convex (convex/) imports
// nothing from lib/saved-logins. shared/ never reaches the keyring or crypto.
const ROOT = join(__dirname, "../../..");
const SHARED = join(ROOT, "lib/saved-logins/shared");
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const SPECIFIER = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory())
      return entry.name === "node_modules" ? [] : sourceFiles(path);
    return SOURCE.test(entry.name) ? [path] : [];
  });
}

const specifiers = (source: string) =>
  Array.from(source.matchAll(SPECIFIER), (match) => match[1]);
const savedLoginImports = (source: string) =>
  specifiers(source).filter((specifier) => specifier.includes("saved-logins/"));
const isShared = (specifier: string) =>
  /saved-logins\/shared(?:\/|$)/.test(specifier);

function offenders(directory: string, allowed: (specifier: string) => boolean) {
  const files = sourceFiles(join(ROOT, directory));
  expect(files.length).toBeGreaterThan(10);
  return files
    .filter((file) =>
      savedLoginImports(readFileSync(file, "utf8")).some(
        (specifier) => !allowed(specifier),
      ),
    )
    .map((file) => relative(ROOT, file));
}

describe("saved login key custody", () => {
  it("the import pattern finds each import form", () => {
    expect(
      savedLoginImports(
        [
          'import { x } from "@/lib/saved-logins/keyring";',
          "const c = require('../../lib/saved-logins/crypto');",
          'await import("../lib/saved-logins/keyring")',
          'import { v } from "./savedLogins";',
        ].join("\n"),
      ),
    ).toEqual([
      "@/lib/saved-logins/keyring",
      "../../lib/saved-logins/crypto",
      "../lib/saved-logins/keyring",
    ]);
    expect(isShared("@/lib/saved-logins/shared/policy")).toBe(true);
    expect(isShared("@/lib/saved-logins/sharedKeys")).toBe(false);
  });

  it("app/ imports only lib/saved-logins/shared/", () => {
    expect(offenders("app", isShared)).toEqual([]);
  });

  it("convex/ never imports lib/saved-logins", () => {
    expect(offenders("convex", () => false)).toEqual([]);
  });

  it("shared/ imports no other saved-logins module", () => {
    const bad = sourceFiles(SHARED)
      .filter((file) => !file.includes("__tests__"))
      .filter((file) =>
        specifiers(readFileSync(file, "utf8")).some(
          (specifier) =>
            /^\.\.(?:\/|$)/.test(specifier) ||
            (specifier.includes("saved-logins/") && !isShared(specifier)),
        ),
      )
      .map((file) => relative(ROOT, file));
    expect(bad).toEqual([]);
  });
});

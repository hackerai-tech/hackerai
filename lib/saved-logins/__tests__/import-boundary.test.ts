import { describe, expect, it } from "@jest/globals";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

// Only the Trigger worker may hold SAVED_LOGIN_KEYS. The browser bundle
// (app/) may use lib/saved-logins/shared/ only, and Convex (convex/) imports
// nothing from lib/saved-logins. shared/ never reaches the keyring or crypto.
const ROOT = join(__dirname, "../../..");
const LIB = join(ROOT, "lib/saved-logins");
const SHARED = join(LIB, "shared");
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
/**
 * The lib/saved-logins modules a file imports, resolved from its location and
 * written as "@/lib/saved-logins/<module>". Other folders named saved-logins
 * (UI components) are not key custody.
 */
const savedLoginImports = (file: string, source: string) =>
  specifiers(source).flatMap((specifier) => {
    const path = specifier.startsWith("@/")
      ? join(ROOT, specifier.slice(2))
      : specifier.startsWith(".")
        ? join(dirname(file), specifier)
        : null;
    return path && path.startsWith(LIB + sep)
      ? [`@/lib/saved-logins/${relative(LIB, path).split(sep).join("/")}`]
      : [];
  });
const isShared = (specifier: string) =>
  /saved-logins\/shared(?:\/|$)/.test(specifier);

function offenders(directory: string, allowed: (specifier: string) => boolean) {
  const files = sourceFiles(join(ROOT, directory));
  expect(files.length).toBeGreaterThan(10);
  return files
    .filter((file) =>
      savedLoginImports(file, readFileSync(file, "utf8")).some(
        (specifier) => !allowed(specifier),
      ),
    )
    .map((file) => relative(ROOT, file));
}

describe("saved login key custody", () => {
  it("the import pattern finds each import form", () => {
    expect(
      savedLoginImports(
        join(ROOT, "app/components/x.tsx"),
        [
          'import { x } from "@/lib/saved-logins/keyring";',
          "const c = require('../../lib/saved-logins/crypto');",
          'await import("../../lib/saved-logins/runtime")',
          'import { v } from "./savedLogins";',
          'import { P } from "@/app/components/saved-logins/SavedLoginPicker";',
          'import { F } from "./saved-logins/SaveLoginFields";',
        ].join("\n"),
      ),
    ).toEqual([
      "@/lib/saved-logins/keyring",
      "@/lib/saved-logins/crypto",
      "@/lib/saved-logins/runtime",
    ]);
    expect(
      savedLoginImports(
        join(ROOT, "lib/ai/tools/x.ts"),
        'import { SavedLoginRun } from "../../saved-logins/runtime";',
      ),
    ).toEqual(["@/lib/saved-logins/runtime"]);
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

  // The modules that read SAVED_LOGIN_KEYS or call the worker functions.
  const KEY_HOLDERS = /saved-logins\/(?:keyring|crypto|runtime)(?:\.ts)?$/;
  const WORKER_FUNCTIONS =
    /savedLogins\.(?:createForWorker|getForWorker|recordUseForWorker)/;
  const outsideWorker = () =>
    ["lib", "components", "hooks"]
      .flatMap((directory) => sourceFiles(join(ROOT, directory)))
      .filter(
        (file) =>
          !relative(ROOT, file).startsWith(join("lib", "saved-logins")) &&
          !file.includes("__tests__"),
      );

  it("only trigger/ and lib/saved-logins/ reach the keys", () => {
    expect(KEY_HOLDERS.test("@/lib/saved-logins/runtime")).toBe(true);
    expect(KEY_HOLDERS.test("@/lib/saved-logins/browser-state")).toBe(false);
    const bad = outsideWorker()
      .filter((file) =>
        savedLoginImports(file, readFileSync(file, "utf8")).some((specifier) =>
          KEY_HOLDERS.test(specifier),
        ),
      )
      .map((file) => relative(ROOT, file));
    expect(bad).toEqual([]);
  });

  it("only trigger/ and lib/saved-logins/ call the saved login worker functions", () => {
    const bad = [...outsideWorker(), ...sourceFiles(join(ROOT, "app"))]
      .filter((file) => WORKER_FUNCTIONS.test(readFileSync(file, "utf8")))
      .map((file) => relative(ROOT, file));
    expect(bad).toEqual([]);
  });
});

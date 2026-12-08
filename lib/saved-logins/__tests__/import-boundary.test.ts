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
const SPECIFIER =
  /(?:from\s*|import\s*\(\s*|import\s+|require\s*\(\s*)["']([^"']+)["']/g;
// A specifier that leaves shared/ for a sibling module.
const PARENT = /^\.\.(?:\/|$)/;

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
          'import "@/lib/saved-logins/browser-state";',
          'export { k } from "@/lib/saved-logins/keyring";',
          'import { v } from "./savedLogins";',
          'import { P } from "@/app/components/saved-logins/SavedLoginPicker";',
          'import { F } from "./saved-logins/SaveLoginFields";',
        ].join("\n"),
      ),
    ).toEqual([
      "@/lib/saved-logins/keyring",
      "@/lib/saved-logins/crypto",
      "@/lib/saved-logins/runtime",
      "@/lib/saved-logins/browser-state",
      "@/lib/saved-logins/keyring",
    ]);
    expect(
      savedLoginImports(
        join(ROOT, "lib/ai/tools/x.ts"),
        'import { SavedLoginRun } from "../../saved-logins/runtime";',
      ),
    ).toEqual(["@/lib/saved-logins/runtime"]);
    expect(isShared("@/lib/saved-logins/shared/policy")).toBe(true);
    expect(isShared("@/lib/saved-logins/sharedKeys")).toBe(false);
    expect(PARENT.test("../crypto")).toBe(true);
    expect(PARENT.test("..")).toBe(true);
    expect(PARENT.test("./redactor")).toBe(false);
    expect(PARENT.test("..foo")).toBe(false);
  });

  it("no guard pattern in this file contains a control character", () => {
    const self = readFileSync(__filename, "utf8");
    // Escapes such as \b are fine; a raw byte silently changes the pattern.
    expect(self).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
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
            PARENT.test(specifier) ||
            (specifier.includes("saved-logins/") && !isShared(specifier)),
        ),
      )
      .map((file) => relative(ROOT, file));
    expect(bad).toEqual([]);
  });

  // The modules that read SAVED_LOGIN_KEYS or call the worker functions.
  const KEY_HOLDERS = /saved-logins\/(?:keyring|crypto|runtime)(?:\.ts)?$/;
  const WORKER_FUNCTIONS =
    /\bsavedLogins\.(?:createForWorker|getForWorker|recordUseForWorker)\b/;
  const workerCallers = (files: { path: string; source: string }[]) =>
    files
      .filter(({ source }) => WORKER_FUNCTIONS.test(source))
      .map(({ path }) => path);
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

  it("the worker function pattern finds a real call and nothing else", () => {
    const runtime = readFileSync(join(LIB, "runtime.ts"), "utf8");
    expect(workerCallers([{ path: "runtime", source: runtime }])).toEqual([
      "runtime",
    ]);
    for (const call of [
      "convex.query(api.savedLogins.getForWorker, args)",
      "api.savedLogins.createForWorker,",
      "mutation(api.savedLogins.recordUseForWorker)",
    ])
      expect(WORKER_FUNCTIONS.test(call)).toBe(true);
    for (const other of [
      "api.savedLogins.getForWorkerCache",
      "api.mySavedLogins.getForWorker",
      "api.savedLogins.listForUser",
    ])
      expect(WORKER_FUNCTIONS.test(other)).toBe(false);
  });

  it("only trigger/ and lib/saved-logins/ call the saved login worker functions", () => {
    const files = [...outsideWorker(), ...sourceFiles(join(ROOT, "app"))].map(
      (file) => ({
        path: relative(ROOT, file),
        source: readFileSync(file, "utf8"),
      }),
    );
    expect(files.length).toBeGreaterThan(10);
    expect(workerCallers(files)).toEqual([]);
    // An unauthorized caller added anywhere in that set is reported.
    const intruder = {
      path: join("app", "components", "Intruder.tsx"),
      source: "useQuery(api.savedLogins.getForWorker, {});",
    };
    expect(workerCallers([...files, intruder])).toEqual([intruder.path]);
  });
});

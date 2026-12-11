import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nativeCompiler = resolve(
  dirname(require.resolve("typescript-build/package.json")),
  "bin/tsc",
);

const projects = ["tsconfig.json", "packages/local/tsconfig.json"];

for (const project of projects) {
  const result = spawnSync(
    process.execPath,
    [nativeCompiler, "--project", project, "--noEmit"],
    { cwd: root, stdio: "inherit" },
  );
  if (result.error) console.error(result.error.message);
  if (result.error || result.signal || result.status !== 0) {
    process.exit(result.status || 1);
  }
}

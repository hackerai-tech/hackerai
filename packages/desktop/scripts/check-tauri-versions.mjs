// Tauri requires each npm package and its Rust crate to share major.minor.
// `tauri build` checks this through `pnpm list`, which cannot see packages that
// setup-desktop-tools installs outside the workspace, so CI checks it here.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const desktop = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(join(desktop, path), "utf8");
const minor = (version) => version.split(".", 2).join(".");

const cargoLock = read("src-tauri/Cargo.lock");
const { dependencies } = JSON.parse(read("package.json"));

for (const name of Object.keys(dependencies)) {
  if (!name.startsWith("@tauri-apps/")) continue;
  const crate = name
    .replace("@tauri-apps/api", "tauri")
    .replace("@tauri-apps/plugin-", "tauri-plugin-");
  const { version } = JSON.parse(read(`node_modules/${name}/package.json`));
  const locked = cargoLock.match(
    new RegExp(`name = "${crate}"\\r?\\nversion = "([^"]+)"`),
  )?.[1];
  if (locked && minor(locked) === minor(version)) continue;
  console.error(
    `${name} ${version} does not match ${crate} ${locked ?? "(missing)"}`,
  );
  process.exitCode = 1;
}

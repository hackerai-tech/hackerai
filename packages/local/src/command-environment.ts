const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Environment for a spawned command.
 *
 * Values are given to the process directly. Putting them in `export` or
 * `set` lets the shell parse newlines, `$`, backticks and, on cmd.exe, a
 * trailing backslash before the closing quote.
 * Returns undefined when nothing is added so the child keeps Node's default
 * environment.
 *
 * On Windows, two keys that differ only by case make spawn keep the one that
 * comes first in lexicographic order and drop the override. A child reading
 * `TEMP` would then see the inherited value instead of `Temp`.
 */
export function commandProcessEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string> | undefined,
  identityHome: string | undefined,
): NodeJS.ProcessEnv | undefined {
  if (!extra && identityHome === undefined) return undefined;

  const env: NodeJS.ProcessEnv = { ...base };
  if (identityHome !== undefined) assignEnv(env, "HOME", identityHome);
  if (!extra) return env;

  for (const [key, value] of Object.entries(extra)) {
    if (!ENV_NAME.test(key)) {
      throw new Error("Invalid environment variable name");
    }
    if (value.includes("\0")) {
      throw new Error("Invalid environment variable value");
    }
    assignEnv(env, key, value);
  }
  return env;
}

function assignEnv(env: NodeJS.ProcessEnv, key: string, value: string): void {
  if (process.platform === "win32") {
    const folded = key.toLowerCase();
    for (const existing of Object.keys(env)) {
      if (existing.toLowerCase() === folded) delete env[existing];
    }
  }
  env[key] = value;
}

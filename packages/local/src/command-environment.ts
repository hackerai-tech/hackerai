const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Environment for a spawned command.
 *
 * Values are given to the process directly. Putting them in `export` or
 * `set` lets the shell parse newlines, `$`, backticks and, on cmd.exe, a
 * trailing backslash before the closing quote.
 * Returns undefined when nothing changes so the child keeps Node's default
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
  const dropNpmPrefix = hasLauncherNpmPrefix(base);
  if (!extra && identityHome === undefined && !dropNpmPrefix) return undefined;

  const env: NodeJS.ProcessEnv = { ...base };
  if (dropNpmPrefix) delete env.npm_config_prefix;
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

/**
 * `npx` exports the prefix of the Node that started this connector. Passed on
 * to a command, it makes nvm refuse to switch versions, or sends global
 * installs to that Node. Any other prefix is the user's own and is kept.
 */
function hasLauncherNpmPrefix(base: NodeJS.ProcessEnv): boolean {
  // Homebrew runs Node from <prefix>/Cellar/<formula>/<version>/bin/node.
  const launcherPrefix = base.npm_node_execpath?.replace(
    /(?:\/Cellar\/[^/]+\/[^/]+)?\/bin\/node$/,
    "",
  );
  return !!launcherPrefix && base.npm_config_prefix === launcherPrefix;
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

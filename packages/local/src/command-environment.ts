const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Environment for a spawned command.
 *
 * Values are given to the process directly. Putting them in `export` or
 * `set` lets the shell parse newlines, `$`, backticks and, on cmd.exe, a
 * trailing backslash before the closing quote.
 * Returns undefined when nothing is added so the child keeps Node's default
 * environment.
 */
export function commandProcessEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string> | undefined,
  identityHome: string | undefined,
): NodeJS.ProcessEnv | undefined {
  if (!extra && identityHome === undefined) return undefined;

  const env: NodeJS.ProcessEnv = { ...base };
  if (identityHome !== undefined) env.HOME = identityHome;
  if (!extra) return env;

  for (const [key, value] of Object.entries(extra)) {
    if (!ENV_NAME.test(key)) {
      throw new Error("Invalid environment variable name");
    }
    if (value.includes("\0")) {
      throw new Error("Invalid environment variable value");
    }
    env[key] = value;
  }
  return env;
}

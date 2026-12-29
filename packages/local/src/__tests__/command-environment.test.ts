import { commandProcessEnv } from "../command-environment";

describe("commandProcessEnv", () => {
  it("returns undefined when the command adds nothing", () => {
    expect(commandProcessEnv({ PATH: "/bin" }, undefined, undefined)).toBe(
      undefined,
    );
  });

  it("keeps an isolated home and lets the command replace a variable literally", () => {
    const env = commandProcessEnv(
      { PATH: "/bin" },
      { HOME: "/tmp/request", TOKEN: "a\nb" },
      "/home/isolated",
    );
    expect(env).toMatchObject({
      PATH: "/bin",
      HOME: "/tmp/request",
      TOKEN: "a\nb",
    });
  });

  it("replaces the existing Windows spelling and keeps distinct Unix names", () => {
    const env = commandProcessEnv(
      { TEMP: "C:\\old", PATH: "inherited" },
      { Temp: "C:\\chosen" },
      undefined,
    );

    expect(env).toEqual(
      process.platform === "win32"
        ? { PATH: "inherited", Temp: "C:\\chosen" }
        : { TEMP: "C:\\old", PATH: "inherited", Temp: "C:\\chosen" },
    );
  });

  it("replaces the existing Windows spelling of the isolated home", () => {
    const env = commandProcessEnv(
      { Home: "/old", PATH: "inherited" },
      undefined,
      "/isolated",
    );

    expect(env).toEqual(
      process.platform === "win32"
        ? { PATH: "inherited", HOME: "/isolated" }
        : { Home: "/old", PATH: "inherited", HOME: "/isolated" },
    );
  });

  it.each([
    [
      "nvm",
      "/home/user/.nvm/versions/node/v22.23.4/bin/node",
      "/home/user/.nvm/versions/node/v22.23.4",
    ],
    [
      "Homebrew",
      "/opt/homebrew/Cellar/node/26.15.1_2/bin/node",
      "/opt/homebrew",
    ],
  ])(
    "drops the npm prefix of the %s Node that npx started the connector with",
    (_name, execPath, prefix) => {
      const base = {
        PATH: "/bin",
        npm_node_execpath: execPath,
        npm_config_prefix: prefix,
      };
      const cleaned = { PATH: "/bin", npm_node_execpath: execPath };

      expect(commandProcessEnv(base, undefined, undefined)).toEqual(cleaned);
      expect(commandProcessEnv(base, { TOKEN: "a" }, undefined)).toEqual({
        ...cleaned,
        TOKEN: "a",
      });
      expect(base.npm_config_prefix).toBe(prefix);
    },
  );

  it("keeps an npm prefix the user or the command chose", () => {
    const base = {
      npm_node_execpath: "/opt/node/bin/node",
      npm_config_prefix: "/home/user/global",
    };
    expect(commandProcessEnv(base, undefined, undefined)).toBeUndefined();
    expect(
      commandProcessEnv(
        { ...base, npm_config_prefix: "/opt/node" },
        { npm_config_prefix: "/opt/node" },
        undefined,
      ),
    ).toMatchObject({ npm_config_prefix: "/opt/node" });
  });

  it("rejects a name or a NUL value without echoing the value", () => {
    expect(() =>
      commandProcessEnv({}, { "BAD NAME": "secret" }, undefined),
    ).toThrow("Invalid environment variable name");
    expect(() =>
      commandProcessEnv({}, { TOKEN: "se\0cret" }, undefined),
    ).toThrow(/^Invalid environment variable value$/);
  });
});

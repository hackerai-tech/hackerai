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

  it("rejects a name or a NUL value without echoing the value", () => {
    expect(() =>
      commandProcessEnv({}, { "BAD NAME": "secret" }, undefined),
    ).toThrow("Invalid environment variable name");
    expect(() =>
      commandProcessEnv({}, { TOKEN: "se\0cret" }, undefined),
    ).toThrow(/^Invalid environment variable value$/);
  });
});

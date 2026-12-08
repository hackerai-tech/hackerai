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

  it("rejects a name or a NUL value without echoing the value", () => {
    expect(() =>
      commandProcessEnv({}, { "BAD NAME": "secret" }, undefined),
    ).toThrow("Invalid environment variable name");
    expect(() =>
      commandProcessEnv({}, { TOKEN: "se\0cret" }, undefined),
    ).toThrow(/^Invalid environment variable value$/);
  });
});

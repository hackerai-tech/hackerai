/** @jest-environment node */

// Runs the real default shell. A value with a newline, `$`, a backtick and a
// trailing backslash used to be interpolated into `export` or `set`, so the
// shell either failed to parse or expanded the value.

jest.mock("convex/browser", () => ({
  ConvexHttpClient: jest.fn().mockImplementation(() => ({
    mutation: jest.fn().mockResolvedValue(null),
  })),
}));

jest.mock("../process-runner", () => ({
  ProcessRunner: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    stopAll: jest.fn(),
  })),
  isPtyAvailable: () => true,
}));

import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { LocalSandboxClient } from "../index";
import { findGitBash } from "../utils";

const TOKEN = "A & B's $HOME `id` \"quote\"\\\nsecond line";

type PublishedMessage = { type: string; exitCode?: number; message?: string };

function createClient() {
  const client = new LocalSandboxClient({
    convexUrl: "http://127.0.0.1:3210",
    token: "test-token",
    name: "test",
  });
  const published: PublishedMessage[] = [];
  const privateClient = client as unknown as {
    handleCommand: (message: Record<string, unknown>) => Promise<void>;
    publishToChannel: (message: PublishedMessage) => Promise<void>;
  };
  privateClient.publishToChannel = async (message) => {
    published.push(message);
  };
  return { privateClient, published };
}

function writeTokenCommand(): string {
  // cmd.exe does not treat single quotes as quoting. Git Bash and /bin/bash do.
  if (process.platform === "win32" && !findGitBash()) {
    return `node -e "require('fs').writeFileSync('token.txt', process.env.HACKERAI_TOKEN || '')"`;
  }
  return `node -e 'require("fs").writeFileSync("token.txt", process.env.HACKERAI_TOKEN ?? "")'`;
}

describe("LocalSandboxClient command environment", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hackerai-env-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("gives the process the literal value without a shell parsing it", async () => {
    const { privateClient, published } = createClient();

    await privateClient.handleCommand({
      type: "command",
      commandId: "env-test",
      command: writeTokenCommand(),
      cwd: root,
      env: { HACKERAI_TOKEN: TOKEN },
      timeout: 15_000,
      displayName: "",
      targetConnectionId: "connection-1",
    });

    expect(published).toContainEqual({
      type: "exit",
      commandId: "env-test",
      exitCode: 0,
    });
    expect(readFileSync(join(root, "token.txt"), "utf8")).toBe(TOKEN);
  });

  it("reports an invalid variable name and does not run the command", async () => {
    const { privateClient, published } = createClient();

    await privateClient.handleCommand({
      type: "command",
      commandId: "env-test",
      command: writeTokenCommand(),
      cwd: root,
      env: { "BAD NAME": "secret" },
      timeout: 15_000,
      displayName: "",
      targetConnectionId: "connection-1",
    });

    expect(published).toEqual([
      {
        type: "error",
        commandId: "env-test",
        message: "Invalid environment variable name",
      },
    ]);
    expect(() => readFileSync(join(root, "token.txt"), "utf8")).toThrow();
  });
});

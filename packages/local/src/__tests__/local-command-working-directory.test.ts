/** @jest-environment node */

// Runs the real default shell: a regression back to a `cd "<cwd>"` prefix is
// a Bash parse error for these paths, which a mocked spawn would not show.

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

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { LocalSandboxClient } from "../index";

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
  const run = (cwd: string, command: string, background = false) =>
    privateClient.handleCommand({
      type: "command",
      commandId: "cwd-test",
      command,
      cwd,
      timeout: 10_000,
      background,
      displayName: "",
      targetConnectionId: "connection-1",
    });
  return { run, published };
}

describe("LocalSandboxClient working directory", () => {
  let root: string;
  let directory: string;
  let requestedCwd: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hackerai-cwd-"));
    // POSIX allows a literal trailing backslash in a name; on Windows the
    // same request is a path that ends in its separator.
    const name =
      process.platform === "win32"
        ? "A & B's files"
        : "A & B's $HOME `id` files\\";
    directory = join(root, name);
    mkdirSync(directory);
    requestedCwd = process.platform === "win32" ? `${directory}\\` : directory;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("runs a command in a directory whose path a shell would misparse", async () => {
    const { run, published } = createClient();

    await run(requestedCwd, "echo ok> result.txt");

    expect(published).toContainEqual({
      type: "exit",
      commandId: "cwd-test",
      exitCode: 0,
    });
    expect(existsSync(join(directory, "result.txt"))).toBe(true);
  });

  it("starts a background command in the requested directory", async () => {
    const { run } = createClient();

    await run(requestedCwd, "echo ok> background.txt", true);

    const target = join(directory, "background.txt");
    const deadline = Date.now() + 5_000;
    while (!existsSync(target) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(existsSync(target)).toBe(true);
  });

  it("names a missing directory and does not run the command elsewhere", async () => {
    const { run, published } = createClient();
    const missing = join(root, "missing");

    await run(missing, "echo ran> stray.txt");

    expect(published).toEqual([
      {
        type: "error",
        commandId: "cwd-test",
        message: `Working directory not found: ${missing}`,
      },
    ]);
    expect(existsSync(join(process.cwd(), "stray.txt"))).toBe(false);
  });
});

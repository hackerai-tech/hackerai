import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { preparePrivateArtifactStorage } from "@/packages/local/src/private-artifact-hardening";
import {
  fragmentCentrifugoMessage,
  isCentrifugoTransportFragment,
} from "@/packages/local/src/centrifugo-transport";
import {
  classifyPersistenceFailure,
  checkpointCommandContext,
} from "../persistence-failure";
import {
  readOwnerOnlyPosixFile,
  writeOwnerOnlyPosixFile,
} from "../owner-only-posix-file";

const runShell = (
  command: string,
  stdin?: string | Buffer,
): Promise<{ stdout: string; stderr: string; exitCode: number }> =>
  new Promise((resolve, reject) => {
    const child = spawn("/bin/bash", ["-c", `umask 022\n${command}`], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (exitCode) =>
      resolve({
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
        exitCode: exitCode ?? 1,
      }),
    );
    child.stdin.end(stdin);
  });

const mode = async (target: string): Promise<number> =>
  (await stat(target)).mode & 0o777;

describe("owner-only POSIX terminal artifacts", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  const fixture = () => {
    const root = path.posix.join(
      "/tmp",
      `hackerai-private-artifacts-${crypto.randomUUID()}`,
    );
    const directory = path.posix.join(root, "scope");
    const filePath = path.posix.join(directory, "record.json");
    roots.push(root);
    const commands = {
      run: jest.fn(
        async (command: string, opts?: { stdin?: string | Buffer }) =>
          runShell(command, opts?.stdin),
      ),
    };
    const sandbox = {
      sandboxKind: "centrifugo",
      supportsCommandStdin: () => true,
      supportsNativeFileRelay: () => false,
      isWindows: () => false,
      commands,
    } as any;
    return { root, directory, filePath, sandbox, commands };
  };

  it("reports failed current-client storage preparation without suggesting an upgrade", async () => {
    const base = await mkdtemp(
      path.join(os.tmpdir(), "hackerai-storage-readiness-"),
    );
    roots.push(base);
    const storageRoot = path.join(base, "records");
    const outside = path.join(base, "outside");
    await mkdir(outside, { mode: 0o755 });
    const initialMode = await mode(outside);
    await symlink(outside, storageRoot);
    await symlink(outside, `${storageRoot}-uid-${process.getuid!()}`);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const storage = await preparePrivateArtifactStorage([storageRoot]);
      expect(storage.ready).toBe(false);
      const { root, directory, filePath, sandbox, commands } = fixture();
      sandbox.supportsCommandStdin = () => storage.ready;
      sandbox.getConnectionInfo = () => ({
        capabilities: { commandStdin: storage.ready },
      });
      const error = await writeOwnerOnlyPosixFile(
        sandbox,
        root,
        directory,
        filePath,
        "private output",
      ).then(
        () => undefined,
        (failure: unknown) => failure,
      );

      expect(classifyPersistenceFailure(error)).toBe(
        "private_storage_unavailable",
      );
      expect(error).toEqual(
        expect.objectContaining({
          message: expect.stringContaining("startup storage diagnostics"),
        }),
      );
      expect(commands.run).not.toHaveBeenCalled();
      expect(await mode(outside)).toBe(initialMode);
      await expect(stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["prepare", "append", "commit"])(
    "retains the fixed %s phase when the private write command fails",
    async (phase) => {
      const { root, directory, filePath, sandbox, commands } = fixture();
      let failures = 0;
      commands.run.mockImplementation(async (command, opts) => {
        const selected =
          phase === "prepare"
            ? commands.run.mock.calls.length === 1
            : phase === "append"
              ? opts?.stdin !== undefined
              : command.includes("mv -f");
        if (selected) {
          failures++;
          return {
            stdout: "PRIVATE_STDOUT",
            stderr: "PRIVATE_STDERR",
            exitCode: 1,
          };
        }
        return runShell(command, opts?.stdin);
      });
      const error = await writeOwnerOnlyPosixFile(
        sandbox,
        root,
        directory,
        filePath,
        "PRIVATE_PAYLOAD",
      ).catch((failure: unknown) => failure);
      expect(checkpointCommandContext(error)).toMatchObject({
        command_stage: "private_artifact",
        command_exit_code: 1,
        command_exit_code_shape: "exit_status",
        private_artifact_write_phase: phase,
      });
      expect(failures).toBe(1);
      expect(JSON.stringify(error)).not.toContain("PRIVATE_");
      await expect(stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each([false, true])(
    "preserves a real prepare chmod exit even when diagnostic stderr is closed=%s",
    async (closedStderr) => {
      const { root, directory, filePath, sandbox, commands } = fixture();
      commands.run.mockImplementation(async (command, opts) =>
        runShell(
          `${closedStderr ? "exec 2>&-\n" : ""}chmod() { return 17; }\n${command}`,
          opts?.stdin,
        ),
      );
      const error = await writeOwnerOnlyPosixFile(
        sandbox,
        root,
        directory,
        filePath,
        "PRIVATE_PAYLOAD",
      ).catch((failure: unknown) => failure);
      expect(checkpointCommandContext(error)).toMatchObject({
        command_stage: "private_artifact",
        command_exit_code: 17,
        private_artifact_write_phase: "prepare",
      });
      if (closedStderr)
        expect(checkpointCommandContext(error)).not.toHaveProperty(
          "private_artifact_prepare_step",
        );
      else
        expect(checkpointCommandContext(error)).toHaveProperty(
          "private_artifact_prepare_step",
          "root_chmod",
        );
      expect(commands.run).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(error)).not.toMatch(
        /PRIVATE|hackerai-private-artifacts/,
      );
      await expect(stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each(["append", "commit"])(
    "verifies a completed %s after a lost reply without replaying it",
    async (stage) => {
      const { root, directory, filePath, sandbox, commands } = fixture();
      const content = "lost-reply payload\n".repeat(4000);
      let faulted = false;
      commands.run.mockImplementation(async (command, opts) => {
        const result = await runShell(command, opts?.stdin);
        if (
          !faulted &&
          (stage === "append"
            ? opts?.stdin !== undefined
            : command.includes("mv -f"))
        ) {
          faulted = true;
          throw new Error("Local command timed out after lost reply");
        }
        return result;
      });
      await writeOwnerOnlyPosixFile(
        sandbox,
        root,
        directory,
        filePath,
        content,
      );
      expect(faulted).toBe(true);
      expect(await readFile(filePath, "utf8")).toBe(content);
      expect(
        commands.run.mock.calls.filter(
          ([, options]) => options?.stdin !== undefined,
        ),
      ).toHaveLength(Math.ceil(Buffer.byteLength(content) / (16 * 1024)));
      expect(
        commands.run.mock.calls.filter(([command]) =>
          command.includes("mv -f"),
        ),
      ).toHaveLength(1);
    },
  );

  it("does not accept a partial append as recovered", async () => {
    const { root, directory, filePath, sandbox, commands } = fixture();
    commands.run.mockImplementation(async (command, opts) => {
      if (opts?.stdin !== undefined) {
        await runShell(command, Buffer.from(opts.stdin).subarray(0, 4));
        throw new Error("Local command timed out after partial write");
      }
      return runShell(command);
    });
    await expect(
      writeOwnerOnlyPosixFile(
        sandbox,
        root,
        directory,
        filePath,
        "complete payload",
      ),
    ).rejects.toThrow("timed out");
    await expect(stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      commands.run.mock.calls.filter(
        ([, options]) => options?.stdin !== undefined,
      ),
    ).toHaveLength(1);
  });

  it("writes content through stdin with owner-only permissions", async () => {
    const { root, directory, filePath, sandbox, commands } = fixture();
    const content = "secret $(touch /tmp/not-executed) ' \" ;\nsecond line";
    await mkdir(root, { mode: 0o700 });

    await writeOwnerOnlyPosixFile(sandbox, root, directory, filePath, content);

    expect(await readFile(filePath, "utf8")).toBe(content);
    expect(await mode(root)).toBe(0o700);
    expect(await mode(directory)).toBe(0o700);
    expect(await mode(filePath)).toBe(0o600);
    expect(
      commands.run.mock.calls.map(([command]) => command).join("\n"),
    ).not.toContain(content);
    expect(commands.run.mock.calls.some(([, opts]) => opts?.stdin)).toBe(true);
  });

  it("tightens legacy permissions when reading an existing artifact", async () => {
    const { root, directory, filePath, sandbox } = fixture();
    await mkdir(directory, { recursive: true, mode: 0o755 });
    await writeFile(filePath, "legacy evidence", { mode: 0o644 });
    await Promise.all([
      import("node:fs/promises").then(({ chmod }) => chmod(root, 0o755)),
      import("node:fs/promises").then(({ chmod }) => chmod(directory, 0o755)),
      import("node:fs/promises").then(({ chmod }) => chmod(filePath, 0o644)),
    ]);

    await expect(
      readOwnerOnlyPosixFile(sandbox, root, directory, filePath, 100),
    ).resolves.toBe("legacy evidence");
    expect(await mode(root)).toBe(0o700);
    expect(await mode(directory)).toBe(0o700);
    expect(await mode(filePath)).toBe(0o600);
  });

  it("rejects symlink targets without changing the linked file", async () => {
    const { root, directory, filePath, sandbox } = fixture();
    const outside = `${root}-outside`;
    roots.push(outside);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(outside, "do not overwrite", { mode: 0o600 });
    await symlink(outside, filePath);

    await expect(
      writeOwnerOnlyPosixFile(
        sandbox,
        root,
        directory,
        filePath,
        "private evidence",
      ),
    ).rejects.toThrow("operation failed");
    expect(await readFile(outside, "utf8")).toBe("do not overwrite");
  });

  it("keeps every stdin chunk under the direct Centrifugo message ceiling with zero double-base64", async () => {
    const { root, directory, filePath, sandbox, commands } = fixture();
    const payload = Buffer.alloc(64 * 1024, 0x61);

    await writeOwnerOnlyPosixFile(sandbox, root, directory, filePath, payload);

    const stdinCalls = commands.run.mock.calls.filter(
      ([, options]) => options?.stdin !== undefined,
    );
    expect(stdinCalls.length).toBe(4);

    let totalDirectWireBytes = 0;
    for (const [command, options] of stdinCalls) {
      const stdinBuf = Buffer.isBuffer(options.stdin)
        ? options.stdin
        : Buffer.from(options.stdin, "utf8");
      const commandMessage: Record<string, unknown> = {
        type: "command",
        commandId: "00000000-0000-4000-8000-000000000001",
        command,
        cwd: "/home/user/workspace",
        timeout: 30_000,
        displayName: "",
        stdin: stdinBuf.toString("base64"),
        stdinEncoding: "base64",
        chatId: "chat-1234567890",
        triggerRunId: "run-1234567890",
        targetConnectionId: "conn-1234567890",
        outputProtocol: "ack-v1",
        operationChannel: true,
      };
      const fragments = fragmentCentrifugoMessage(commandMessage);
      expect(fragments).toHaveLength(1);
      expect(isCentrifugoTransportFragment(fragments[0])).toBe(false);
      const wireBytes = Buffer.byteLength(JSON.stringify(fragments[0]), "utf8");
      expect(wireBytes).toBeLessThanOrEqual(32 * 1024);
      totalDirectWireBytes += wireBytes;
    }

    // Compare against the legacy 512 KiB single-chunk double-base64 path.
    const legacyFragments = fragmentCentrifugoMessage({
      type: "command",
      commandId: "00000000-0000-4000-8000-000000000001",
      command: stdinCalls[0][0],
      cwd: "/home/user/workspace",
      timeout: 30_000,
      displayName: "",
      stdin: payload.toString("base64"),
      stdinEncoding: "base64",
      chatId: "chat-1234567890",
      triggerRunId: "run-1234567890",
      targetConnectionId: "conn-1234567890",
      outputProtocol: "ack-v1",
      operationChannel: true,
    });
    expect(legacyFragments.length).toBeGreaterThan(1);
    expect(isCentrifugoTransportFragment(legacyFragments[0])).toBe(true);
    const legacyWireBytes = legacyFragments.reduce(
      (sum, frag) => sum + Buffer.byteLength(JSON.stringify(frag), "utf8"),
      0,
    );
    expect(totalDirectWireBytes).toBeLessThan(legacyWireBytes * 0.8);
    expect(await readFile(filePath)).toEqual(payload);
  });
});

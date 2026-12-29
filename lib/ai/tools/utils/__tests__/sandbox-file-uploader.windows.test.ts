jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/convex/s3Utils", () => ({ generateS3UploadUrl: jest.fn() }));
jest.mock("@/lib/db/convex-client", () => ({ getConvexClient: jest.fn() }));

import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { generateS3UploadUrl } from "@/convex/s3Utils";
import { getConvexClient } from "@/lib/db/convex-client";
import {
  buildShellSpawn,
  findGitBash,
  windowsSystemExecutable,
} from "@/packages/local/src/utils";
import { CentrifugoSandbox } from "../centrifugo-sandbox";
import { uploadSandboxFileToConvex } from "../sandbox-file-uploader";

// The dedicated Windows CI job executes the real command interpreter; a mocked
// stdout cannot catch SETLOCAL being ineffective outside a batch file.
const windowsDescribe = process.platform === "win32" ? describe : describe.skip;

windowsDescribe("Windows generated-file metadata command", () => {
  let directory: string;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  const uploadUrl = jest.mocked(generateS3UploadUrl);
  const convexClient = jest.mocked(getConvexClient);

  function runCommand(
    command: string,
    envVars: Record<string, string> = {},
    delayedExpansion = false,
  ) {
    // Match the cmd.exe relay contract: env assignments precede the command in
    // the same /C invocation. Use the production shell argument/quoting helper.
    const assignments = Object.entries(envVars)
      .map(
        ([key, value]) =>
          `set "${key}=${value.replace(/%/g, "%%").replace(/"/g, '""')}"`,
      )
      .join(" && ");
    const fullCommand = assignments ? `${assignments} && ${command}` : command;
    const spec = buildShellSpawn("cmd.exe", "/C", fullCommand);
    const result = spawnSync(
      "cmd.exe",
      ["/d", delayedExpansion ? "/v:on" : "/v:off", ...spec.args],
      {
        ...spec.options,
        encoding: "utf8",
        timeout: 5_000,
        cwd: directory,
      },
    );
    if (result.error) throw result.error;
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      exitCode: result.status ?? -1,
    };
  }

  function sandbox(delayedExpansion = false) {
    return {
      sandboxKind: "centrifugo" as const,
      isWindows: () => true,
      detectShell: async () => "cmd",
      supportsNativeFileRelay: () => false,
      commands: {
        run: jest.fn(
          async (
            command: string,
            options?: { envVars?: Record<string, string> },
          ) => runCommand(command, options?.envVars, delayedExpansion),
        ),
      },
      files: { uploadToUrl: jest.fn(async () => undefined) },
    };
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "hackerai-metadata-"));
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    process.env.NEXT_PUBLIC_CONVEX_URL = "https://fixture.convex.cloud";
    process.env.CONVEX_SERVICE_ROLE_KEY = "owned-fixture-service-key";
    uploadUrl.mockResolvedValue({
      uploadUrl: "https://fixture.invalid/upload",
      s3Key: "owned-fixture",
      storageLocation: { region: "us-west-2", bucket: "owned-fixture" },
    });
    convexClient.mockReturnValue({
      action: jest.fn(async () => ({
        url: "https://fixture.invalid/download",
        fileId: "fixture",
        tokens: 0,
      })),
    } as any);
  });

  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  });

  const gitBash = process.platform === "win32" ? findGitBash() : null;
  const persistenceShells = [
    ["cmd", windowsSystemExecutable("cmd.exe")],
    ...(gitBash
      ? [
          ["git-bash", gitBash],
          ["git-bash minimal PATH", gitBash],
          ["git-bash legacy platform", gitBash],
        ]
      : []),
  ];
  test.each(persistenceShells)(
    "persists large UTF-8 output through real %s commands",
    async (kind, shell) => {
      const legacyPlatform = kind === "git-bash legacy platform";
      const probe = legacyPlatform
        ? spawnSync(shell!, ["-c", "uname -s"], { encoding: "utf8" })
        : null;
      if (probe && (probe.status !== 0 || !probe.stdout.trim())) {
        throw new Error("Git Bash platform probe failed");
      }
      const adapter = new CentrifugoSandbox(
        "fixture-user",
        {
          connectionId: "fixture-connection",
          name: "fixture",
          osInfo: {
            platform: probe ? probe.stdout.trim().toLowerCase() : "win32",
            arch: "x64",
            release: "test",
            hostname: "fixture",
          },
          capabilities: { commands: true },
        },
        { wsUrl: "ws://fixture.invalid", tokenSecret: "fixture-secret" },
      );
      jest
        .spyOn(adapter.commands, "run")
        .mockImplementation(async (command) => {
          const spec = buildShellSpawn(
            shell!,
            kind === "cmd" ? "/C" : "-c",
            command,
          );
          const result = spawnSync(shell, spec.args, {
            ...spec.options,
            encoding: "utf8",
            timeout: 10_000,
            cwd: directory,
            ...(kind === "git-bash minimal PATH"
              ? {
                  env: {
                    ...Object.fromEntries(
                      Object.entries(process.env).filter(
                        ([key]) => key.toLowerCase() !== "path",
                      ),
                    ),
                    Path: join(process.env.SystemRoot!, "System32"),
                  },
                }
              : {}),
          });
          if (result.error) throw result.error;
          return {
            stdout: result.stdout ?? "",
            stderr: result.stderr ?? "",
            exitCode: result.status ?? -1,
          };
        });
      const output = "owned UTF-8 \u03bb \u2713\n".repeat(4000);
      const destination = join(directory, "Research & Dev", "output.txt");
      await adapter.files.write(destination, output);
      expect(readFileSync(destination, "utf8")).toBe(output);
      expect(adapter.commands.run).toHaveBeenCalledWith(
        "echo $BASH_VERSION",
        expect.anything(),
        undefined,
        "sandbox_setup",
        "shell_detection",
        "shell_context",
      );
    },
  );

  test.each([false, true])(
    "uploads owned file metadata when the parent delayed expansion is %s",
    async (parentDelayedExpansion) => {
      const adapter = sandbox(parentDelayedExpansion);
      // Valid Windows file names containing shell metacharacters must remain data.
      for (const [name, size] of [
        ["empty.txt", 0],
        ["Research & Dev (owned).txt", 257],
        ["report & mkdir INJECTED & rem owned.txt", 17],
      ] as const) {
        const path = join(directory, name);
        writeFileSync(path, Buffer.alloc(size, 65));
        await uploadSandboxFileToConvex({
          sandbox: adapter as any,
          fullPath: path,
          mediaType: "text/plain",
          userId: "owned-fixture-user",
        });
        expect(uploadUrl).toHaveBeenLastCalledWith(
          name,
          "text/plain",
          "owned-fixture-user",
          size,
        );
      }
      expect(adapter.files.uploadToUrl).toHaveBeenCalledTimes(3);
      expect(existsSync(join(directory, "INJECTED"))).toBe(false);
    },
  );

  test("does not publish an absent file", async () => {
    const adapter = sandbox();
    await expect(
      uploadSandboxFileToConvex({
        sandbox: adapter as any,
        fullPath: join(directory, "absent.txt"),
        userId: "owned-fixture-user",
      }),
    ).rejects.toThrow(/Failed to get file size/);
    expect(uploadUrl).not.toHaveBeenCalled();
    expect(adapter.files.uploadToUrl).not.toHaveBeenCalled();
  });

  test("does not run a project-local cmd.bat during file metadata lookup", async () => {
    const marker = join(directory, "shadowed.txt");
    writeFileSync(
      join(directory, "cmd.bat"),
      "@echo off\r\necho shadowed>shadowed.txt\r\nexit /b 0\r\n",
    );
    const path = join(directory, "ordinary.txt");
    writeFileSync(path, Buffer.alloc(17, 65));

    const adapter = sandbox();
    await uploadSandboxFileToConvex({
      sandbox: adapter as any,
      fullPath: path,
      mediaType: "text/plain",
      userId: "owned-fixture-user",
    });

    expect(uploadUrl).toHaveBeenLastCalledWith(
      "ordinary.txt",
      "text/plain",
      "owned-fixture-user",
      17,
    );
    expect(existsSync(marker)).toBe(false);
  });

  test("rejects a command-breaking path before any shell command", async () => {
    const adapter = sandbox();
    await expect(
      uploadSandboxFileToConvex({
        sandbox: adapter as any,
        fullPath: join(directory, 'owned" & echo INJECTED>sentinel.txt & "'),
        userId: "owned-fixture-user",
      }),
    ).rejects.toThrow(/unsupported character/);
    expect(adapter.commands.run).not.toHaveBeenCalled();
    expect(uploadUrl).not.toHaveBeenCalled();
    expect(existsSync(join(directory, "sentinel.txt"))).toBe(false);
  });
});

// The setup questions run side by side. Simulated replies cannot show whether
// real Windows shells answer them correctly while the others are running.
windowsDescribe("Windows attachment copy", () => {
  const run = promisify(execFile);

  test.each(["cmd", "git-bash", "cmd without curl"] as const)(
    "copies exact bytes through real %s commands",
    async (kind) => {
      const shell =
        kind === "git-bash"
          ? findGitBash()
          : windowsSystemExecutable("cmd.exe");
      if (!shell) throw new Error("Git Bash required for Windows acceptance");
      const directory = mkdtempSync(join(tmpdir(), "hackerai-attachment-"));
      const attachments = [1_000_000, 70_000, 257].map((size) =>
        randomBytes(size),
      );
      const server = createServer((request, response) =>
        response.end(attachments[Number(request.url?.slice(1))]),
      );
      try {
        await new Promise<void>((ready) => server.listen(0, ready));
        // Loopback addresses are refused as download URLs.
        const origin = `http://${hostname()}:${(server.address() as AddressInfo).port}`;

        // curl.exe is in System32, so a computer without it needs its own PATH.
        const tools = join(directory, "tools");
        mkdirSync(tools);
        for (const tool of ["where.exe", "certutil.exe"])
          copyFileSync(windowsSystemExecutable(tool), join(tools, tool));
        const env = {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([key]) => key.toLowerCase() !== "path",
            ),
          ),
          Path: kind === "cmd without curl" ? tools : process.env.PATH,
        } as NodeJS.ProcessEnv;

        const adapter = new CentrifugoSandbox(
          "fixture-user",
          {
            connectionId: "fixture-connection",
            name: "fixture",
            osInfo: {
              platform: "win32",
              arch: "x64",
              release: "test",
              hostname: "fixture",
            },
            capabilities: { commands: true },
          },
          { wsUrl: "ws://fixture.invalid", tokenSecret: "fixture-secret" },
        );
        const commands: string[] = [];
        let running = 0;
        let mostAtOnce = 0;
        jest
          .spyOn(adapter.commands, "run")
          .mockImplementation(async (command) => {
            commands.push(command);
            mostAtOnce = Math.max(mostAtOnce, ++running);
            const spec = buildShellSpawn(
              shell,
              kind === "git-bash" ? "-c" : "/C",
              command,
            );
            try {
              const result = await run(shell, spec.args, {
                ...spec.options,
                cwd: directory,
                env,
                timeout: 30_000,
              });
              return { ...result, exitCode: 0 };
            } catch (error) {
              const { code, stdout, stderr } = error as {
                code?: unknown;
                stdout?: string;
                stderr?: string;
              };
              if (typeof code !== "number") throw error;
              return {
                stdout: stdout ?? "",
                stderr: stderr ?? "",
                exitCode: code,
              };
            } finally {
              running--;
            }
          });

        // Git Bash /tmp needs a path question of its own; cmd does not have it.
        const root =
          kind === "git-bash" ? `/tmp/${basename(directory)}` : directory;
        const name = (index: number) => `Research & Dev (${index}).bin`;
        const copy = (index: number) =>
          adapter.files.downloadFromUrl(
            `${origin}/${index}`,
            kind === "git-bash"
              ? `${root}/new folder/${name(index)}`
              : join(root, "new folder", name(index)),
          );
        await copy(0);
        expect(mostAtOnce).toBeGreaterThan(1);
        await Promise.all([copy(1), copy(2)]);

        for (const [index, bytes] of attachments.entries())
          expect(
            readFileSync(join(directory, "new folder", name(index))).equals(
              bytes,
            ),
          ).toBe(true);
        expect(
          commands.filter((command) => /curl .*-o /.test(command)),
        ).toHaveLength(kind === "cmd without curl" ? 0 : 3);
      } finally {
        server.closeAllConnections();
        await new Promise((closed) => server.close(closed));
        rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
      }
    },
    120_000,
  );
});

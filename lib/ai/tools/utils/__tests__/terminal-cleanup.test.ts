/** @jest-environment node */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildShellSpawn,
  findGitBash,
  windowsSystemExecutable,
} from "@/packages/local/src/utils";
import type { CentrifugoSandbox } from "../centrifugo-sandbox";
import { verifiedProjectBuildCleanup } from "../project-build-cleanup";
import { withTerminalScratch } from "../terminal-scratch";

const windows = process.platform === "win32";

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "terminal test "));
});

afterEach(() => {
  rmSync(workspace, { recursive: true });
});

function run(shell: string, flag: string, command: string, cwd: string) {
  const { args, options } = buildShellSpawn(shell, flag, command);
  const result = spawnSync(shell, args, {
    ...options,
    cwd,
    encoding: "utf8",
    timeout: 10000,
  });
  if (result.error) throw result.error;
  expect(result.stderr).toBe("");
  return result;
}

function bashShell() {
  const bash = windows ? findGitBash() : "/bin/bash";
  if (!bash) throw new Error("The Windows scratch test requires Git Bash");
  return bash;
}

test("scratch creation refuses an existing directory without running the child or deleting files", () => {
  const bash = bashShell();
  const command = withTerminalScratch("echo ran > child-started");
  // Use the actual generated name in the shell's own /tmp namespace.
  const directory = command.match(/\/tmp\/hackerai-[a-f0-9-]+/)?.[0];
  if (!directory) throw new Error("Missing scratch directory");
  const setup = run(
    bash,
    "-c",
    `/bin/mkdir -- ${directory} && echo keep > ${directory}/sentinel`,
    workspace,
  );
  expect(setup.status).toBe(0);
  try {
    const result = run(bash, "-c", `( ${command} ) 2>/dev/null`, workspace);
    expect(result.status).toBe(1);
    expect(existsSync(join(workspace, "child-started"))).toBe(false);
    expect(
      run(
        bash,
        "-c",
        `/bin/cat ${directory}/sentinel`,
        workspace,
      ).stdout.trim(),
    ).toBe("keep");
  } finally {
    run(
      bash,
      "-c",
      `if test -f ${directory}/sentinel; then /bin/rm -- ${directory}/sentinel && /bin/rmdir -- ${directory}; fi`,
      workspace,
    );
  }
});

test.each([0, 7])(
  "scratch cleanup preserves status %i and sibling files",
  (status) => {
    const cwd = workspace;
    mkdirSync(join(cwd, "keep"));
    writeFileSync(join(cwd, "keep", "data"), "keep");
    const bash = bashShell();
    const command = withTerminalScratch(
      [
        'test -d "$HACKERAI_SCRATCH" || exit 1',
        "printf '%s\\n' \"$HACKERAI_SCRATCH\"",
        'echo smoke > "$HACKERAI_SCRATCH/log" || exit 2',
        "HACKERAI_SCRATCH=keep",
        "trap - EXIT",
        "exit " + status,
      ].join("; "),
    );
    const result = run(bash, "-c", command, cwd);
    expect(result.status).toBe(status);
    const directory = result.stdout.trim();
    expect(directory).toMatch(/^\/tmp\/hackerai-[a-f0-9-]+$/);
    // Check in the same shell namespace, including Git Bash's /tmp mapping.
    expect(run(bash, "-c", 'test ! -e "' + directory + '"', cwd).status).toBe(
      0,
    );
    expect(existsSync(join(cwd, "keep", "data"))).toBe(true);
  },
);

(windows ? test : test.skip)(
  "verified cmd cleanup rebuilds only the selected output",
  async () => {
    const root = workspace;
    const marker = join(root, "build", "CMakeCache.txt");
    mkdirSync(join(root, "build"));
    writeFileSync(marker, "generated");
    writeFileSync(join(root, "keep"), "keep");
    const sandbox = {
      isWindows: () => true,
      detectShell: async () => "cmd",
      supportsNativeFileRelay: () => true,
      getWorkingDirectory: () => root,
      files: {
        stat: async (path: string) => ({
          kind: statSync(path, { throwIfNoEntry: false })?.isFile()
            ? "file"
            : "missing",
        }),
      },
    } as unknown as CentrifugoSandbox;
    const command = 'rmdir /s /q "build" && mkdir build';
    expect(await verifiedProjectBuildCleanup(command, sandbox)).toBe(root);
    expect(
      run(windowsSystemExecutable("cmd.exe"), "/C", command, root).status,
    ).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(root, "keep"))).toBe(true);
    expect(await verifiedProjectBuildCleanup(command, sandbox)).toBeUndefined();
  },
);

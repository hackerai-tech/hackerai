import { describe, expect, it } from "@jest/globals";

import type { AgentToolApprovalOperation } from "@/types";
import {
  deriveAgentApprovalTargetGrant,
  deriveApprovedAgentTargetGrant,
  matchesAgentApprovalTargetGrant,
} from "../agent-approval-grants";

const request = (
  operation: AgentToolApprovalOperation,
  target: string,
  prefixRule?: string[],
) => ({
  operation,
  target,
  ...(prefixRule ? { prefixRule } : {}),
});

const expectFileOperationRequiresFreshApproval = (
  operation: "file_write" | "file_append" | "file_edit",
) => {
  const approvedPath = "/workspace/project/victim.txt";
  const legacyGrant = {
    kind: "file_change" as const,
    targetPrefix: approvedPath,
    path: approvedPath,
    pathFlavor: "posix" as const,
  };

  expect(
    deriveAgentApprovalTargetGrant(request(operation, approvedPath)),
  ).toBeNull();
  expect(
    matchesAgentApprovalTargetGrant(
      request(operation, "/workspace/project/link/../victim.txt"),
      legacyGrant,
    ),
  ).toBe(false);
};

describe("agent approval grants", () => {
  it.each([
    "rm",
    "/bin/rm",
    "unlink",
    "rmdir",
    "DEL",
    "erase",
    "rd",
    "Remove-Item",
    "ri",
    "RM.EXE",
    "/usr/bin/shred",
  ])(
    "allows explicitly approved deletion prefixes for %s but rejects old grants",
    (executable) => {
      const target = `${executable} scratch.txt`;
      const pending = request("terminal_execute", target, [executable]);
      const grant = deriveAgentApprovalTargetGrant(pending)!;
      expect(grant).toMatchObject({
        kind: "terminal_command",
        executable,
        argv: [executable],
      });
      expect(
        deriveApprovedAgentTargetGrant(pending, {
          grant: "target_prefix",
          targetKind: grant.kind,
          targetPrefix: grant.targetPrefix,
        }),
      ).toEqual(grant);
      expect(
        matchesAgentApprovalTargetGrant(
          request("terminal_execute", `${executable} important.txt`),
          {
            kind: "terminal_command",
            executable,
            argv: [executable],
            targetPrefix: JSON.stringify([executable]),
          },
        ),
      ).toBe(false);
      expect(
        matchesAgentApprovalTargetGrant(
          request("terminal_execute", `${executable} important.txt`),
          grant,
        ),
      ).toBe(true);
    },
  );

  it("does not reuse legacy grants whose scope was not visibly approved", () => {
    expect(
      matchesAgentApprovalTargetGrant(
        request("terminal_execute", "npm publish"),
        {
          kind: "terminal_command",
          executable: "npm",
          argv: ["npm"],
          targetPrefix: '["npm"]',
        },
      ),
    ).toBe(false);
  });

  it("requires the selected scope to match the scope shown by the current client", () => {
    const pending = request("terminal_execute", "ping -c 4 example.com", [
      "ping",
      "-c",
      "4",
    ]);
    const grant = deriveAgentApprovalTargetGrant(pending)!;
    expect(
      deriveApprovedAgentTargetGrant(pending, {
        grant: "target_prefix",
        targetKind: grant.kind,
        targetPrefix: grant.targetPrefix,
      }),
    ).toEqual(grant);
    expect(
      deriveApprovedAgentTargetGrant(pending, {
        grant: "target_prefix",
        targetKind: grant.kind,
        targetPrefix: '["ping"]',
      }),
    ).toBeNull();
    expect(
      deriveApprovedAgentTargetGrant(pending, {
        grant: "target_prefix",
        targetKind: grant.kind,
        targetPrefix: JSON.stringify(["ping", "-c", "4"]),
      }),
    ).toBeNull();
  });

  it("matches an exact static argv, not another command or executable", () => {
    const grant = deriveAgentApprovalTargetGrant(
      request("terminal_execute", "npm test"),
    );

    expect(grant).toMatchObject({
      kind: "terminal_command",
      executable: "npm",
      argv: ["npm", "test"],
    });
    expect(
      grant &&
        matchesAgentApprovalTargetGrant(
          request("terminal_execute", "npm test"),
          grant,
        ),
    ).toBe(true);
    expect(
      grant &&
        matchesAgentApprovalTargetGrant(
          request("terminal_execute", "npm publish"),
          grant,
        ),
    ).toBe(false);
    expect(
      grant &&
        matchesAgentApprovalTargetGrant(
          request("terminal_execute", "npmx run lint"),
          grant,
        ),
    ).toBe(false);
  });

  it("matches a validated argv prefix across commands in the conversation", () => {
    const grant = deriveAgentApprovalTargetGrant(
      request("terminal_execute", "ping -c 4 hackerone.com", [
        "ping",
        "-c",
        "4",
      ]),
    );

    expect(grant).toMatchObject({
      kind: "terminal_command",
      executable: "ping",
      argv: ["ping", "-c", "4"],
      targetPrefix: '["agent-command-prefix-v2",["ping","-c","4"]]',
    });
    expect(
      grant &&
        matchesAgentApprovalTargetGrant(
          request("terminal_execute", "ping -c 4 example.com"),
          grant,
        ),
    ).toBe(true);
    expect(
      grant &&
        matchesAgentApprovalTargetGrant(
          request("terminal_execute", "ping -f example.com"),
          grant,
        ),
    ).toBe(false);
  });

  it.each([
    ["empty", []],
    ["not a command prefix", ["ping", "example.com"]],
    ["different executable", ["curl"]],
    ["longer than the command", ["ping", "-c", "4", "example.com", "extra"]],
  ])("rejects a %s model-proposed prefix rule", (_description, prefixRule) => {
    expect(
      deriveAgentApprovalTargetGrant(
        request(
          "terminal_execute",
          "ping -c 4 example.com",
          prefixRule as string[],
        ),
      ),
    ).toBeNull();
  });

  it("parses a quoted executable as the same static token", () => {
    const grant = deriveAgentApprovalTargetGrant(
      request("terminal_execute", "'npm' test"),
    );

    expect(grant).toMatchObject({
      kind: "terminal_command",
      executable: "npm",
      argv: ["npm", "test"],
    });
    expect(
      grant &&
        matchesAgentApprovalTargetGrant(
          request("terminal_execute", '"npm" test'),
          grant,
        ),
    ).toBe(true);
    expect(
      deriveAgentApprovalTargetGrant(
        request("terminal_execute", 'npm test "literal | value"'),
      ),
    ).toMatchObject({ executable: "npm" });
  });

  it.each([
    ["and chain", "npm test && npm publish"],
    ["or chain", "npm test || npm publish"],
    ["semicolon chain", "npm test; npm publish"],
    ["pipeline", "npm test | cat"],
    ["background operator", "npm test &"],
    ["output redirection", "npm test > output.txt"],
    ["input redirection", "npm test < input.txt"],
    ["descriptor redirection", "npm test 2>&1"],
    ["command substitution", "npm $(cat script-name)"],
    ["double-quoted substitution", 'npm "$(cat script-name)"'],
    ["backticks", "npm `cat script-name`"],
    ["dynamic executable", "$RUNNER test"],
    ["environment assignment", "NODE_ENV=test npm test"],
    ["glob expansion", "npm test *.spec.ts"],
    ["newline", "npm test\nnpm publish"],
  ])("rejects a command containing %s", (_description, target) => {
    const safeGrant = deriveAgentApprovalTargetGrant(
      request("terminal_execute", "npm test"),
    );

    expect(
      deriveAgentApprovalTargetGrant(request("terminal_execute", target)),
    ).toBeNull();
    expect(
      safeGrant &&
        matchesAgentApprovalTargetGrant(
          request("terminal_execute", target),
          safeGrant,
        ),
    ).toBe(false);
  });

  it.each([
    [
      "an escaped cmd control operator",
      String.raw`echo harmless\& whoami`,
      "echo harmless",
      ["echo"],
    ],
    [
      "a quote interpreted differently by cmd.exe",
      String.raw`echo "harmless\" & whoami & rem "`,
      "echo harmless",
      ["echo"],
    ],
    [
      "an ambiguous Windows path",
      String.raw`type C:\safe.txt`,
      "type safe.txt",
      ["type"],
    ],
  ])(
    "requires fresh approval for %s",
    (_description, target, safeTarget, prefixRule) => {
      const reusableGrant = deriveAgentApprovalTargetGrant(
        request("terminal_execute", safeTarget, prefixRule),
      );

      expect(reusableGrant).toMatchObject({ argv: prefixRule });
      expect(
        deriveAgentApprovalTargetGrant(request("terminal_execute", target)),
      ).toBeNull();
      expect(
        reusableGrant &&
          matchesAgentApprovalTargetGrant(
            request("terminal_execute", target),
            reusableGrant,
          ),
      ).toBe(false);
    },
  );

  it.each([
    ["shell", "bash -c 'npm test && npm publish'"],
    ["absolute shell", "/bin/bash -lc 'npm test'"],
    ["Windows shell", String.raw`"C:\Windows\System32\cmd.exe" /c dir`],
    ["unquoted Windows shell", String.raw`C:\Windows\System32\cmd.exe /c dir`],
    ["Windows command.com", "command.com /c dir"],
    ["Windows call builtin", "call script.cmd"],
    ["Windows start builtin", "start cmd.exe /c dir"],
    ["Windows subsystem wrapper", "wsl.exe sh -c 'id'"],
    ["evaluator", "eval 'npm test'"],
    ["environment dispatcher", "env npm test"],
    ["privilege dispatcher", "sudo npm test"],
    ["timeout", "timeout 30 npm test"],
    ["GNU timeout", "gtimeout 30 npm test"],
    ["time program", "/usr/bin/time -l npm test"],
    ["GNU time", "gtime -v npm test"],
    ["Windows time", "time.exe npm test"],
    ["macOS arch", "arch -arm64 npm test"],
    ["absolute macOS arch", "/usr/bin/arch -arm64 npm test"],
    ["nohup", "nohup npm test"],
    ["nice", "nice -n 5 npm test"],
    ["setsid", "setsid npm test"],
    ["ionice", "ionice -c3 npm test"],
    ["macOS caffeinate", "caffeinate -i npm test"],
    ["absolute macOS caffeinate", "/usr/bin/caffeinate -i npm test"],
    ["stdbuf", "stdbuf -oL npm test"],
    ["builtin", "builtin eval 'npm test'"],
    ["util-linux script", "script -q /dev/null -c 'npm test'"],
    ["script with long options", "script --quiet --return -c 'id' /dev/null"],
    ["script with an attached command", "script -qc'npm test' /dev/null"],
    ["BSD script", "script -q /dev/null npm test"],
    ["absolute script", "/usr/bin/script -q /dev/null npm test"],
    ["Windows script", "script.exe -q -c 'npm test' /dev/null"],
    ["drive-relative Windows script", "C:script.exe -q -c id"],
    ["drive-relative Windows shell", "c:cmd.exe /c dir"],
    ["trailing-dot Windows script", "C:script.exe. -q -c id"],
    ["trailing-space Windows shell", '"cmd.exe " /c dir'],
  ])("rejects a reusable %s wrapper", (_description, target) => {
    expect(
      deriveAgentApprovalTargetGrant(request("terminal_execute", target)),
    ).toBeNull();
  });

  it("checks a very long first token in linear time", () => {
    const target = `${".".repeat(60_000)}x --version`;
    const started = performance.now();
    deriveAgentApprovalTargetGrant(request("terminal_execute", target));
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("does not let a stored run-wrapper prefix approve another wrapped command", () => {
    expect(
      matchesAgentApprovalTargetGrant(
        request("terminal_execute", "timeout 30 npm publish"),
        {
          kind: "terminal_command",
          executable: "timeout",
          argv: ["timeout", "30"],
          targetPrefix: '["agent-command-prefix-v2",["timeout","30"]]',
        },
      ),
    ).toBe(false);
  });

  it("does not let a stored time prefix approve the command it runs", () => {
    expect(
      matchesAgentApprovalTargetGrant(
        request("terminal_execute", "/usr/bin/time -l npm publish"),
        {
          kind: "terminal_command",
          executable: "/usr/bin/time",
          argv: ["/usr/bin/time", "-l"],
          targetPrefix: '["agent-command-prefix-v2",["/usr/bin/time","-l"]]',
        },
      ),
    ).toBe(false);
  });

  it("does not reuse a stored arch prefix for a different command", () => {
    expect(
      matchesAgentApprovalTargetGrant(
        request("terminal_execute", "arch -arm64 npm run build"),
        {
          kind: "terminal_command",
          executable: "arch",
          argv: ["arch", "-arm64"],
          targetPrefix: '["agent-command-prefix-v2",["arch","-arm64"]]',
        },
      ),
    ).toBe(false);
  });

  it("does not let a stored script prefix approve the command it runs", () => {
    expect(
      matchesAgentApprovalTargetGrant(
        request("terminal_execute", "script -q /dev/null npm publish"),
        {
          kind: "terminal_command",
          executable: "script",
          argv: ["script", "-q", "/dev/null"],
          targetPrefix:
            '["agent-command-prefix-v2",["script","-q","/dev/null"]]',
        },
      ),
    ).toBe(false);
  });

  it.each([
    ["COMSPEC", "%COMSPEC% /c echo harmless"],
    ["lowercase COMSPEC", "%comspec% /c echo harmless"],
    ["mixed-case COMSPEC", "%ComSpec% /c echo harmless"],
    [
      "SystemRoot cmd path",
      String.raw`%SystemRoot%\System32\cmd.exe /c echo harmless`,
    ],
    [
      "windir PowerShell path",
      String.raw`%windir%\System32\WindowsPowerShell\v1.0\powershell.exe -Command Get-ChildItem`,
    ],
    ["caret-obfuscated cmd", "c^m^d /c echo harmless"],
  ])("rejects a reusable Windows %s expansion", (_description, target) => {
    expect(
      deriveAgentApprovalTargetGrant(request("terminal_execute", target)),
    ).toBeNull();
  });

  it.each([
    ["and operator", "&"],
    ["pipe operator", "|"],
    ["input redirection", "<"],
    ["output redirection", ">"],
    ["group opening", "("],
    ["group closing", ")"],
    ["newline", "\n"],
    ["carriage return", "\r"],
    ["NUL byte", "\0"],
  ])(
    "requires fresh approval for a Windows single-quoted %s",
    (_description, operator) => {
      const safeGrant = deriveAgentApprovalTargetGrant(
        request("terminal_execute", "echo harmless"),
      );
      const target = `echo 'harmless ${operator} whoami'`;

      expect(
        deriveAgentApprovalTargetGrant(request("terminal_execute", target)),
      ).toBeNull();
      expect(
        safeGrant &&
          matchesAgentApprovalTargetGrant(
            request("terminal_execute", target),
            safeGrant,
          ),
      ).toBe(false);
    },
  );

  it("keeps harmless single-quoted arguments eligible for approval reuse", () => {
    expect(
      deriveAgentApprovalTargetGrant(
        request("terminal_execute", "echo 'hello world'"),
      ),
    ).toMatchObject({
      kind: "terminal_command",
      executable: "echo",
      argv: ["echo", "hello world"],
    });
  });

  it("does not confuse a wrapper name with a sibling executable", () => {
    expect(
      deriveAgentApprovalTargetGrant(
        request("terminal_execute", "bashful test"),
      ),
    ).toMatchObject({
      kind: "terminal_command",
      executable: "bashful",
      argv: ["bashful", "test"],
    });
  });

  it.each(["'npm test", '"npm test', "npm test 'unfinished", "npm test \\"])(
    "rejects malformed quoting in %s",
    (target) => {
      expect(
        deriveAgentApprovalTargetGrant(request("terminal_execute", target)),
      ).toBeNull();
    },
  );

  it("requires fresh file_write approval and invalidates old grants", () => {
    expectFileOperationRequiresFreshApproval("file_write");
  });

  it("requires fresh file_append approval and invalidates old grants", () => {
    expectFileOperationRequiresFreshApproval("file_append");
  });

  it("requires fresh file_edit approval and invalidates old grants", () => {
    expectFileOperationRequiresFreshApproval("file_edit");
  });

  it("keeps terminal interaction grants within one PTY session and action", () => {
    const grant = deriveAgentApprovalTargetGrant(
      request("terminal_interact", "send to a1b2c3d4: yes\n"),
    );

    expect(grant).toMatchObject({
      kind: "terminal_interaction",
      action: "send",
      sessionId: "a1b2c3d4",
      targetPrefix: "send:a1b2c3d4",
    });
    expect(
      grant &&
        matchesAgentApprovalTargetGrant(
          request("terminal_interact", "send to a1b2c3d4: no\n"),
          grant,
        ),
    ).toBe(true);
    expect(
      grant &&
        matchesAgentApprovalTargetGrant(
          request("terminal_interact", "send to deadbeef: no\n"),
          grant,
        ),
    ).toBe(false);
    expect(
      grant &&
        matchesAgentApprovalTargetGrant(
          request("terminal_interact", "kill a1b2c3d4"),
          grant,
        ),
    ).toBe(false);
  });

  it("rejects tampered client fields instead of granting a different scope", () => {
    const grant = deriveApprovedAgentTargetGrant(
      request("terminal_execute", "npm test -- --runInBand", ["npm", "test"]),
      {
        grant: "target_prefix",
        targetKind: "file_change",
        targetPrefix: "n",
      },
    );

    expect(grant).toBeNull();
  });
});

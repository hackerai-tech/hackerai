/** @jest-environment node */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BROWSER_WRAPPER_COMMAND_CLASSES,
  BROWSER_WRAPPER_RESULTS,
  BROWSER_WRAPPER_RESULT_ELAPSED,
} from "../../../browser-handoff/daemon-program";
import { BROWSER_SESSION_PROGRAM } from "../browser-session-program";

/**
 * Run the generated wrapper with only its own /proc/self/stat open replaced by
 * a synthetic stat line ({pid} becomes the wrapper PID); empty means unavailable.
 * Optionally, closing that descriptor fails after it is actually closed.
 */
const PROC_STAT_BOOTSTRAP = String.raw`import os,runpy,sys
script,stat,close_fails=sys.argv[1:4]
sys.argv=[script,*sys.argv[4:]]
real_open,real_close=os.open,os.close
stat_fds=set()
def controlled_open(path,*args,**kwargs):
    if path!='/proc/self/stat': return real_open(path,*args,**kwargs)
    if not stat: raise FileNotFoundError(path)
    fixture=script+'.stat'
    with open(fixture,'w',encoding='latin-1') as output: output.write(stat.replace('{pid}',str(os.getpid())))
    fd=real_open(fixture,*args,**kwargs)
    stat_fds.add(fd)
    return fd
def controlled_close(fd):
    real_close(fd)
    if close_fails and fd in stat_fds:
        stat_fds.discard(fd)
        raise OSError('PRIVATE close failure')
os.open,os.close=controlled_open,controlled_close
runpy.run_path(script,run_name='__main__')
`;

/**
 * Run the generated wrapper with lstat of the private sockets directory
 * ("sockets:kind") or a selected socket ("socket:kind") failing.
 */
const LSTAT_FAULT_BOOTSTRAP = String.raw`import errno,pathlib,runpy,sys
script,fault=sys.argv[1:3]
sys.argv=[script,*sys.argv[3:]]
target,kind=fault.split(':')
real_lstat=pathlib.Path.lstat
def controlled_lstat(self):
    hit=self.name=='sockets' if target=='sockets' else self.name.endswith('.sock')
    if not hit: return real_lstat(self)
    if kind=='permission': raise PermissionError(errno.EACCES,'PRIVATE lstat failure')
    if kind=='io': raise OSError(errno.EIO,'PRIVATE lstat failure')
    raise RuntimeError('PRIVATE diagnostic failure')
pathlib.Path.lstat=controlled_lstat
runpy.run_path(script,run_name='__main__')
`;

/**
 * Run the generated wrapper with a clock whose millisecond timestamp has the
 * given digit count, to size receipts near the private reader cap.
 */
const CLOCK_BOOTSTRAP = String.raw`import os,runpy,sys,time
script,digits,disable_process=sys.argv[1:4]
sys.argv=[script,*sys.argv[4:]]
now=float(2*10**(int(digits)-4))
time.time=lambda: now
if disable_process=='1':
    real_open=os.open
    def without_process(path,*args,**kwargs):
        if path=='/proc/self/stat': raise FileNotFoundError(path)
        return real_open(path,*args,**kwargs)
    os.open=without_process
runpy.run_path(script,run_name='__main__')
`;

/**
 * Run the generated wrapper with a monotonic clock that returns "start" on its
 * first read and "end" afterwards ("start,end"), or fails on every read ("fail").
 */
const MONOTONIC_BOOTSTRAP = String.raw`import runpy,sys,time
script,clock=sys.argv[1:3]
sys.argv=[script,*sys.argv[3:]]
reads=[]
def monotonic():
    reads.append(1)
    if clock=='fail': raise OSError('PRIVATE clock failure')
    start,end=(float(v) for v in clock.split(','))
    return start if len(reads)==1 else end
time.monotonic=monotonic
runpy.run_path(script,run_name='__main__')
`;

/**
 * Controlled CLI: snapshots what the wrapper wrote before it ran and the exact
 * argv it received, creates the requested socket fixture for its selected
 * session, writes fixed output, exits.
 */
const FAKE_BROWSER = String.raw`#!/usr/bin/env python3
import json,os,pathlib,socket,sys
r=pathlib.Path({root})
for source,target in (('wrapper-receipt.json','observed.json'),('open-receipt.json','observed-open.json')):
    p=r/source
    (r/target).write_text(p.read_text() if p.is_file() else 'null')
(r/'cli-argv.json').write_text(json.dumps(sys.argv[1:]))
(r/'wrapper-pid').write_text(str(os.getppid()))
f=r/'socket-fixture'
m=f.read_text() if f.is_file() else ''
if m:
    n=sys.argv[2]+'.sock'
    # Relative binds avoid the platform AF_UNIX path-length limit.
    os.chdir(r/('real-sockets' if 'symlink' in m else 'sockets'))
    if os.path.lexists(n): os.unlink(n)  # A previous call's fixture.
    if m=='file': open(n,'w').close()
    elif m!='missing':
        s=socket.socket(socket.AF_UNIX)
        s.bind(n)
        s.close()
        if m=='symlink': os.symlink(os.path.abspath(n),str(r/'sockets'/n))
print('CLI_OUT',flush=True)
print('CLI_ERR',file=sys.stderr,flush=True)
if {exit}<0: os.kill(os.getpid(),-({exit}))
sys.exit({exit})
`;

type SocketFixture =
  | "socket"
  | "socket_removed"
  | "missing"
  | "file"
  | "symlink"
  | "public_parent"
  | "parent_symlink";

const PYTHON_TIMEOUT_MS = 15_000;
const WRAPPER_ROOT_SENTINEL = "__HACKERAI_WRAPPER_ROOT_SENTINEL__";
const WRAPPER_REAL_SENTINEL = "__HACKERAI_WRAPPER_REAL_SENTINEL__";

// Extract and %-format the generated wrapper once via Python's real AST and `%`
// operator (so stray `%` or placeholder mismatches still fail) rather than
// spawning an outer Python interpreter on every exercise() call.
const WRAPPER_WITH_SENTINELS = execFileSync(
  "python3",
  [
    "-c",
    "import ast,json,sys; x=json.loads(sys.stdin.readline()); tree=ast.parse(x['program']); a=next(n for n in ast.walk(tree) if isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id=='wrapper' for t in n.targets)); sys.stdout.write(a.value.left.value % (x['root'], x['real'], x['real']))",
  ],
  {
    input:
      JSON.stringify({
        program: BROWSER_SESSION_PROGRAM,
        root: WRAPPER_ROOT_SENTINEL,
        real: WRAPPER_REAL_SENTINEL,
      }) + "\n",
    timeout: PYTHON_TIMEOUT_MS,
    encoding: "utf8",
  },
);

function renderWrapper(root: string, real: string): string {
  return WRAPPER_WITH_SENTINELS.replaceAll(
    `'${WRAPPER_ROOT_SENTINEL}'`,
    JSON.stringify(root),
  )
    .replaceAll(`'${WRAPPER_REAL_SENTINEL}'`, JSON.stringify(real))
    .replaceAll(WRAPPER_ROOT_SENTINEL, root)
    .replaceAll(WRAPPER_REAL_SENTINEL, real);
}

const isRegularFile = (filePath: string) => {
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
};

/** Execute the generated wrapper with a controlled CLI, without a browser or watchdog. */
const exercise = (
  root: string,
  exitCode: number,
  blockedReceipt = false,
  args = ["--session", "PRIVATE_SESSION", "open", "PRIVATE_TARGET"],
  verify = false,
  idleEnv?: string,
  initializeHistory = true,
  procStat?: string | false,
  procStatCloseFails = false,
  {
    socket,
    lstatFault,
    atDigits,
    monotonic,
  }: {
    socket?: SocketFixture;
    lstatFault?: string;
    atDigits?: number;
    monotonic?: string;
  } = {},
) => {
  const receiptPath = path.join(root, "wrapper-receipt.json");
  if (initializeHistory && !blockedReceipt && !existsSync(receiptPath)) {
    writeFileSync(receiptPath, JSON.stringify({ history: [1, false, false] }));
    chmodSync(receiptPath, 0o600);
  }
  const realPath = path.join(root, "fake-browser");
  writeFileSync(
    realPath,
    FAKE_BROWSER.replaceAll("{root}", JSON.stringify(root)).replaceAll(
      "{exit}",
      String(exitCode),
    ),
  );
  chmodSync(realPath, 0o700);

  const mode = socket ?? "";
  const socketsDir = path.join(root, "sockets");
  const fixtureFile = path.join(root, "socket-fixture");
  if (mode) {
    writeFileSync(fixtureFile, mode);
  } else if (existsSync(fixtureFile)) {
    unlinkSync(fixtureFile);
  }
  if (mode.includes("symlink")) {
    mkdirSync(path.join(root, "real-sockets"), {
      recursive: true,
      mode: 0o700,
    });
  }
  if (mode === "parent_symlink") {
    let isSym = false;
    try {
      isSym = lstatSync(socketsDir).isSymbolicLink();
    } catch {
      isSym = false;
    }
    if (!isSym) symlinkSync(path.join(root, "real-sockets"), socketsDir);
  } else if (mode) {
    mkdirSync(socketsDir, { recursive: true, mode: 0o700 });
    chmodSync(socketsDir, mode === "public_parent" ? 0o755 : 0o700);
  }
  if (blockedReceipt) mkdirSync(receiptPath);

  const scriptPath = path.join(root, "wrapper");
  writeFileSync(scriptPath, renderWrapper(root, realPath));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_BROWSER_SESSION: "default",
    AGENT_BROWSER_SOCKET_DIR: socketsDir,
    AGENT_BROWSER_CONFIG: path.join(root, "config.json"),
  };
  delete env.AGENT_BROWSER_IDLE_TIMEOUT_MS;
  if (idleEnv !== undefined) env.AGENT_BROWSER_IDLE_TIMEOUT_MS = idleEnv;

  if (verify) {
    // Resume verification follows a successful call in the same browser environment.
    const pre = spawnSync("python3", [scriptPath, "snapshot", "-i"], {
      env,
      timeout: PYTHON_TIMEOUT_MS,
      encoding: "utf8",
    });
    if (pre.error) throw pre.error;
    if (pre.status !== 0) {
      throw new Error(`verify pre-call failed: ${pre.stderr}`);
    }
    unlinkSync(path.join(root, "observed.json"));
    writeFileSync(path.join(root, "verify-required"), "");
  }

  let pyArgs = [scriptPath, ...args];
  if (procStat !== undefined) {
    pyArgs = [
      "-c",
      PROC_STAT_BOOTSTRAP,
      scriptPath,
      procStat || "",
      procStatCloseFails ? "1" : "",
      ...args,
    ];
  }
  if (lstatFault) {
    pyArgs = ["-c", LSTAT_FAULT_BOOTSTRAP, scriptPath, lstatFault, ...args];
  }
  if (atDigits) {
    pyArgs = [
      "-c",
      CLOCK_BOOTSTRAP,
      scriptPath,
      String(atDigits),
      procStat === false ? "1" : "0",
      ...args,
    ];
  }
  if (monotonic) {
    pyArgs = ["-c", MONOTONIC_BOOTSTRAP, scriptPath, monotonic, ...args];
  }

  const result = spawnSync("python3", pyArgs, {
    env,
    timeout: PYTHON_TIMEOUT_MS,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (mode === "socket_removed" && existsSync(socketsDir)) {
    for (const entry of readdirSync(socketsDir)) {
      if (entry.endsWith(".sock")) unlinkSync(path.join(socketsDir, entry));
    }
  }

  const observedPath = path.join(root, "observed.json");
  const observedOpenPath = path.join(root, "observed-open.json");
  const openReceiptPath = path.join(root, "open-receipt.json");
  const closeReceiptPath = path.join(root, "close-receipt.json");
  const wrapperPidPath = path.join(root, "wrapper-pid");
  let socketCount: number | null = null;
  try {
    if (existsSync(socketsDir) && readdirSync(socketsDir)) {
      socketCount = readdirSync(socketsDir).filter((e) =>
        e.endsWith(".sock"),
      ).length;
    }
  } catch {
    socketCount = null;
  }

  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    started_open: existsSync(observedOpenPath)
      ? JSON.parse(readFileSync(observedOpenPath, "utf8"))
      : null,
    socket_count: socketCount,
    started: existsSync(observedPath)
      ? JSON.parse(readFileSync(observedPath, "utf8"))
      : null,
    started_bytes: existsSync(observedPath)
      ? readFileSync(observedPath).length
      : null,
    wrapper_pid: existsSync(wrapperPidPath)
      ? Number(readFileSync(wrapperPidPath, "utf8"))
      : null,
    finished: isRegularFile(receiptPath)
      ? JSON.parse(readFileSync(receiptPath, "utf8"))
      : null,
    open: isRegularFile(openReceiptPath)
      ? JSON.parse(readFileSync(openReceiptPath, "utf8"))
      : null,
    close: isRegularFile(closeReceiptPath)
      ? JSON.parse(readFileSync(closeReceiptPath, "utf8"))
      : null,
    leftovers: readdirSync(root).filter((e) =>
      e.startsWith(".wrapper-receipt-"),
    ).length,
    verify_required: existsSync(path.join(root, "verify-required")),
  };
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "hackerai-wrapper-receipt-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.each([
  [undefined, "unset"],
  ["0", "disabled"],
  ["1", "lt_15m"],
  [" +900000 ", "15m"],
  ["900001", "gt_15m"],
  ["PRIVATE_ENV", "unparsed"],
  ["-1", "unparsed"],
  ["1e6", "unparsed"],
  ["18446744073709551616", "unparsed"],
  ["9".repeat(129), "unparsed"],
])(
  "records only the actual wrapped open idle declaration (%#)",
  (idleEnv, bucket) => {
    const opened = exercise(root, 37, false, undefined, false, idleEnv);
    expect(opened.status).toBe(37);
    expect(opened.open).toMatchObject({
      idle_env: bucket,
      idle_env_version: 1,
    });
    expect(Buffer.byteLength(JSON.stringify(opened.open))).toBeLessThanOrEqual(
      512,
    );
    const later = exercise(root, 0, false, ["--version"], false, "0");
    expect(later.open).toEqual(opened.open);
    expect(JSON.stringify(later)).not.toContain("PRIVATE_ENV");
  },
);

it.each([0, 37])(
  "observes start/completion without replacing browser exit %s or recording arguments",
  (exitCode) => {
    const result = exercise(root, exitCode);
    expect(result.status).toBe(exitCode);
    expect(result.started).toMatchObject({
      v: 1,
      action: "open",
      phase: "started",
      exit: null,
    });
    expect(result.finished).toMatchObject({
      v: 1,
      action: "open",
      phase: "completed",
      exit: exitCode,
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_TARGET");
    expect(JSON.stringify(result)).not.toContain("PRIVATE_SESSION");
    expect(result.leftovers).toBe(0);
  },
);

it("preserves the CLI result and removes only its own temporary file when diagnostics cannot be written", () => {
  const result = exercise(root, 37, true);
  expect(result.status).toBe(37);
  expect(result.finished).toBeNull();
  expect(result.leftovers).toBe(0);
});

it.each([
  [["--version"], "version"],
  [["--session=PRIVATE_SESSION", "close", "--all"], "close"],
  [["--proxy", "open", "snapshot"], "other"],
] as const)("records an unambiguous finite action for %j", (args, action) => {
  expect(exercise(root, 0, false, [...args]).finished.action).toBe(action);
});

it("retains the verification gate and preserves successful snapshot admission", () => {
  const blocked = exercise(root, 0, false, ["open", "PRIVATE_TARGET"], true);
  expect(blocked.status).toBe(75);
  expect(blocked.started).toBeNull(); // CLI was not admitted.
  expect(blocked.finished).toMatchObject({ phase: "completed", exit: 75 });
  expect(blocked.verify_required).toBe(true);
  const resumed = exercise(root, 0, false, ["snapshot", "-i"]);
  expect(resumed.status).toBe(0);
  expect(resumed.started.phase).toBe("started");
  expect(resumed.verify_required).toBe(false);
});

it("retains the latest wrapped open after a version check without retaining arguments", () => {
  const opened = exercise(root, 37);
  expect(opened.open).toMatchObject({
    action: "open",
    phase: "completed",
    exit: 37,
  });
  const version = exercise(root, 0, false, ["--version"]);
  expect(version.finished).toMatchObject({
    action: "version",
    open_receipt_support: 1,
  });
  expect(version.open).toEqual(opened.open);
  expect(JSON.stringify(version.open)).not.toMatch(
    /PRIVATE_TARGET|PRIVATE_SESSION/,
  );
  expect(version.leftovers).toBe(0);
});

it("retains a blocked-open observation without admitting the CLI or bypassing snapshot verification", () => {
  const blocked = exercise(root, 0, false, ["open", "PRIVATE_TARGET"], true);
  expect(blocked.open).toMatchObject({
    action: "open",
    phase: "completed",
    exit: 75,
  });
  const version = exercise(root, 0, false, ["--version"]);
  expect(version.status).toBe(75);
  expect(version.open).toEqual(blocked.open);
  expect(version.verify_required).toBe(true);
});

it("retains a close across other commands and a later reopen without replacing either CLI result", () => {
  const opened = exercise(root, 0);
  const closed = exercise(root, 37, false, [
    "--session",
    "PRIVATE_SESSION",
    "close",
  ]);
  expect(closed.status).toBe(37);
  expect(closed.close).toMatchObject({
    action: "close",
    phase: "completed",
    exit: 37,
  });
  expect(closed.open).toEqual(opened.open);
  for (const args of [["--version"], ["snapshot", "-i"]]) {
    const later = exercise(root, 0, false, args);
    expect(later.close).toEqual(closed.close);
    expect(later.finished.close_receipt_support).toBe(1);
  }
  const reopened = exercise(root, 17);
  expect(reopened.status).toBe(17);
  expect(reopened.open.exit).toBe(17);
  expect(reopened.close).toEqual(closed.close);
  expect(JSON.stringify(reopened.close)).not.toMatch(
    /PRIVATE_TARGET|PRIVATE_SESSION/,
  );
  expect(reopened.leftovers).toBe(0);
});

it("records close-all scope without mistaking a session argument for the flag", () => {
  const one = exercise(root, 0, false, ["close", "--session", "--all"]);
  expect(one.close.close_all).toBe(false);
  const all = exercise(root, 0, false, [
    "--session",
    "PRIVATE_SESSION",
    "close",
    "--all",
  ]);
  expect(all.close.close_all).toBe(true);
  expect(JSON.stringify(all.close)).not.toContain("PRIVATE_SESSION");
});

it("does not replace the retained close with a help-only invocation", () => {
  const closed = exercise(root, 0, false, ["close"]);
  const help = exercise(root, 0, false, ["close", "--help"]);
  expect(help.status).toBe(0);
  expect(help.finished.action).toBe("other");
  expect(help.close).toEqual(closed.close);
});

it("retains completed non-version and ambiguous-option observations across version checks and session changes", () => {
  expect(exercise(root, 0, false, ["--version"]).finished.history).toEqual([
    1,
    false,
    false,
  ]);
  const other = exercise(root, 37, false, [
    "--headed",
    "open",
    "PRIVATE_TARGET",
  ]);
  expect(other.status).toBe(37);
  expect(other.finished.action).toBe("other");
  expect(other.finished.history).toEqual([1, true, true]);
  const later = exercise(root, 0, false, [
    "--session",
    "OTHER_PRIVATE_SESSION",
    "--version",
  ]);
  expect(later.finished.history).toEqual([1, true, true]);
  expect(JSON.stringify(later)).not.toMatch(/PRIVATE_TARGET|PRIVATE_SESSION/);
});

it("does not count an option-prefixed CLI request blocked by resume verification as completed", () => {
  const blocked = exercise(
    root,
    0,
    false,
    ["--headed", "open", "PRIVATE_TARGET"],
    true,
  );
  expect(blocked.status).toBe(75);
  expect(blocked.started).toBeNull();
  // The fixture's successful snapshot ran, but the option-prefixed command did not.
  expect(blocked.finished.history).toEqual([1, true, false]);
  expect(blocked.verify_required).toBe(true);
});

it("keeps uninitialized legacy history unmeasured instead of inventing a negative observation", () => {
  const legacy = exercise(
    root,
    0,
    false,
    ["--version"],
    false,
    undefined,
    false,
  );
  expect(legacy.finished).not.toHaveProperty("history");
  const later = exercise(root, 37, false, ["snapshot", "-i"]);
  expect(later.status).toBe(37);
  expect(later.finished).not.toHaveProperty("history");
});

/** Synthetic stat line: state is field 3 and start ticks field 22. */
const statLine = (ticks: string, head = "{pid} (x) Z 9 (y)") =>
  `${head} S ${Array.from({ length: 18 }, (_, i) => i + 1).join(" ")} ${ticks} 0 0\n`;
const defaultArgs = ["--session", "PRIVATE_SESSION", "open", "PRIVATE_TARGET"];

it("records the private exact wrapper incarnation only while the CLI runs", () => {
  const result = exercise(
    root,
    37,
    false,
    defaultArgs,
    false,
    undefined,
    true,
    statLine("987654321"),
  );
  expect(result.status).toBe(37);
  expect(result.started).toMatchObject({ phase: "started", action: "open" });
  // The last ')' ends the command name, so its spoofed state/fields are ignored.
  expect(result.started.process).toEqual([1, result.wrapper_pid, "987654321"]);
  expect(result.finished).toMatchObject({ phase: "completed", exit: 37 });
  expect(result.finished).not.toHaveProperty("process");
  expect(result.open).not.toHaveProperty("process");
  expect(result.leftovers).toBe(0);
});

it("keeps a started receipt with a maximal identity within the private 512-byte reader cap", () => {
  const result = exercise(
    root,
    0,
    false,
    defaultArgs,
    false,
    "PRIVATE_ENV",
    true,
    statLine("18446744073709551615"),
  );
  expect(result.started.process).toEqual([
    1,
    result.wrapper_pid,
    "18446744073709551615",
  ]);
  expect(result.started).toMatchObject({
    idle_env: "unparsed",
    history: [1, false, false],
  });
  expect(result.started_bytes).toBeLessThanOrEqual(512);
});

it.each([
  ["unavailable", false],
  ["non-numeric start", statLine("PRIVATE")],
  ["start beyond uint64", statLine("18446744073709551616")],
  ["another PID", statLine("1", "1 (python3)")],
  ["missing command delimiter", statLine("1", "{pid} python3")],
  ["truncated", "{pid} (python3) S 1 2 3\n"],
  ["oversized", statLine("1") + " ".repeat(4097)],
] as const)(
  "omits only the identity when own process stat is %s and preserves the CLI result",
  (_case, procStat) => {
    const result = exercise(
      root,
      37,
      false,
      defaultArgs,
      false,
      undefined,
      true,
      procStat,
    );
    expect(result.status).toBe(37);
    expect(result.started).toMatchObject({
      v: 1,
      action: "open",
      phase: "started",
      exit: null,
      history: [1, false, false],
    });
    expect(result.started).not.toHaveProperty("process");
    expect(result.finished).toMatchObject({ phase: "completed", exit: 37 });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect(result.leftovers).toBe(0);
  },
);

it("still writes the started receipt and CLI result when closing own process stat fails", () => {
  const result = exercise(
    root,
    37,
    false,
    defaultArgs,
    false,
    undefined,
    true,
    statLine("987654321"),
    true,
  );
  expect(result.status).toBe(37);
  // A close failure omits only the optional identity, never the receipt itself.
  expect(result.started).toMatchObject({
    v: 1,
    action: "open",
    phase: "started",
    exit: null,
    history: [1, false, false],
  });
  expect(result.started).not.toHaveProperty("process");
  expect(result.finished).toMatchObject({ phase: "completed", exit: 37 });
  expect(result.open).toMatchObject({ phase: "completed", exit: 37 });
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
  expect(result.leftovers).toBe(0);
});

/** Run a wrapped CLI call with a controlled selected-socket fixture or lstat fault. */
const socketCall = (
  options: { socket?: SocketFixture; lstatFault?: string },
  exitCode = 0,
  args = defaultArgs,
) =>
  exercise(
    root,
    exitCode,
    false,
    args,
    false,
    undefined,
    true,
    undefined,
    false,
    options,
  );

it("records an owned socket at the successful OPEN return even if it disappears before capture", () => {
  const result = socketCall({ socket: "socket_removed" });
  expect(result.status).toBe(0);
  expect(result.socket_count).toBe(0); // A later capture would see it missing.
  expect(result.open).toMatchObject({
    action: "open",
    phase: "completed",
    exit: 0,
    os1: 1,
  });
  // The STARTED record and the latest-command receipt never carry it.
  expect(result.started_open).toMatchObject({ phase: "started" });
  expect(result.started_open).not.toHaveProperty("os1");
  expect(result.finished).not.toHaveProperty("os1");
  expect([result.stdout, result.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|\.sock|\/sockets/);
  expect(result.leftovers).toBe(0);
});

it.each<[SocketFixture | undefined, number]>([
  ["socket", 1],
  ["missing", 2],
  [undefined, 3], // The private sockets directory itself is missing.
  ["file", 3],
  ["symlink", 3],
  ["public_parent", 3],
  ["parent_symlink", 3],
])(
  "classifies the selected socket fixture %s at a successful OPEN return",
  (socket, code) => {
    const result = socketCall({ socket });
    expect(result.status).toBe(0);
    expect(result.open).toMatchObject({
      phase: "completed",
      exit: 0,
      os1: code,
    });
    expect([result.stdout, result.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
  },
);

it("measures only the selected session's socket and replaces it with each later OPEN", () => {
  expect(socketCall({ socket: "socket" }).open.os1).toBe(1);
  const otherSession = [
    "--session",
    "OTHER_PRIVATE_SESSION",
    "open",
    "PRIVATE_TARGET",
  ];
  const other = socketCall({ socket: "missing" }, 0, otherSession);
  expect(other.socket_count).toBe(1); // The first session's socket remains.
  expect(other.open.os1).toBe(2);
  const failed = socketCall({ socket: "socket" }, 37);
  expect(failed.status).toBe(37);
  expect(failed.open).toMatchObject({ exit: 37 });
  expect(failed.open).not.toHaveProperty("os1");
  expect(JSON.stringify([other, failed])).not.toContain("PRIVATE");
});

it.each<[string, number, string[]]>([
  ["a failed OPEN", 37, defaultArgs],
  ["a signal-terminated OPEN", -15, defaultArgs],
  ["an option-prefixed OPEN", 0, ["--headed", "open", "PRIVATE_TARGET"]],
  ["a snapshot", 0, ["snapshot", "-i"]],
  ["a close", 0, ["close"]],
  ["a version check", 0, ["--version"]],
])("does not observe the socket after %s", (_case, exitCode, args) => {
  // The owned socket exists, so any inspection would have recorded os1=1.
  const result = socketCall({ socket: "socket" }, exitCode, args);
  expect(result.socket_count).toBe(1);
  if (exitCode >= 0) expect(result.status).toBe(exitCode);
  else expect(result.open).toMatchObject({ phase: "completed", exit: -15 });
  for (const receipt of [result.finished, result.open, result.close])
    expect(receipt ?? {}).not.toHaveProperty("os1");
  expect([result.stdout, result.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
});

it("does not observe the socket for an OPEN refused by resume verification", () => {
  const blocked = exercise(root, 0, false, ["open", "PRIVATE_TARGET"], true);
  expect(blocked.status).toBe(75);
  expect(blocked.open).toMatchObject({ phase: "completed", exit: 75 });
  expect(blocked.open).not.toHaveProperty("os1");
});

it.each([
  ["sockets:permission", 4],
  ["sockets:io", 4],
  ["socket:permission", 4],
  ["socket:io", 4],
  ["sockets:runtime", 0],
  ["socket:runtime", 0],
])(
  "keeps the receipt and exact CLI result when lstat fails (%s)",
  (lstatFault, code) => {
    const result = socketCall({ socket: "socket", lstatFault }, 0);
    expect(result.status).toBe(0);
    expect([result.stdout, result.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
    expect(result.finished).toMatchObject({ phase: "completed", exit: 0 });
    expect(result.open).toMatchObject({
      phase: "completed",
      exit: 0,
      os1: code,
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect(result.leftovers).toBe(0);
  },
);

/** The real CLI's normalized pass-through argv for a wrapped invocation. */
const normalizedArgv = (args: string[]) => {
  const named = args.indexOf("--session");
  return named < 0
    ? ["--session", "default", ...args]
    : [
        "--session",
        args[named + 1],
        ...args.filter((_, i) => i !== named && i !== named + 1),
      ];
};

it.each<[string, string[], number]>([
  ["an ordinary OPEN", defaultArgs, 0],
  ["trailing help", ["open", "PRIVATE_TARGET", "--help"], 1],
  // Pinned CLIs scan every argument, including the session value.
  ["a session value", ["--session", "-V", "open", "PRIVATE_TARGET"], 2],
  ["help and version", ["open", "-h", "PRIVATE_TARGET", "--version"], 3],
  [
    "inexact tokens",
    ["open", "PRIVATE_TARGET", "--HELP", "-hV", "--version=1", "-v"],
    0,
  ],
])(
  "declares exact informational tokens for %s without changing the CLI call",
  (_case, args, code) => {
    const result = socketCall({ socket: "socket" }, 0, args);
    expect(result.status).toBe(0);
    expect([result.stdout, result.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
    expect(
      JSON.parse(readFileSync(path.join(root, "cli-argv.json"), "utf8")),
    ).toEqual(normalizedArgv(args));
    // Appended after the preexisting at-return socket code.
    expect(result.open).toMatchObject({
      action: "open",
      phase: "completed",
      exit: 0,
      os1: 1,
      o1: code,
    });
    expect(Object.keys(result.open).at(-1)).toBe("o1");
    expect(result.started_open.o1).toBe(code);
    expect(result.finished).not.toHaveProperty("o1");
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|--help|"-V"/);
    expect(result.leftovers).toBe(0);
  },
);

it.each([
  ["--version"],
  ["-V"],
  ["close", "--help"],
  ["snapshot", "-h"],
  ["--help", "open", "PRIVATE_TARGET"],
])("writes no OPEN declaration for %j", (...args) => {
  const result = socketCall({ socket: "socket" }, 0, args);
  expect(result.status).toBe(0);
  expect([result.stdout, result.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
  expect(result.open).toBeNull();
  for (const receipt of [result.finished, result.close])
    expect(receipt ?? {}).not.toHaveProperty("o1");
});

it("omits the declaration before os1 or any existing field at the private 512-byte cap", () => {
  const openBytes = () =>
    readFileSync(path.join(root, "open-receipt.json")).byteLength;
  const withoutAt = ({ at: _at, ...rest }: Record<string, unknown>) => rest;
  const calibration = socketCall({ socket: "socket" });
  expect(calibration.open).toMatchObject({ os1: 1, o1: 0 });
  // Size the receipt without o1 through its millisecond timestamp's digit count.
  const declarationBytes = Buffer.byteLength(', "o1": 0');
  const digitsFor = (withoutDeclaration: number) =>
    13 + withoutDeclaration - (openBytes() - declarationBytes);
  const fits = digitsFor(512 - declarationBytes);
  const exact = socketCall(
    { socket: "socket", atDigits: fits },
    0,
    defaultArgs,
  );
  expect(exact.status).toBe(0);
  expect(openBytes()).toBe(512); // Exactly at the cap, o1 still fits.
  expect(exact.open.o1).toBe(0);
  const over = socketCall(
    { socket: "socket", atDigits: fits + 1 },
    0,
    defaultArgs,
  );
  expect(over.status).toBe(0);
  expect([over.stdout, over.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
  expect(openBytes()).toBe(512 - declarationBytes + 1);
  expect(over.open).not.toHaveProperty("o1");
  // Every preexisting field, including os1, is retained unchanged.
  const { o1: _o1, ...previous } = withoutAt(calibration.open);
  expect(withoutAt(over.open)).toEqual(previous);
  expect(over.leftovers).toBe(0);
});

/** The fixed k1 code's category, decoded with the daemon helper's wire table. */
const commandClass = (receipt: { k1?: unknown }) =>
  BROWSER_WRAPPER_COMMAND_CLASSES[receipt.k1 as number];

it.each<[string[], string, string]>([
  [["wait", "12000"], "wait", "other"],
  [["--session", "PRIVATE_SESSION", "snapshot", "-i"], "snapshot", "other"],
  [
    ["--session=PRIVATE_SESSION", "screenshot", "PRIVATE_PATH"],
    "screenshot",
    "other",
  ],
  [defaultArgs, "open", "open"],
  [["close", "--all"], "close", "close"],
  [["close", "--help"], "close", "other"], // Declared token, not an actual close.
  [["--version"], "version", "version"],
  [["-V"], "version", "version"],
  [["eval", "PRIVATE_CODE"], "other", "other"],
  [["PRIVATE_VERB", "wait"], "other", "other"],
  // A leading unknown option's value is never guessed as a verb.
  [["--headed", "wait", "1"], "unparsed", "other"],
  [["--proxy", "open", "snapshot"], "unparsed", "other"],
  [["--version", "PRIVATE_ARG"], "unparsed", "other"],
  [[], "unparsed", "other"],
])(
  "records only the declared first-verb category for %j without changing argv or the result",
  (args, category, action) => {
    const result = exercise(root, 37, false, args);
    expect(result.status).toBe(37);
    expect([result.stdout, result.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
    // The real CLI receives the unchanged normalized pass-through argv.
    const named = args.some(
      (arg) => arg === "--session" || arg.startsWith("--session="),
    );
    const passed = args.filter(
      (arg, i) =>
        arg !== "--session" &&
        args[i - 1] !== "--session" &&
        !arg.startsWith("--session="),
    );
    expect(
      JSON.parse(readFileSync(path.join(root, "cli-argv.json"), "utf8")),
    ).toEqual(["--session", named ? "PRIVATE_SESSION" : "default", ...passed]);
    for (const receipt of [result.started, result.finished]) {
      expect(commandClass(receipt)).toBe(category);
      expect(receipt.action).toBe(action);
    }
    // Only the latest-command receipt carries it, never the sticky open/close records.
    for (const sticky of [result.open, result.close])
      expect(sticky ?? {}).not.toHaveProperty("k1");
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|"wait"/);
    expect(result.leftovers).toBe(0);
  },
);

it("records a gated command's declared category without admitting it", () => {
  const blocked = exercise(root, 0, false, ["wait", "PRIVATE_ARG"], true);
  expect(blocked.status).toBe(75);
  expect(blocked.started).toBeNull(); // CLI was not admitted.
  expect(blocked.finished).toMatchObject({ phase: "completed", exit: 75 });
  expect(commandClass(blocked.finished)).toBe("wait");
  expect(blocked.verify_required).toBe(true);
  const resumed = exercise(root, 0, false, ["snapshot", "-i"]);
  expect(resumed.status).toBe(0);
  expect(commandClass(resumed.finished)).toBe("snapshot");
  expect(resumed.verify_required).toBe(false);
  expect(JSON.stringify([blocked, resumed])).not.toContain("PRIVATE");
});

it("adds the category beside a maximal private identity within the 512-byte reader cap", () => {
  const result = exercise(
    root,
    0,
    false,
    defaultArgs,
    false,
    "PRIVATE_ENV",
    true,
    statLine("18446744073709551615"),
  );
  // Every existing field, including the identity, is retained.
  expect(result.started).toMatchObject({
    idle_env: "unparsed",
    history: [1, false, false],
    process: [1, result.wrapper_pid, "18446744073709551615"],
  });
  expect(commandClass(result.started)).toBe("open");
  expect(result.started_bytes).toBeLessThanOrEqual(512);
});

it.each<[string[]]>([
  [["eval", "PRIVATE_CODE"]],
  [["--session", "PRIVATE_SESSION", "eval", "PRIVATE_CODE"]],
  [["eval", "PRIVATE_CODE", "--session", "PRIVATE_SESSION"]],
  [["eval", "PRIVATE --help -V CODE"]],
])(
  "declares a running plain eval only on its STARTED receipt for %j",
  (args) => {
    const result = exercise(root, 37, false, args);
    expect(result.status).toBe(37);
    expect([result.stdout, result.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
    expect(
      JSON.parse(readFileSync(path.join(root, "cli-argv.json"), "utf8")),
    ).toEqual(normalizedArgv(args));
    // Appended last, beside the unchanged generic category.
    expect(result.started).toMatchObject({
      phase: "started",
      action: "other",
      k1: 6,
      e1: 1,
    });
    expect(Object.keys(result.started).at(-1)).toBe("e1");
    // Never on the completed record, nor carried into the next STARTED receipt.
    expect(result.finished).toMatchObject({ phase: "completed", exit: 37 });
    expect(result.finished).not.toHaveProperty("e1");
    const next = exercise(root, 0, false, snapshotArgs);
    expect(next.started).not.toHaveProperty("e1");
    expect(result.open).toBeNull();
    expect(JSON.stringify([result, next])).not.toMatch(
      /PRIVATE|CODE|"eval"|--help/,
    );
    expect(result.leftovers).toBe(0);
  },
);

it("marks only the running eval --stdin declaration without keeping its arguments", () => {
  const result = exercise(root, 37, false, ["eval", "--stdin"]);
  expect(result.started).toMatchObject({
    phase: "started",
    action: "other",
    k1: 6,
    e1: 2,
  });
  expect(result.started_bytes).toBeLessThanOrEqual(512);
  expect(result.finished).not.toHaveProperty("e1");
  expect(JSON.stringify(result)).not.toMatch(/eval|--stdin|PRIVATE/);
  expect(result.status).toBe(37);
});

it.each<[string[]]>([
  [["eval"]],
  [["eval", ""]],
  [["eval", "--help"]],
  [["eval", "-h"]],
  [["eval", "--version"]],
  [["eval", "-b", "PRIVATE_CODE"]],
  [["eval", "--stdin", "PRIVATE_EXTRA"]],
  [["--json", "eval", "--stdin"]],
  [["eval", "-PRIVATE_CODE"]],
  [["eval", "PRIVATE_CODE", "PRIVATE_EXTRA"]],
  [["eval", "PRIVATE_CODE", "--json"]],
  [["--headed", "eval", "PRIVATE_CODE"]],
  [["--session", "PRIVATE_SESSION", "--json", "eval", "PRIVATE_CODE"]],
  [["PRIVATE_PREFIX", "eval", "PRIVATE_CODE"]],
  [["EVAL", "PRIVATE_CODE"]],
  [["evaluate", "PRIVATE_CODE"]],
  [["wait", "12000"]],
  [["--version"]],
])("does not declare a plain eval for %j", (args) => {
  const result = exercise(root, 0, false, args);
  expect(result.status).toBe(0);
  expect([result.stdout, result.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
  expect(
    JSON.parse(readFileSync(path.join(root, "cli-argv.json"), "utf8")),
  ).toEqual(normalizedArgv(args));
  for (const receipt of [result.started, result.finished])
    expect(receipt).not.toHaveProperty("e1");
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
});

it("omits the eval declaration before any existing field at the private 512-byte cap", () => {
  const evalCall = (atDigits?: number) =>
    exercise(
      root,
      0,
      false,
      ["eval", "PRIVATE_CODE"],
      false,
      undefined,
      true,
      false, // Keep the size independent of PID digits on Linux.
      false,
      { atDigits },
    );
  const withoutAt = ({ at: _at, ...rest }: Record<string, unknown>) => rest;
  // Later STARTED receipts carry this same-session result; size against that shape.
  evalCall();
  const calibration = evalCall();
  expect(calibration.started).toMatchObject({ k1: 6, lr: [1, 0, 0], e1: 1 });
  // Python's default separators: `, "e1": 1`.
  const declarationBytes = Buffer.byteLength(', "e1": 1');
  const fits = 13 + 512 - calibration.started_bytes;
  const exact = evalCall(fits);
  expect(exact.status).toBe(0);
  expect(exact.started_bytes).toBe(512); // Exactly at the cap, e1 still fits.
  expect(exact.started.e1).toBe(1);
  const over = evalCall(fits + 1);
  expect(over.status).toBe(0);
  expect([over.stdout, over.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
  expect(over.started_bytes).toBe(512 - declarationBytes + 1);
  expect(over.started).not.toHaveProperty("e1");
  // Every preexisting field, including the identity, k1 and lr, is retained unchanged.
  const { e1: _e1, ...previous } = withoutAt(calibration.started);
  // The private identity differs per process; only its presence is compared.
  const { process: calibrationProcess, ...comparable } = previous;
  const { process: overProcess, ...overRest } = withoutAt(over.started);
  expect(overRest).toEqual(comparable);
  expect(overProcess === undefined).toBe(calibrationProcess === undefined);
  expect(over.leftovers).toBe(0);
});

/** One wrapped call with a controlled monotonic clock ("start,end" or "fail"). */
const timedCall = (exitCode: number, args: string[], monotonic?: string) =>
  exercise(
    root,
    exitCode,
    false,
    args,
    false,
    undefined,
    true,
    undefined,
    false,
    { monotonic },
  );
const snapshotArgs = ["--session", "PRIVATE_SESSION", "snapshot", "-i"];
/** Decode a private result tuple with the daemon helper's wire tables. */
const decodedResult = (receipt: { lr?: number[] } | null) =>
  receipt?.lr && [
    BROWSER_WRAPPER_RESULTS[receipt.lr[1]],
    BROWSER_WRAPPER_RESULT_ELAPSED[receipt.lr[2]],
  ];

it.each<[number, string]>([
  [0, "exit_zero"],
  [37, "exit_nonzero"],
  // An executed CLI's own 75 is its return, not the verification gate.
  [75, "exit_nonzero"],
  [-15, "signal"],
])(
  "records the wrapped CLI's own exit %s and monotonic elapsed only on its completed receipt",
  (exitCode, result) => {
    const call = timedCall(exitCode, defaultArgs, "100,112.5");
    if (exitCode >= 0) expect(call.status).toBe(exitCode);
    expect([call.stdout, call.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
    expect(call.finished).toMatchObject({ phase: "completed", exit: exitCode });
    expect(decodedResult(call.finished)).toEqual([result, "lt30s"]);
    // The initialized root has no preceding wrapper result to carry.
    expect(call.started).not.toHaveProperty("lr");
    // Never on the sticky OPEN record.
    expect(call.open).not.toHaveProperty("lr");
    expect(JSON.stringify(call)).not.toContain("PRIVATE");
    expect(call.leftovers).toBe(0);
  },
);

it.each<[string, string]>([
  ["0,0.999", "lt1s"],
  ["0,1", "lt10s"],
  ["0,9.999", "lt10s"],
  ["0,10", "lt30s"],
  ["0,30", "lt60s"],
  ["0,60", "lt5m"],
  ["0,299.999", "lt5m"],
  ["0,300", "older"],
  ["0,86400", "older"],
])("buckets monotonic elapsed %s as %s", (clock, bucket) => {
  const call = timedCall(0, snapshotArgs, clock);
  expect(call.status).toBe(0);
  expect(decodedResult(call.finished)).toEqual(["exit_zero", bucket]);
});

it.each(["fail", "5,4", "0,inf", "0,nan"])(
  "keeps an unusable monotonic clock (%s) unmeasured without changing the CLI result",
  (clock) => {
    const call = timedCall(37, defaultArgs, clock);
    expect(call.status).toBe(37);
    expect([call.stdout, call.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
    expect(call.finished).toMatchObject({ phase: "completed", exit: 37 });
    expect(call.finished).not.toHaveProperty("lr");
    // Nothing is invented for the next wrapper either.
    const next = timedCall(0, snapshotArgs, "0,0.5");
    expect(next.started).not.toHaveProperty("lr");
    expect(decodedResult(next.finished)).toEqual(["exit_zero", "lt1s"]);
  },
);

it("carries only the immediately preceding same-session result onto the next STARTED receipt", () => {
  const first = timedCall(37, defaultArgs, "0,45");
  expect(decodedResult(first.finished)).toEqual(["exit_nonzero", "lt60s"]);
  // The fixture CLI observes the receipt while the next wrapped call runs.
  const second = timedCall(0, snapshotArgs, "0,0.2");
  expect(second.started).toMatchObject({ phase: "started", lr: [1, 1, 3] });
  expect(decodedResult(second.finished)).toEqual(["exit_zero", "lt1s"]);
  const other = timedCall(0, ["--session", "OTHER_PRIVATE", "snapshot"], "0,2");
  expect(other.started).not.toHaveProperty("lr");
  expect(decodedResult(other.finished)).toEqual(["exit_zero", "lt10s"]);
  // The latest wrapper was another session's, so no selected result is carried.
  const back = timedCall(0, snapshotArgs, "0,0.2");
  expect(back.started).not.toHaveProperty("lr");
  expect(JSON.stringify([first, second, other, back])).not.toContain("PRIVATE");
});

it("does not carry a result past a wrapper that ended without a completion record", () => {
  timedCall(37, defaultArgs, "0,45");
  const running = timedCall(0, snapshotArgs, "0,0.2");
  expect(running.started.lr).toEqual([1, 1, 3]);
  // The next wrapper finds only that wrapper's STARTED record, as after a kill.
  writeFileSync(
    path.join(root, "wrapper-receipt.json"),
    JSON.stringify(running.started),
  );
  const next = timedCall(0, snapshotArgs, "0,0.2");
  expect(next.started).not.toHaveProperty("lr");
  expect(decodedResult(next.finished)).toEqual(["exit_zero", "lt1s"]);
});

it("records the verification gate distinctly and carries it to the admitted snapshot", () => {
  const blocked = exercise(
    root,
    0,
    false,
    ["open", "PRIVATE_TARGET"],
    true,
    undefined,
    true,
    undefined,
    false,
    { monotonic: "0,0.5" },
  );
  expect(blocked.status).toBe(75);
  expect(blocked.started).toBeNull(); // CLI was not admitted.
  expect(blocked.finished).toMatchObject({ phase: "completed", exit: 75 });
  expect(decodedResult(blocked.finished)).toEqual([
    "verification_gate",
    "lt1s",
  ]);
  expect(blocked.verify_required).toBe(true);
  const resumed = timedCall(0, ["snapshot", "-i"], "0,2");
  expect(resumed.status).toBe(0);
  expect(resumed.started.lr).toEqual([1, 3, 0]);
  expect(decodedResult(resumed.finished)).toEqual(["exit_zero", "lt10s"]);
  expect(resumed.verify_required).toBe(false);
});

const completedReceipt = {
  v: 1,
  open_receipt_support: 1,
  close_receipt_support: 1,
  close_all: false,
  session_key: createHash("sha256").update("PRIVATE_SESSION").digest("hex"),
  action: "other",
  phase: "completed",
  exit: 0,
  at: 1,
  history: [1, true, false],
  k1: 6,
  lr: [1, 1, 3],
};

it.each<[string, Record<string, unknown>, number?]>([
  ["a valid same-session completion", {}],
  ["a legacy writer", { lr: undefined }],
  ["an unknown result", { lr: [1, 4, 0] }],
  ["an unknown elapsed bucket", { lr: [1, 0, 6] }],
  ["a negative code", { lr: [1, -1, 0] }],
  ["another version", { lr: [2, 0, 0] }],
  ["a boolean code", { lr: [1, true, 0] }],
  ["a fractional code", { lr: [1, 0.5, 0] }],
  ["a short tuple", { lr: [1, 0] }],
  ["a long tuple", { lr: [1, 0, 0, 0] }],
  ["a string", { lr: "PRIVATE" }],
  ["a STARTED receipt", { phase: "started", exit: null }],
  ["another receipt version", { v: 2 }],
  ["another session", { session_key: "a".repeat(64) }],
  ["a group-readable receipt", {}, 0o640],
])(
  "validates %s before carrying a preceding result",
  (name, override, mode = 0o600) => {
    const file = path.join(root, "wrapper-receipt.json");
    writeFileSync(file, JSON.stringify({ ...completedReceipt, ...override }));
    chmodSync(file, mode);
    const call = timedCall(0, snapshotArgs, "0,0.2");
    expect(call.status).toBe(0);
    expect([call.stdout, call.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
    if (name === "a valid same-session completion")
      expect(call.started.lr).toEqual([1, 1, 3]);
    else expect(call.started).not.toHaveProperty("lr");
    // A rejected result never disturbs the existing history observation.
    if (mode === 0o600) expect(call.started.history).toEqual([1, true, false]);
    else expect(call.started).not.toHaveProperty("history");
    expect(decodedResult(call.finished)).toEqual(["exit_zero", "lt1s"]);
    expect(JSON.stringify(call)).not.toContain("PRIVATE");
  },
);

it("omits the result before any existing field at the private 512-byte cap", () => {
  const receiptBytes = () =>
    readFileSync(path.join(root, "wrapper-receipt.json")).byteLength;
  const withoutAt = ({ at: _at, ...rest }: Record<string, unknown>) => rest;
  const call = (atDigits?: number) =>
    exercise(
      root,
      0,
      false,
      snapshotArgs,
      false,
      undefined,
      true,
      undefined,
      false,
      { atDigits },
    );
  const calibration = call();
  expect(calibration.finished.lr).toEqual([1, 0, expect.any(Number)]);
  // Python's default separators: `, "lr": [1, 0, 0]`.
  const resultBytes = Buffer.byteLength(', "lr": [1, 0, 0]');
  // Size the receipt through its millisecond timestamp's digit count.
  const fits = 13 + 512 - receiptBytes();
  const exact = call(fits);
  expect(exact.status).toBe(0);
  expect(receiptBytes()).toBe(512); // Exactly at the cap, the result still fits.
  expect(exact.finished.lr).toEqual([1, 0, expect.any(Number)]);
  const over = call(fits + 1);
  expect(over.status).toBe(0);
  expect([over.stdout, over.stderr]).toEqual(["CLI_OUT\n", "CLI_ERR\n"]);
  expect(receiptBytes()).toBe(512 - resultBytes + 1);
  expect(over.finished).not.toHaveProperty("lr");
  // Every preexisting field, including k1 and history, is retained unchanged.
  const { lr: _lr, ...previous } = withoutAt(calibration.finished);
  expect(withoutAt(over.finished)).toEqual(previous);
  expect(over.leftovers).toBe(0);
});

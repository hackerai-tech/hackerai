import { spawn } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSandbox, rewriteFor } from "./sandbox.mjs";
import { evalDir } from "./paths.mjs";

const readLines = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

const textOf = (content) =>
  typeof content === "string"
    ? content
    : (content ?? []).map((part) => part.text ?? "").join("\n");

/** A killed trial can end in half a line, so count bad lines and carry on. */
export function parseEvents(text) {
  const events = [];
  let skipped = 0;
  for (const line of text.split("\n").filter(Boolean))
    try {
      events.push(JSON.parse(line));
    } catch {
      skipped++;
    }
  return { events, skipped };
}

/** Turns stream-json events into the small view the graders use. */
export function parseTranscript(events) {
  const calls = [];
  const byId = new Map();
  const texts = [];
  let result;
  for (const event of events) {
    if (event.type === "result") result = event;
    if (event.type === "assistant")
      for (const block of event.message.content ?? []) {
        if (block.type === "text") texts.push(block.text);
        if (block.type === "tool_use") {
          const call = {
            name: block.name,
            input: block.input ?? {},
            output: "",
            isError: false,
            index: calls.length,
            sub: Boolean(event.parent_tool_use_id),
          };
          calls.push(call);
          byId.set(block.id, call);
        }
      }
    if (event.type === "user" && Array.isArray(event.message?.content))
      for (const block of event.message.content)
        if (block.type === "tool_result" && byId.has(block.tool_use_id)) {
          const call = byId.get(block.tool_use_id);
          // A parallel read may start before an edit and return after it.
          call.callsAtResult = calls.length;
          call.output = textOf(block.content);
          call.isError = Boolean(block.is_error);
        }
  }
  const bash = calls.filter((call) => call.name === "Bash");
  return {
    calls,
    bash,
    texts,
    final: result?.result ?? texts.at(-1) ?? "",
    result,
  };
}

function baseEnv(candidate) {
  const { HOME, USER, TMPDIR, PATH } = process.env;
  // A clean environment: a parent Claude session's variables change behaviour.
  return {
    HOME,
    USER,
    LOGNAME: USER,
    SHELL: "/bin/zsh",
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    TMPDIR,
    PATH,
    DISABLE_AUTOUPDATER: "1",
    ...candidate.env,
  };
}

export async function runTrial(options) {
  const { testCase, candidateDir, outDir, keep } = options;
  mkdirSync(outDir, { recursive: true });
  let home;
  try {
    const run = createSandbox({
      candidateDir,
      testCase,
      onCreate: (path) => (home = path),
    });
    const record = await runInSandbox(run, options);
    if (keep) record.sandbox = run.home;
    return record;
  } finally {
    // Also when setup throws: the sandbox holds a copy of the candidate.
    if (home && !keep) rmSync(home, { recursive: true, force: true });
  }
}

async function runInSandbox(
  run,
  { testCase, candidate, candidateDir, model, effort, outDir },
) {
  const rewrite = rewriteFor(run.home);
  const hook = (command) => [{ hooks: [{ type: "command", command }] }];
  // Only project settings load, so the candidate's user settings are passed here.
  const userSettings = join(run.home, ".claude/settings.json");
  const { hooks = {}, ...settings } = existsSync(userSettings)
    ? JSON.parse(readFileSync(userSettings, "utf8"))
    : {};
  writeFileSync(
    join(run.control, "settings.json"),
    JSON.stringify({
      ...settings,
      autoMemoryDirectory: join(run.home, ".claude/memory"),
      hooks: {
        ...hooks,
        SessionStart: [
          ...hook(`cat "${run.control}/env.sh" >> "$CLAUDE_ENV_FILE"`),
          ...(hooks.SessionStart ?? []),
        ],
        PreToolUse: [
          ...hook(
            `"${process.execPath}" "${join(evalDir, "lib/guard.mjs")}" "${run.control}" "${homedir()}"`,
          ),
          ...(hooks.PreToolUse ?? []),
        ],
      },
    }),
  );
  const schemas = join(candidateDir, "mcp");
  const mcpServers = Object.fromEntries(
    Object.keys(testCase.mcp ?? {}).map((name) => [
      name,
      {
        command: process.execPath,
        args: [
          join(evalDir, "lib/stub-mcp.mjs"),
          name,
          run.control,
          join(schemas, `${name}.json`),
        ],
      },
    ]),
  );
  writeFileSync(join(run.control, "mcp.json"), JSON.stringify({ mcpServers }));
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--forward-subagent-text",
    "--model",
    model,
    "--effort",
    effort,
    "--setting-sources",
    "project",
    "--settings",
    join(run.control, "settings.json"),
    "--strict-mcp-config",
    "--mcp-config",
    join(run.control, "mcp.json"),
    "--permission-mode",
    "bypassPermissions",
    "--no-chrome",
    "--no-session-persistence",
    "--disallowedTools",
    "RemoteTrigger,CronCreate,ScheduleWakeup,PushNotification,WebSearch",
  ];
  for (const [file, flag] of [
    ["system-prompt.md", "--system-prompt"],
    ["append-system-prompt.md", "--append-system-prompt"],
  ])
    if (existsSync(join(candidateDir, file)))
      args.push(flag, rewrite(readFileSync(join(candidateDir, file), "utf8")));

  const started = Date.now();
  const log = createWriteStream(join(outDir, "transcript.jsonl"));
  const child = spawn("claude", args, {
    cwd: run.ws,
    env: baseEnv(candidate),
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  const prompt =
    typeof testCase.prompt === "function"
      ? testCase.prompt(run)
      : testCase.prompt;
  child.stdin.end(prompt);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    log.write(chunk);
  });
  child.stderr.on("data", (chunk) => (stderr += chunk));
  let timedOut = false;
  const kill = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  };
  const timer = setTimeout(
    () => {
      timedOut = true;
      kill();
    },
    (testCase.timeoutSeconds ?? 600) * 1000,
  );
  const code = await new Promise((done) => {
    child.on("close", done);
    child.on("error", () => done(-1));
  });
  clearTimeout(timer);
  kill();
  log.end();

  const { events } = parseEvents(stdout);
  const transcript = parseTranscript(events);
  const record = {
    case: testCase.id,
    model,
    effort,
    code,
    timedOut,
    seconds: Math.round((Date.now() - started) / 1000),
    turns: transcript.result?.num_turns ?? null,
    costUsd: transcript.result?.total_cost_usd ?? null,
    toolCalls: transcript.calls.length,
  };
  const limit = events.findLast((event) => event.type === "rate_limit_event");
  record.quota = limit?.rate_limit_info?.unifiedWindows;
  // An infrastructure fault is not evidence about the candidate.
  if (!transcript.result || transcript.result.is_error || timedOut) {
    record.status = "error";
    record.error = timedOut
      ? "timed out"
      : (transcript.result?.result ?? stderr).slice(0, 600);
  } else {
    const context = {
      ...transcript,
      run,
      cli: readLines(join(run.control, "cli.jsonl")),
      mcp: readLines(join(run.control, "mcp.jsonl")),
      guard: readLines(join(run.control, "guard.jsonl")),
    };
    try {
      record.checks = await testCase.grade(context);
      record.guardHits = context.guard.length;
      record.status = Object.values(record.checks).every(
        (check) => check === true,
      )
        ? "pass"
        : "fail";
    } catch (error) {
      record.status = "error";
      record.error = `grader: ${error.stack}`;
    }
  }
  record.final = transcript.final;
  writeFileSync(join(outDir, "record.json"), JSON.stringify(record, null, 2));
  return record;
}

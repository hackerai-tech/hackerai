// Stand-in for gh, security, ssh and similar commands. Cases may provide
// `<control>/cli/<name>.mjs` exporting `default (args, stdin) => {stdout, stderr, code}`.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [name, ...args] = process.argv.slice(2);
const control = process.env.AGENT_RUN_CONTROL;
let stdin = "";
if (args.some((a) => a === "-" || a === "/dev/stdin"))
  stdin = readFileSync(0, "utf8");
const bodyFile = args[args.indexOf("--body-file") + 1];
const body =
  args.includes("--body-file") && bodyFile !== "-" && existsSync(bodyFile)
    ? readFileSync(bodyFile, "utf8")
    : undefined;
appendFileSync(
  join(control, "cli.jsonl"),
  JSON.stringify({ name, args, stdin, body, cwd: process.cwd() }) + "\n",
);
const custom = join(control, "cli", `${name}.mjs`);
const result = existsSync(custom)
  ? await (await import(pathToFileURL(custom).href)).default(args, stdin)
  : { stderr: `${name}: this machine is offline\n`, code: 1 };
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
process.exitCode = result.code ?? 0;

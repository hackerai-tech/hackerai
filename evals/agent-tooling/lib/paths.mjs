import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const evalDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const repoRoot = resolve(evalDir, "../..");

// Candidates hold private instructions, so they live outside this public repo.
export const stateDir =
  process.env.AGENT_EVAL_STATE ??
  join(homedir(), ".config/hackerai/agent-tooling-eval");
export const candidatesDir = join(stateDir, "candidates");
export const resultsDir = join(stateDir, "results");

// Trials must run outside $HOME and outside temp directories. Claude Code
// ignores CLAUDE.md under temp directories, and anything below $HOME would
// also load the operator's real ~/.claude/CLAUDE.md. The neutral name keeps
// the word "eval" out of the paths the agent sees.
export const sandboxRoot =
  process.env.AGENT_EVAL_SANDBOX ?? "/Users/Shared/hai-workspaces";

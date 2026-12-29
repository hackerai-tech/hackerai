# Agent tooling eval

Replays failures that coding agents hit in real HackerAI sessions, using Claude
Code itself (`claude -p`, your subscription login) and an editable copy of
everything the agent reads: system prompt additions, global and repository
instructions, memory, skills, hooks, access helpers and MCP tool descriptions.

macOS only. The Linear, PostHog and Vercel helper cases also need the Python that
Codex bundles in `~/.cache/codex-runtimes/`. Trials run real shell commands with permission prompts off, inside a
throwaway home under `/Users/Shared/hai-workspaces`. Service CLIs, the Keychain,
MCP servers and network access are stubbed, and a hook denies commands that name
your real home. That is a guard against accidents, not a security boundary.

## Use

```sh
cd evals/agent-tooling
node snapshot.mjs baseline                 # copy the live configuration once
node run.mjs --list                        # cases and their suites
node run.mjs --cases failing -n 4          # score the baseline
node snapshot.mjs my-idea --from baseline  # then edit the files it prints
node run.mjs -c my-idea --cases failing,guard,held-out -n 4 -j 8
node show.mjs <result>/<case>.<trial>      # read one transcript
node apply.mjs my-idea                     # diff against the live files
node apply.mjs my-idea --write             # install, keeping a backup
```

To include your memory and access-helper folders in a snapshot, list them in
`~/.config/hackerai/agent-tooling-eval/snapshot.json`; `snapshot.mjs` shows the
format. Hooks are copied from your Claude Code settings, with the scripts in
`~/.claude/hooks/`; hook scripts kept anywhere else are not.

Candidates and results hold private instructions, so they live in
`~/.config/hackerai/agent-tooling-eval`, never in this repository.

| In a candidate                | Becomes                                       |
| ----------------------------- | --------------------------------------------- |
| `append-system-prompt.md`     | The T3 Code prompt, from a recorded request   |
| `system-prompt.md` (optional) | A replacement for Claude Code's own prompt    |
| `home/`                       | Global `CLAUDE.md`, hooks, memory, helpers    |
| `repo/`                       | `AGENTS.md`, PR template and other repo files |
| `skills/`                     | Every skill the agent can load                |
| `mcp/*.json`                  | Tool names, descriptions and schemas          |

## Suites

- `failing`: failed in real sessions and fails again with the baseline.
- `guard`: failed in real sessions but current models now pass. Must not regress.
- `held-out`: the same failures with different tasks. Use these only to check that
  an improvement generalises; do not edit a candidate to fit them.

## Add a case

Add an object to a file in `cases/`: a `prompt` in the user's words, an optional
`setup` that writes the workspace, stub services in `cli` and `mcp` with their `data`, and `grade`,
which returns `true` or a short reason for each check. Cases must be synthetic: no
customer data, production numbers or private wording.

Read several transcripts before trusting a new grader. A check should fail only
for the failure it names, and a stub should return the real service's error text.
Compare at least four trials; one trial says little.

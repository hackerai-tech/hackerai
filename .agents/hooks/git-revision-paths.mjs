#!/usr/bin/env node
// Claude Code PreToolUse hook for Bash. zsh reads the `:l` in `git show $REV:lib/x`
// as a lowercase modifier, even inside double quotes, so git receives `<sha>ib/x`.
// Rewrites `$REV:path` to `${REV}:path` in git commands and touches nothing else.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function braceRevisions(command) {
  let quote = "";
  let result = "";
  let segment = "";
  // Each ( ... ) or $( ... ) starts with fresh quoting, then resumes the outer one.
  const outer = [];
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    const opens = char === "(" && (!quote || /(^|[^\\])\$$/.test(result));
    if (quote === "'") {
      if (char === "'") quote = "";
    } else if (char === "\\") {
      result += char + (command[i + 1] ?? "");
      segment += "  ";
      i++;
      continue;
    } else if (opens) {
      outer.push({ quote, segment });
      quote = segment = "";
      result += char;
      continue;
    } else if (char === ")" && !quote && outer.length) {
      ({ quote, segment } = outer.pop());
      result += char;
      continue;
    } else if (char === '"') quote = quote ? "" : '"';
    else if (char === "'" && !quote) quote = "'";
    else if (/[;|&\n]/.test(char) && !quote) segment = "";
    else if (char === "$" && /(^|[\s`])git\s/.test(segment)) {
      const match = /^\$([A-Za-z_]\w*):(?=[\w.[$])/.exec(command.slice(i));
      if (match) {
        result += `\${${match[1]}}:`;
        segment += match[0];
        i += match[0].length - 1;
        continue;
      }
    }
    result += char;
    segment += char;
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { tool_input: input = {} } = JSON.parse(readFileSync(0, "utf8"));
  const command = braceRevisions(input.command ?? "");
  if (command !== input.command)
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: { ...input, command },
        },
      }),
    );
}

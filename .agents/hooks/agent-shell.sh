#!/bin/sh
# Claude Code SessionStart hook. Agents write bash; their commands run in zsh.
# Interactive shells are unaffected: only the agent's own commands read this file.
[ -n "$CLAUDE_ENV_FILE" ] || exit 0
cat >> "$CLAUDE_ENV_FILE" <<'ENV'
if [ -n "$ZSH_VERSION" ]; then
  # An unmatched word such as --include=*.ts reaches the command instead of
  # cancelling it, and $FILES or $CMD splits into words, as in bash.
  setopt NO_NOMATCH SH_WORD_SPLIT
  # Claude Code backs grep with ugrep, whose default engine refuses the large
  # repeats used to show text around a match: grep -oE '.{0,200}term.{0,200}'.
  # Its Perl engine accepts them.
  if [ -n "${functions[grep]}" ] && [ -z "${functions[_agent_grep]}" ]; then
    functions[_agent_grep]="${functions[grep]}"
    grep() {
      if [[ "$*" == *'.{'[0-9]*,[0-9]* ]]; then
        local -a words
        local word options=1
        for word in "$@"; do
          if [[ "$word" == -- ]]; then
            options=
          elif [[ -n "$options" && "$word" =~ '^-[^-ABCDdefm]*E[^-ABCDdefm]*$' ]]; then
            word="${word//E/P}"
          fi
          words+=("$word")
        done
        _agent_grep "${words[@]}"
      else
        _agent_grep "$@"
      fi
    }
  fi
fi
true
ENV

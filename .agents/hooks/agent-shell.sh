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
        local word flags rest options=1 argument=
        for word in "$@"; do
          if [[ -n "$argument" ]]; then
            argument=
          elif [[ "$word" == -- ]]; then
            options=
          elif [[ -n "$options" && "$word" == (--regexp|--file) ]]; then
            argument=1
          elif [[ -n "$options" && "$word" == -[^-]* ]]; then
            # The first of these flags takes the rest of the word, or the next
            # word, as its value. Only the flags before it select the engine.
            flags="${word%%[ABCDdefm]*}"
            rest="${word#"$flags"}"
            word="${flags//E/P}$rest"
            [[ ${#rest} == 1 ]] && argument=1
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

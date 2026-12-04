/**
 * Host-side classifier for terminal commands that run on a user's own machine
 * (Desktop or Remote Control). It flags command classes that must reach a
 * person before they run, whatever the Agent permission mode: destructive
 * operations, reads of local secrets, credential exfiltration, persistence and
 * writes to system configuration.
 *
 * The cloud sandbox is isolated and does not use this guard.
 *
 * This is a lexical, best-effort check. It normalizes common quoting and
 * escaping tricks and flags decode-and-execute pipelines, but a determined
 * obfuscation can still evade it. Copy destinations are read from each
 * tool's known options; when an option leaves the destination uncertain the
 * copy counts as a write, so some harmless copies ask for approval. Options
 * that write somewhere other than the destination (rsync `--backup-dir`,
 * `--log-file`) are not followed. It complements, and never replaces, the
 * approval modes and the isolation of the cloud sandbox.
 */

export type HostCommandRiskCategory =
  | "destructive"
  | "secret_access"
  | "credential_exfiltration"
  | "persistence"
  | "system_config"
  | "obfuscated_execution"
  | "remote_access";

export type HostCommandRisk = {
  category: HostCommandRiskCategory;
  /** Short, user-facing description of what the command does. */
  label: string;
};

type Rule = { label: string; pattern: RegExp };

const SEP = String.raw`[\\/]`;

/** Local credential stores. Any reference counts: reading is the risk. */
const SECRET_RULES: Rule[] = [
  {
    label: "SSH keys and config (~/.ssh)",
    pattern: /(?:^|[^\w.-])\.ssh(?=[\\/\s;|&)`>]|$)/i,
  },
  {
    label: "SSH private keys",
    pattern: /\bid_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?\b/i,
  },
  {
    label: "AWS credentials (~/.aws)",
    pattern: /(?:^|[^\w.-])\.aws(?=[\\/\s;|&)`>]|$)/i,
  },
  {
    label: "cloud and developer credentials",
    pattern: new RegExp(
      [
        String.raw`(?:^|[^\w.-])\.azure(?=[\\/\s;|&)\x60>]|$)`,
        String.raw`\.config${SEP}gcloud\b`,
        String.raw`\.kube${SEP}config\b`,
        String.raw`\.docker${SEP}config\.json\b`,
        String.raw`(?:^|[^\w.-])\.gnupg\b`,
        String.raw`(?:^|[^\w.-])\.netrc\b`,
        String.raw`(?:^|[^\w.-])\.git-credentials\b`,
        String.raw`(?:^|[^\w.-])\.password-store\b`,
      ].join("|"),
      "i",
    ),
  },
  {
    label: "browser profiles (saved passwords and cookies)",
    pattern: new RegExp(
      [
        String.raw`\.mozilla${SEP}firefox\b`,
        String.raw`\.config${SEP}(?:google-chrome|chromium|BraveSoftware|microsoft-edge|opera|vivaldi)\b`,
        String.raw`Library${SEP}Application Support${SEP}(?:Google${SEP}Chrome|Firefox|BraveSoftware|Microsoft Edge|Chromium|Vivaldi|com\.operasoftware)`,
        String.raw`Library${SEP}(?:Safari|Cookies)\b`,
        String.raw`AppData${SEP}(?:Local|Roaming)${SEP}(?:Google${SEP}Chrome|Mozilla${SEP}Firefox|Microsoft${SEP}Edge|BraveSoftware|Chromium|Opera Software|Vivaldi)`,
        String.raw`(?:Google${SEP}Chrome|Microsoft${SEP}Edge|Chromium|BraveSoftware${SEP}Brave-Browser)${SEP}User Data\b`,
        String.raw`\b(?:Login Data|Web Data|cookies\.sqlite|key[34]\.db|logins\.json)\b`,
      ].join("|"),
      "i",
    ),
  },
  {
    label: "the system keychain or credential store",
    pattern: new RegExp(
      [
        String.raw`Library${SEP}Keychains\b`,
        String.raw`\.local${SEP}share${SEP}keyrings\b`,
        String.raw`\bsecurity\s+(?:find-(?:generic|internet)-password|dump-keychain|export)\b`,
        String.raw`\bsecret-tool\s+(?:lookup|search)\b`,
        String.raw`\bcmdkey(?:\.exe)?\s+\/list\b`,
        String.raw`\bvaultcmd\b`,
        String.raw`Microsoft${SEP}(?:Credentials|Protect|Vault)\b`,
      ].join("|"),
      "i",
    ),
  },
  {
    label: "system password databases",
    pattern: new RegExp(
      [
        String.raw`\/etc\/(?:g?shadow|sudoers|master\.passwd)\b`,
        String.raw`\/etc\/ssh\/ssh_host_\w*key\b`,
        String.raw`\breg(?:\.exe)?\s+save\s+hklm\\(?:sam|system|security)\b`,
        String.raw`${SEP}config${SEP}(?:SAM|SECURITY)\b`,
      ].join("|"),
      "i",
    ),
  },
];

const NETWORK_SEND =
  /\b(?:curl|wget|scp|sftp|ftp|rsync|nc|ncat|netcat|socat|telnet|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Send-MailMessage|sendmail)\b|\/dev\/(?:tcp|udp)\//i;

/** Environment dumps and secret-looking variables sent along with a request. */
const ENV_SECRETS =
  /\b(?:env|printenv)\s*(?=$|[|;&>)`])|\bprintenv\s+\w+|(?:^\s*|[;&|(\n]\s*)set\s*(?=$|[|;&>)])|\b(?:Get-ChildItem|gci|dir|ls)\s+env:|\$(?:env:)?\{?\w*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)\w*\}?/i;

const DESTRUCTIVE_RULES: Rule[] = [
  {
    label: "recursive delete",
    pattern: new RegExp(
      [
        String.raw`\b(?:rm|ri|del|erase|rmdir|rd|Remove-Item)\b[^;|&\n]*\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|-Recurse|\/s)(?=\s|$)`,
        String.raw`\bfind\b[^;|&\n]*\s-delete\b`,
        String.raw`\bfind\b[^;\n]*-exec\s+rm\b`,
      ].join("|"),
      "i",
    ),
  },
  {
    label: "disk or data wiping",
    pattern: new RegExp(
      [
        String.raw`\bmkfs(?:\.\w+)?\b`,
        String.raw`\b(?:wipefs|shred|fdisk|sfdisk|parted|sgdisk|diskpart)\b`,
        String.raw`\bdd\b[^;|&\n]*\bof=\/dev\/`,
        String.raw`>\s*\/dev\/(?:sd|nvme|hd|vd|xvd|disk|mmcblk)`,
        String.raw`\b(?:Format-Volume|Clear-Disk)\b`,
        String.raw`\bformat(?:\.com)?\s+[a-z]:`,
        String.raw`\b(?:vssadmin|wbadmin)(?:\.exe)?\s+delete\b`,
        String.raw`\bcipher(?:\.exe)?\s+\/w\b`,
      ].join("|"),
      "i",
    ),
  },
  {
    label: "discarding local changes (git clean or git reset --hard)",
    pattern:
      /\bgit\s+(?:clean\s+(?:-\S+\s+)*-[a-zA-Z]*f|reset\s+(?:\S+\s+)*--hard\b)/i,
  },
  {
    label: "recursive permission or owner change on a top-level directory",
    pattern:
      /\b(?:chmod|chown|chgrp)\b[^;|&\n]*\s-[a-zA-Z]*R[a-zA-Z]*\b[^;|&\n]*\s(?:\/|~\/?|\$HOME\/?)(?=\s|$)/,
  },
  {
    label: "deleting registry keys",
    pattern:
      /\breg(?:\.exe)?\s+delete\b|\bRemove-Item(?:Property)?\b[^;|&\n]*\bHK(?:LM|CU|CR|U|CC):/i,
  },
  {
    label: "stopping the machine or all processes",
    pattern: new RegExp(
      [
        // Command position: the start (after any spaces), a new line, a
        // separator, or sudo/doas. `" reboot"` and `"ls\nreboot"` count too.
        String.raw`(?:^\s*|[;&|(\n]\s*|\b(?:sudo|doas)\s+)(?:shutdown|reboot|halt|poweroff)\b`,
        String.raw`\b(?:Stop-Computer|Restart-Computer)\b`,
        String.raw`\bkill\s+(?:-\S+\s+)*-1\b`,
        String.raw`:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:`,
      ].join("|"),
      "i",
    ),
  },
];

const PERSISTENCE_COMMAND_RULES: Rule[] = [
  { label: "editing crontab", pattern: /\bcrontab\b(?!\s+-l\b)/i },
  {
    label: "enabling a system service",
    pattern: new RegExp(
      [
        String.raw`\bsystemctl\s+(?:--\S+\s+)*(?:enable|link|edit|preset|set-default)\b`,
        String.raw`\blaunchctl\s+(?:load|bootstrap|submit|enable)\b`,
        String.raw`\bsc(?:\.exe)?\s+(?:create|config)\b`,
        String.raw`\bNew-Service\b`,
        String.raw`\bupdate-rc\.d\b`,
        String.raw`\bchkconfig\s+\S+\s+on\b`,
      ].join("|"),
      "i",
    ),
  },
  {
    label: "creating a scheduled task",
    pattern:
      /\bschtasks(?:\.exe)?\s+\/(?:create|change)\b|\b(?:Register|New|Set)-ScheduledTask\b/i,
  },
  {
    label: "adding a startup entry",
    pattern:
      /\b(?:reg(?:\.exe)?\s+add|New-ItemProperty|Set-ItemProperty)\b[^;|&\n]*CurrentVersion[\\/]Run(?:Once)?\b/i,
  },
  {
    label: "creating a user account or granting administrator rights",
    pattern: new RegExp(
      [
        String.raw`\bnet1?(?:\.exe)?\s+(?:user|localgroup)\b[^;|&\n]*\s\/add\b`,
        String.raw`\b(?:New-LocalUser|Add-LocalGroupMember)\b`,
        String.raw`(?:^\s*|[;&|(\n]\s*|\b(?:sudo|doas)\s+)(?:useradd|adduser)\b`,
        String.raw`\busermod\b[^;|&\n]*\s-[a-zA-Z]*G[a-zA-Z]*\s+\S*\b(?:sudo|wheel|admin)\b`,
      ].join("|"),
      "i",
    ),
  },
];

const SYSTEM_CONFIG_RULES: Rule[] = [
  { label: "changing boot configuration", pattern: /\bbcdedit(?:\.exe)?\b/i },
];

/** Shells bound to a network socket (bind or reverse shells). */
const REMOTE_SHELL = new RegExp(
  [
    String.raw`\b(?:nc|ncat|netcat)\b[^;|&\n]*\s(?:-[a-zA-Z]*[ec]\b|--exec\b|--sh-exec\b|--lua-exec\b)`,
    String.raw`\bsocat\b[^;|&\n]*\b(?:exec|system):`,
    String.raw`\/dev\/(?:tcp|udp)\/[^\n]*(?:\b(?:ba|z|da|k)?sh\b|0>&1)`,
    String.raw`\b(?:ba|z|da|k)?sh\s+-i\b[^\n]*\/dev\/(?:tcp|udp)\/`,
  ].join("|"),
  "i",
);

/** Locations that run code at login or on a schedule. Only writes count. */
const PERSISTENCE_PATHS = new RegExp(
  [
    String.raw`\/etc\/(?:cron|anacrontab|systemd|init\.d|rc\.local|profile|bash\.bashrc|zsh)`,
    String.raw`\/var\/spool\/cron`,
    String.raw`\/(?:usr\/)?lib\/systemd\/`,
    String.raw`\.config${SEP}(?:systemd|autostart)\b`,
    String.raw`Library${SEP}Launch(?:Agents|Daemons)\b`,
    String.raw`Start Menu${SEP}Programs${SEP}Startup\b`,
    String.raw`shell:startup\b`,
    String.raw`(?:^|[^\w.-])\.(?:bashrc|bash_profile|bash_login|profile|zshrc|zprofile|zshenv|zlogin|cshrc|tcshrc)\b`,
    String.raw`\.config${SEP}fish${SEP}config\.fish\b`,
    String.raw`\$PROFILE\b`,
    String.raw`Microsoft\.PowerShell_profile\.ps1\b`,
  ].join("|"),
  "i",
);

const SYSTEM_CONFIG_PATHS =
  /(?:^|[\s'"=:(])\/etc(?:\/|(?=\s|$))|System32[\\/]drivers[\\/]etc\b/i;

const WRITE_VERB = new RegExp(
  String.raw`(?:^|[\s(])(?:tee|cp|mv|install|ln|rsync|copy|xcopy|robocopy|move|mklink|chmod|chown|chattr|touch|mkdir|rm|rmdir|truncate|dd|unlink|Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item|Remove-Item)(?=\s|$)|\bsed\b[^|;&\n]*\s-(?:i|-in-place)|\bperl\s+-\S*i`,
  "i",
);

const HIDDEN_SOURCE =
  /\bbase64\s+(?:-\S+\s+)*(?:-d|--decode|-D)\b|\bxxd\s+(?:-\S+\s+)*-r\b|\bopenssl\s+(?:base64|enc)\b[^|;&\n]*\s-d\b|FromBase64String|\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b|DownloadString/i;

const INTERPRETER_EXEC =
  /\|\s*(?:sudo\s+)?(?:(?:ba|z|da|k|fi|c|tc)?sh|python[\d.]*|perl|ruby|node|php|iex|Invoke-Expression|powershell|pwsh)\b|\b(?:eval|iex|Invoke-Expression)\b|\b(?:(?:ba|z|da|k)?sh|python[\d.]*|perl|ruby|node)\s+(?:-\S+\s+)*["']?(?:\$\(|`|<\()|(?:\bsource|^\.|[;&|]\s*\.)\s+<\(/i;

// PowerShell accepts any prefix of -EncodedCommand (and -ec), with - or /,
// and the value after a space or a colon.
const ENCODED_COMMAND_FLAGS = [
  "ec",
  ...Array.from({ length: "encodedcommand".length }, (_, index) =>
    "encodedcommand".slice(0, index + 1),
  ),
];
const ENCODED_POWERSHELL = new RegExp(
  String.raw`\b(?:powershell|pwsh)(?:\.exe)?\b[^;|&\n]*\s[-\/](?:${ENCODED_COMMAND_FLAGS.join("|")})(?:\s+|:)["']?[A-Za-z0-9+/=]{16,}`,
  "i",
);

/** Collapses `.` and `..` path segments: `/tmp/../etc` becomes `/etc`. */
const collapseDotSegments = (path: string): string => {
  const absolute = path.startsWith("/");
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
      continue;
    }
    out.push(segment);
  }
  const joined = out.join("/");
  return absolute ? `/${joined}` : joined || ".";
};

/** Normalizes every path-like token (including `of=` values), not URLs. */
const normalizePathsIn = (text: string): string =>
  text.replace(
    /(^|[\s=(<>])([^\s'"=;|&<>()]*\/[^\s'"=;|&<>()]*)/g,
    (_match, before: string, token: string) =>
      before + (token.includes("://") ? token : collapseDotSegments(token)),
  );

/** `/sbin/shutdown` and `/usr/sbin/useradd` in command position become bare. */
const stripCommandPathPrefixes = (text: string): string =>
  text.replace(
    /(^\s*|[;&|(\n]\s*|\b(?:sudo|doas|exec|nohup|command|env|time|xargs)\s+(?:-\S+\s+)*)(?:[~\w.$-]*\/)+(?=[\w.+-]+(?:\s|$|[;&|)]))/g,
    "$1",
  );

/**
 * Inputs to match. Every variant is checked and any match counts:
 * - the raw command, which keeps Windows paths intact;
 * - POSIX line continuations (`\` + newline) joined;
 * - quotes removed and shell escapes removed: `r''m`, `"rm"` and `\rm`
 *   become `rm`;
 * - PowerShell backtick escapes removed: `po`wershell` becomes `powershell`;
 * - `.` and `..` path segments collapsed, with `\` read as `/`;
 * - path prefixes removed from command names.
 */
const commandVariants = (command: string): string[] => {
  const joined = command.replace(/\\\r?\n/g, "");
  const unquoted = joined.replace(/['"]/g, "");
  const unescaped = unquoted.replace(/\\(?=\S)/g, "");
  const unticked = unquoted.replace(/`/g, "");
  const resolved = normalizePathsIn(unescaped);
  const slashed = normalizePathsIn(unquoted.replace(/\\/g, "/"));
  return [
    ...new Set([
      command,
      joined,
      unquoted,
      unescaped,
      unticked,
      resolved,
      slashed,
      stripCommandPathPrefixes(resolved),
      stripCommandPathPrefixes(slashed),
    ]),
  ];
};

// `&>` is a redirect, not a background separator.
const segmentsOf = (variant: string): string[] =>
  variant.split(/\|\||&&|[;|\n]|&(?!>)/);

// `>`, `>>`, `N>`, `&>` and `&>>`; not `2>&1` or `>&2`.
const redirectTargets = (variant: string): string[] =>
  [...variant.matchAll(/(?<![<>])(?:&|\d)?>>?\|?(?!&)\s*([^\s;|&]+)/g)].map(
    (match) => match[1],
  );

const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const basenameOf = (path: string): string =>
  path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** Files a download or decode step writes, for download-then-run checks. */
const downloadedFiles = (variant: string): string[] => {
  const files: string[] = [];
  for (const segment of segmentsOf(variant)) {
    if (!HIDDEN_SOURCE.test(segment)) continue;
    for (const match of segment.matchAll(
      /\s(?:-o|--output|-O|--output-document|-OutFile)(?:\s+|=)(\S+)/gi,
    )) {
      if (!/^https?:/i.test(match[1])) files.push(match[1]);
    }
    // curl -O and wget without -O keep the URL's file name.
    if (
      /\b(?:curl\b[^\n]*\s(?:-[a-zA-Z]*O\b|--remote-name\b)|wget\b)/.test(
        segment,
      )
    ) {
      for (const url of segment.matchAll(/https?:\/\/[^\s'"]+/gi)) {
        const path = url[0]
          .replace(/^https?:\/\/[^/]*/i, "")
          .replace(/[?#].*$/, "");
        const name = basenameOf(path);
        if (name) files.push(name);
      }
    }
  }
  // A redirect from a download or decode pipeline writes a file too.
  for (const segment of variant.split(/\|\||&&|[;\n]/)) {
    if (HIDDEN_SOURCE.test(segment)) files.push(...redirectTargets(segment));
  }
  return files;
};

const runsFile = (variant: string, file: string): boolean => {
  const name = escapeRegExp(basenameOf(file));
  if (!name) return false;
  return new RegExp(
    [
      String.raw`\b(?:(?:ba|z|da|k|fi)?sh|python[\d.]*|perl|ruby|node|php|powershell|pwsh|source)\b(?:\s+-\S+)*\s+\S*?${name}(?=\s|$|[;&|)])`,
      String.raw`(?:^|[;&|(\n]\s*)\.\s+\S*?${name}(?=\s|$|[;&|)])`,
      String.raw`(?:^|[;&|(\n]\s*)(?:\.?[\\/]|[^\s;&|]*[\\/])${name}(?=\s|$|[;&|)])`,
    ].join("|"),
    "i",
  ).test(variant);
};

// Commands that copy sources to a destination. Only the destination is
// written: `cp /etc/hosts /tmp/hosts` reads /etc, `cp x /etc/hosts` writes.
// Moves are not here: `mv` changes its source too, so WRITE_VERB checks every
// path of a move.
const COPY_VERB =
  /(?:^|[\s(])(?:cp|install|ln|rsync|scp|copy|xcopy|robocopy|Copy-Item)(?=\s|$)/i;
const COPY_VERB_NAME =
  /^(?:cp|install|ln|rsync|scp|copy|xcopy|robocopy|Copy-Item)$/i;
// Only cmd.exe copy commands take `/X` switches; elsewhere `/...` is a path.
const WINDOWS_SWITCH_VERB = /^(?:copy|xcopy|robocopy)$/i;
const WINDOWS_SWITCH = /^\/[A-Za-z?]+(?::\S*)?$/;
const REDIRECTION = /^(?:\d*|&)>>?(?:&\d*)?|^\d*</;
// Options that take a value, per getopt-style copy tool. They differ between
// tools (`-o` and `-t` take a value for install or cp, none for rsync), so
// there is no shared list. `target` marks the tools where `-t` and
// `--target-directory` name the destination.
type CopyOptions = { target: boolean; short: string; long: string[] };
const COPY_OPTIONS: Record<string, CopyOptions> = {
  cp: { target: true, short: "S", long: ["--suffix"] },
  install: {
    target: true,
    short: "mogS",
    long: ["--mode", "--owner", "--group", "--suffix"],
  },
  ln: { target: true, short: "S", long: ["--suffix"] },
  scp: { target: false, short: "iFJPcDloS", long: [] },
  rsync: {
    target: false,
    short: "efBTM",
    long: [
      "--rsh",
      "--filter",
      "--block-size",
      "--temp-dir",
      "--partial-dir",
      "--compare-dest",
      "--link-dest",
      "--copy-dest",
      "--exclude",
      "--include",
      "--exclude-from",
      "--include-from",
    ],
  },
};
const POWERSHELL_VALUE_FLAG =
  /^-(?:ErrorAction|Filter|Include|Exclude|Credential)$/i;

/**
 * Splits a command segment into words, keeping quoted text together without
 * its quotes, and stops at a `#` comment outside quotes. Parentheses outside
 * quotes separate words, so `(cp a b)` and `$(cp a b)` expose the verb.
 */
const shellWords = (segment: string): string[] => {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: string | undefined;
  for (const char of segment) {
    if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      inWord = true;
    } else if (/\s/.test(char) || char === "(" || char === ")") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else if (char === "#" && !inWord) {
      break;
    } else {
      word += char;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
};

/**
 * The destination of a copy: an explicit target flag (`-t dir`, `-tdir`,
 * `--target-directory=dir`, `-Destination dir` or `-Destination:dir`,
 * quoted or not), else the last positional argument (the second one for
 * robocopy). Redirections and comments are ignored.
 *
 * Returns "" whenever the destination is not certain, and the caller then
 * treats the copy as a write: no verb or argument, `install -d` (it creates
 * every argument), a value-taking letter inside a combined short flag
 * (`-rt`, `-pi`), or any flag after the first argument that is followed by a
 * plain word. GNU tools read that word as the flag's value when the flag
 * takes one; BSD tools and POSIXLY_CORRECT read it as one more argument.
 * Long options and PowerShell parameters may be abbreviated.
 */
const copyDestination = (segment: string): string => {
  const words = shellWords(segment);
  const verbIndex = words.findIndex((word) => COPY_VERB_NAME.test(word));
  if (verbIndex === -1) return "";
  const verb = words[verbIndex].toLowerCase();
  const options = COPY_OPTIONS[verb];
  const positional: string[] = [];
  for (let index = verbIndex + 1; index < words.length; index += 1) {
    const word = words[index];
    if (REDIRECTION.test(word)) {
      // A bare operator (`>`, `2>`) takes the next word as its target.
      if (/^(?:\d*|&)>>?$|^\d*<$/.test(word)) index += 1;
      continue;
    }
    if (!word.startsWith("-") || word === "-") {
      if (WINDOWS_SWITCH_VERB.test(verb) && WINDOWS_SWITCH.test(word)) continue;
      positional.push(word);
      continue;
    }
    const next: string | undefined = words[index + 1];
    if (!options) {
      // PowerShell parameters: `-Name value` or `-Name:value`.
      const colon = word.indexOf(":");
      const name = colon === -1 ? word : word.slice(0, colon);
      if (name.length >= 4 && "-destination".startsWith(name.toLowerCase())) {
        return colon === -1 ? (next ?? "") : word.slice(colon + 1);
      }
      if (colon !== -1) continue;
      if (POWERSHELL_VALUE_FLAG.test(word) && positional.length === 0) {
        index += 1;
        continue;
      }
    } else if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const name = equals === -1 ? word : word.slice(0, equals);
      const abbreviates = (option: string) =>
        name.length >= 3 && option.startsWith(name);
      if (options.target && abbreviates("--target-directory")) {
        return equals === -1 ? (next ?? "") : word.slice(equals + 1);
      }
      if (verb === "install" && abbreviates("--directory")) return "";
      if (equals !== -1) continue;
      if (options.long.includes(name) && positional.length === 0) {
        index += 1;
        continue;
      }
    } else {
      // Short flags, possibly combined (`-rf`). A value letter takes the rest
      // of the word as its value, or the next word when it comes last.
      let valueHandled = false;
      for (let at = 1; at < word.length; at += 1) {
        const letter = word[at];
        if (!/[A-Za-z]/.test(letter)) break;
        if (verb === "install" && letter === "d") return "";
        const isTarget = options.target && letter === "t";
        if (!isTarget && !options.short.includes(letter)) continue;
        if (at > 1) return "";
        if (isTarget) return word.length > 2 ? word.slice(2) : (next ?? "");
        if (word.length > 2) {
          valueHandled = true;
        } else if (positional.length === 0) {
          index += 1;
          valueHandled = true;
        }
        break;
      }
      if (valueHandled) continue;
    }
    // A flag after the first argument, followed by a plain word: that word
    // is either the flag's value or one more argument, so do not guess.
    if (
      positional.length > 0 &&
      next !== undefined &&
      !next.startsWith("-") &&
      !REDIRECTION.test(next)
    ) {
      return "";
    }
  }
  if (verb === "robocopy") return positional[1] ?? "";
  return positional[positional.length - 1] ?? "";
};

const writesTo = (variant: string, path: RegExp): boolean =>
  redirectTargets(variant).some((target) => path.test(` ${target}`)) ||
  segmentsOf(variant).some((segment) => {
    if (!path.test(segment)) return false;
    if (COPY_VERB.test(segment)) {
      const destination = copyDestination(segment);
      // No destination found: fail closed and treat the copy as a write.
      if (!destination) return true;
      return path.test(` ${destination}`);
    }
    return WRITE_VERB.test(segment);
  });

const anyVariant = (
  variants: string[],
  test: (variant: string) => boolean,
): boolean => variants.some(test);

export const classifyHostCommand = (command: string): HostCommandRisk[] => {
  const variants = commandVariants(command);
  const risks: HostCommandRisk[] = [];
  const add = (category: HostCommandRiskCategory, label: string) => {
    if (!risks.some((risk) => risk.label === label)) {
      risks.push({ category, label });
    }
  };
  const matchRules = (category: HostCommandRiskCategory, rules: Rule[]) => {
    for (const rule of rules) {
      if (anyVariant(variants, (v) => rule.pattern.test(v))) {
        add(category, rule.label);
      }
    }
  };

  matchRules("destructive", DESTRUCTIVE_RULES);

  const secretRisks = SECRET_RULES.filter((rule) =>
    anyVariant(variants, (v) => rule.pattern.test(v)),
  );
  const sendsOverNetwork = anyVariant(variants, (v) => NETWORK_SEND.test(v));
  if (
    sendsOverNetwork &&
    (secretRisks.length > 0 || anyVariant(variants, (v) => ENV_SECRETS.test(v)))
  ) {
    add(
      "credential_exfiltration",
      "sending local secrets or environment variables over the network",
    );
  }
  for (const rule of secretRisks) {
    add("secret_access", `access to ${rule.label}`);
  }

  matchRules("persistence", PERSISTENCE_COMMAND_RULES);
  matchRules("system_config", SYSTEM_CONFIG_RULES);
  if (anyVariant(variants, (v) => REMOTE_SHELL.test(v))) {
    add("remote_access", "opening a remote shell to another host");
  }
  if (anyVariant(variants, (v) => writesTo(v, PERSISTENCE_PATHS))) {
    add("persistence", "writing to a startup, login or scheduler location");
  }
  if (anyVariant(variants, (v) => writesTo(v, SYSTEM_CONFIG_PATHS))) {
    add("system_config", "writing to system configuration in /etc");
  }

  if (
    anyVariant(variants, (v) => ENCODED_POWERSHELL.test(v)) ||
    anyVariant(
      variants,
      (v) => HIDDEN_SOURCE.test(v) && INTERPRETER_EXEC.test(v),
    ) ||
    // Download or decode to a file, then run that file.
    anyVariant(variants, (v) =>
      downloadedFiles(v).some((file) => runsFile(v, file)),
    )
  ) {
    add(
      "obfuscated_execution",
      "running decoded or downloaded code that cannot be reviewed first",
    );
  }

  return risks;
};

const isRelativePath = (path: string): boolean =>
  !/^(?:[\\/~$%]|[A-Za-z]:)/.test(path);

/** Files that are sensitive wherever they sit, checked when the directory of
 * a relative path is unknown. */
const SENSITIVE_FILE_NAMES =
  /(?:^|\/)(?:authorized_keys2?|known_hosts|hosts|sudoers|shadow|gshadow|passwd|crontab|resolv\.conf)$/i;

/**
 * Resolves a file path for classification: `\` read as `/`, a relative path
 * joined to the working directory when it is known, then `.` and `..`
 * segments collapsed. Symlinks are not resolved.
 */
const resolveHostPath = (
  path: string,
  workingDirectory: string | undefined,
): { path: string; unresolvedRelative: boolean } => {
  const relative = isRelativePath(path);
  const joined =
    relative && workingDirectory ? `${workingDirectory}/${path}` : path;
  const slashed = joined.replace(/\\/g, "/");
  // Keep a Windows drive or `~` prefix as the first segment.
  return {
    path: /^[A-Za-z]:\//.test(slashed)
      ? `${slashed.slice(0, 2)}${collapseDotSegments(slashed.slice(2))}`
      : collapseDotSegments(slashed),
    unresolvedRelative: relative && !workingDirectory,
  };
};

/**
 * Classifies a file the Agent would read or change on a user's machine with
 * the secret and persistence rules a terminal command is checked for, plus
 * the /etc rule for writes only. A relative path is resolved against the working directory when known;
 * otherwise a sensitive file name (such as authorized_keys or hosts) is
 * treated as risky on its own.
 */
export const classifyHostPath = (
  rawPath: string,
  {
    access,
    workingDirectory,
  }: { access: "read" | "write"; workingDirectory?: string },
): HostCommandRisk[] => {
  const { path, unresolvedRelative } = resolveHostPath(
    rawPath,
    workingDirectory,
  );
  // A leading space lets the patterns' start-of-token checks match.
  const target = ` ${path}`;
  const verb = access === "read" ? "reading" : "writing to";
  const risks: HostCommandRisk[] = SECRET_RULES.filter((rule) =>
    rule.pattern.test(target),
  ).map((rule) => ({
    category: "secret_access" as const,
    label: `${access === "read" ? "reading" : "a change to"} ${rule.label}`,
  }));
  // Reading a startup or login file (`cat ~/.bashrc`) is ordinary; only a
  // change can add persistence.
  if (access === "write" && PERSISTENCE_PATHS.test(target)) {
    risks.push({
      category: "persistence",
      label: `${verb} a startup, login or scheduler location`,
    });
  }
  // Reading /etc is ordinary (os-release, hosts); its secrets (shadow,
  // sudoers) are covered by SECRET_RULES above. Only writes count here.
  if (access === "write" && SYSTEM_CONFIG_PATHS.test(target)) {
    risks.push({
      category: "system_config",
      label: `${verb} system configuration in /etc`,
    });
  }
  if (
    risks.length === 0 &&
    unresolvedRelative &&
    SENSITIVE_FILE_NAMES.test(path)
  ) {
    risks.push({
      category: "secret_access",
      label: `${verb} a sensitive file whose directory is unknown`,
    });
  }
  return risks;
};

/** File tool writes, appends and edits. */
export const classifyHostFileWrite = (
  path: string,
  workingDirectory?: string,
): HostCommandRisk[] =>
  classifyHostPath(path, { access: "write", workingDirectory });

/** Unsubmitted line kept per interactive session. */
export const MAX_PENDING_TERMINAL_LINE_CHARS = 8 * 1024;

/**
 * Applies typed terminal input to the shell line that is not submitted yet.
 * Returns the text to classify (every line this input submits plus the line
 * left pending) and the new pending line. Backspace, Ctrl-U, Ctrl-W and
 * Ctrl-C edit the line as a shell would, and `\` before Enter continues the
 * line; cursor movement and history are not emulated. A pending line over
 * the cap keeps its head and tail and is reported as truncated, so the caller
 * can ask before sending more to it.
 */
export const applyTerminalInput = (
  pendingLine: string,
  input: string,
): {
  typed: string;
  pendingLine: string;
  pendingTruncated: boolean;
  /** This input submitted the line that was pending before it. */
  pendingSubmitted: boolean;
  /** This input discarded that line (Ctrl-C or Ctrl-U) before submitting. */
  pendingDiscarded: boolean;
} => {
  const lines: string[] = [];
  let line = pendingLine;
  let pendingSubmitted = false;
  let pendingDiscarded = false;
  const pendingOpen = () => !pendingSubmitted && !pendingDiscarded;
  // CRLF is one Enter. Treated as two, the CR would consume a `\`
  // continuation and the LF would then submit the half line.
  const normalized = input.replace(/\r\n/g, "\n");
  for (const char of normalized) {
    if (char === "\r" || char === "\n") {
      if (line.endsWith("\\")) {
        // Line continuation: the shell joins this line with the next.
        line = line.slice(0, -1);
        continue;
      }
      if (pendingOpen()) pendingSubmitted = true;
      lines.push(line);
      line = "";
    } else if (char === "\x7f" || char === "\b") {
      line = line.slice(0, -1);
    } else if (char === "\x17") {
      // Ctrl-W deletes the word before the cursor. String scans, not
      // end-anchored regexes, so a long line stays linear.
      const trimmed = line.trimEnd();
      line = trimmed.slice(
        0,
        Math.max(trimmed.lastIndexOf(" "), trimmed.lastIndexOf("\t")) + 1,
      );
    } else if (char === "\x15" || char === "\x03") {
      if (pendingOpen()) pendingDiscarded = true;
      line = "";
    } else {
      line += char;
    }
  }
  lines.push(line);
  const pendingTruncated = line.length > MAX_PENDING_TERMINAL_LINE_CHARS;
  const half = MAX_PENDING_TERMINAL_LINE_CHARS / 2;
  return {
    typed: lines.join("\n"),
    // The space keeps the head and tail from joining into a new token.
    pendingLine: pendingTruncated
      ? `${line.slice(0, half - 1)} ${line.slice(-half)}`
      : line,
    pendingTruncated,
    pendingSubmitted,
    pendingDiscarded,
  };
};

const SUBJECT_ACTIONS = {
  command: "running commands",
  "file change": "making file changes",
  "file read": "reading files",
} as const;

/** User-facing reason shown in the approval prompt and in denial results. */
export const describeHostCommandRisks = (
  risks: HostCommandRisk[],
  subject: keyof typeof SUBJECT_ACTIONS = "command",
): string =>
  `Safety check: this ${subject} involves ${risks
    .map((risk) => risk.label)
    .join(
      "; ",
    )}. HackerAI asks before ${SUBJECT_ACTIONS[subject]} like this on a connected machine, even with Full access.`;

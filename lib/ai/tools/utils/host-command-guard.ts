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
 * obfuscation can still evade it. It complements, and never replaces, the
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
  /\b(?:env|printenv)\s*(?=$|[|;&>)`])|\bprintenv\s+\w+|(?:^|[;&|(]\s*)set\s*(?=$|[|;&>)])|\b(?:Get-ChildItem|gci|dir|ls)\s+env:|\$(?:env:)?\{?\w*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)\w*\}?/i;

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
        String.raw`(?:^|[;&|(]\s*|\b(?:sudo|doas)\s+)(?:shutdown|reboot|halt|poweroff)\b`,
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
        String.raw`(?:^|[;&|(]\s*|\b(?:sudo|doas)\s+)(?:useradd|adduser)\b`,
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

const ENCODED_POWERSHELL =
  /\b(?:powershell|pwsh)(?:\.exe)?\b[^;|&\n]*\s-(?:e|ec|en|enc|enco|encodedcommand)\s+[A-Za-z0-9+/=]{16,}/i;

/**
 * Inputs to match: the raw command, with quotes removed, and with shell
 * escapes removed. `r''m -rf`, `"rm" -rf` and `\rm -rf` all become `rm -rf`.
 * Matching any variant counts; the raw form keeps Windows paths intact.
 */
const commandVariants = (command: string): string[] => {
  const unquoted = command.replace(/['"]/g, "");
  const unescaped = unquoted.replace(/\\(?=\S)/g, "");
  return [...new Set([command, unquoted, unescaped])];
};

const segmentsOf = (variant: string): string[] =>
  variant.split(/\|\||&&|[;|&\n]/);

const redirectTargets = (variant: string): string[] =>
  [...variant.matchAll(/(?<![<>&\d])\d?>>?(?!&)\s*([^\s;|&]+)/g)].map(
    (match) => match[1],
  );

const writesTo = (variant: string, path: RegExp): boolean =>
  redirectTargets(variant).some((target) => path.test(` ${target}`)) ||
  segmentsOf(variant).some(
    (segment) => path.test(segment) && WRITE_VERB.test(segment),
  );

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
    )
  ) {
    add(
      "obfuscated_execution",
      "running decoded or downloaded code that cannot be reviewed first",
    );
  }

  return risks;
};

/**
 * Classifies a file the Agent's file tool would create, append to or edit on
 * a user's machine. Covers the same secret, persistence and /etc locations a
 * terminal command is checked for. Symlinks are not resolved.
 */
export const classifyHostFileWrite = (path: string): HostCommandRisk[] => {
  // A leading space lets the patterns' start-of-token checks match.
  const target = ` ${path}`;
  const risks: HostCommandRisk[] = SECRET_RULES.filter((rule) =>
    rule.pattern.test(target),
  ).map((rule) => ({
    category: "secret_access" as const,
    label: `a change to ${rule.label}`,
  }));
  if (PERSISTENCE_PATHS.test(target)) {
    risks.push({
      category: "persistence",
      label: "writing to a startup, login or scheduler location",
    });
  }
  if (SYSTEM_CONFIG_PATHS.test(target)) {
    risks.push({
      category: "system_config",
      label: "writing to system configuration in /etc",
    });
  }
  return risks;
};

/**
 * Applies typed terminal input to the shell line that is not submitted yet.
 * Returns the text to classify (every line this input submits plus the line
 * left pending) and the new pending line. Backspace, Ctrl-U and Ctrl-C edit
 * the line as a shell would; cursor movement and history are not emulated.
 */
export const applyTerminalInput = (
  pendingLine: string,
  input: string,
): { typed: string; pendingLine: string } => {
  const lines: string[] = [];
  let line = pendingLine;
  for (const char of input) {
    if (char === "\r" || char === "\n") {
      lines.push(line);
      line = "";
    } else if (char === "\x7f" || char === "\b") {
      line = line.slice(0, -1);
    } else if (char === "\x15" || char === "\x03") {
      line = "";
    } else {
      line += char;
    }
  }
  lines.push(line);
  return { typed: lines.join("\n"), pendingLine: line };
};

/** User-facing reason shown in the approval prompt and in denial results. */
export const describeHostCommandRisks = (
  risks: HostCommandRisk[],
  subject: "command" | "file change" = "command",
): string =>
  `Safety check: this ${subject} involves ${risks
    .map((risk) => risk.label)
    .join(
      "; ",
    )}. HackerAI asks before ${subject === "command" ? "running commands" : "making file changes"} like this on a connected machine, even with Full access.`;

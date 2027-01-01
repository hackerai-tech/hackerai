import type {
  PublishUncertainty,
  ReceiverCleanupReason,
} from "@/lib/centrifugo/receiver-diagnostics";
import type {
  CloudAttachmentDnsDecision,
  CloudAttachmentEgressListShape,
  CloudAttachmentNetworkRefusal,
} from "@/lib/utils/cloud-attachment-dns";

/** How this transfer's own detecting call chose its client: a positive
 * existence probe or the no-client curl default, made by that call or reused
 * from the adapter's cache. Not executable identity or failure cause. */
export type AttachmentClientSelection =
  | "current_probe_positive"
  | "cached_probe_positive"
  | "current_unverified_default"
  | "cached_unverified_default";
const CLIENT_SELECTIONS = new Set<unknown>([
  "current_probe_positive",
  "cached_probe_positive",
  "current_unverified_default",
  "cached_unverified_default",
] satisfies AttachmentClientSelection[]);

/** Which received relay frame settled a -1 result: a numeric `exit` frame
 * (such as a native wrapper's missing status) or an `error` frame the server
 * maps to -1. A frame type, not the failure cause. */
export type AttachmentCommandTerminalType = "exit" | "error";
/** Node's spawn failure wording on a non-Desktop runner's error frame,
 * reduced to its code; any other wording is `other`. Not cause proof. */
export type AttachmentRunnerSpawnError =
  "spawn_enoent" | "spawn_eacces" | "spawn_eperm" | "other";
/** Closed values from the exact result's own command receipt. */
export type AttachmentCommandTerminal = {
  type: AttachmentCommandTerminalType;
  /** Set by the receiver only for a non-Desktop runner's error frame. */
  runnerSpawnError?: AttachmentRunnerSpawnError;
};
const RUNNER_SPAWN_ERRORS = new Set<unknown>([
  "spawn_enoent",
  "spawn_eacces",
  "spawn_eperm",
  "other",
] satisfies AttachmentRunnerSpawnError[]);

// Node child_process wording, `spawn ${file} ${code}`. The file is never kept.
const NODE_SPAWN_ERROR = /^spawn (?:[^\r\n]{1,4096} )?(ENOENT|EACCES|EPERM)$/;

/** Classify only an error frame's own complete message; never output. */
export function classifyRunnerSpawnError(
  message: string,
): AttachmentRunnerSpawnError {
  const code =
    message.length <= 4200 ? NODE_SPAWN_ERROR.exec(message)?.[1] : undefined;
  return code === "ENOENT"
    ? "spawn_enoent"
    : code === "EACCES"
      ? "spawn_eacces"
      : code === "EPERM"
        ? "spawn_eperm"
        : "other";
}

/** Own data fields only; any invalid type omits the whole terminal. */
function readTerminal(input: unknown): AttachmentCommandTerminal | undefined {
  const type = ownDataValue(input, "type");
  if (type !== "exit" && type !== "error") return undefined;
  const spawn =
    type === "error" ? ownDataValue(input, "runnerSpawnError") : undefined;
  return RUNNER_SPAWN_ERRORS.has(spawn)
    ? { type, runnerSpawnError: spawn as AttachmentRunnerSpawnError }
    : { type };
}

/** The server's whole await for one command (dispatch, execution and delivery)
 * relative to that command's configured timeout. A runner's own timer cannot
 * have elapsed when this is clearly early; a near-deadline wait does not prove
 * it fired. */
export type AttachmentCommandWait =
  "under_half" | "half_to_near" | "near_deadline" | "beyond_deadline";
const COMMAND_WAITS = new Set<unknown>([
  "under_half",
  "half_to_near",
  "near_deadline",
  "beyond_deadline",
] satisfies AttachmentCommandWait[]);

/** Reduce a monotonic wait to a coarse bucket; the raw time is never kept.
 * The near band is 95% to 110%, to allow for clock drift and relay latency. */
export function classifyAttachmentCommandWait(
  elapsedMs: number,
  timeoutMs: number,
): AttachmentCommandWait | undefined {
  if (
    !Number.isFinite(elapsedMs) ||
    !Number.isFinite(timeoutMs) ||
    elapsedMs < 0 ||
    timeoutMs <= 0
  )
    return undefined;
  if (elapsedMs * 2 < timeoutMs) return "under_half";
  if (elapsedMs * 100 < timeoutMs * 95) return "half_to_near";
  return elapsedMs * 100 <= timeoutMs * 110
    ? "near_deadline"
    : "beyond_deadline";
}

/** A later `test -f` and `test -w` on the destination. `unconfirmed` is only a
 * negative `test -f`: missing, another file type or unreachable. */
export type AttachmentDestinationFile =
  "writable" | "not_writable" | "unconfirmed";
const DESTINATION_FILES = new Set<unknown>([
  "writable",
  "not_writable",
  "unconfirmed",
] satisfies AttachmentDestinationFile[]);

type DownloadInput = {
  platform: "windows" | "posix" | "unknown";
  shell: "bash" | "cmd";
  httpClient: "curl" | "wget" | "powershell";
  exitCode: number;
  stderr: string;
  /** The already-run failure diagnostic command; `truncated` reports original
   * stdout beyond the existing bound. Omitted by callers that never probe. */
  directoryProbe?:
    | { state: "returned"; output: string; truncated: boolean }
    | { state: "unavailable" };
  /** Kept only for a curl exit 127 with its "inaccessible or not found"
   * wording; omitted when the caller has no recorded selection. */
  clientSelection?: AttachmentClientSelection;
  /** The selected terminal result's own stdout, supplied only when its
   * Windows Bash curl command carried CURL_PROGRESS_WRITE_OUT. Read only for
   * exit 28 or 23. Never kept. */
  curlProgressStdout?: string;
  /** The selected observed E2B generic curl result's own SDK stdout; its
   * command carried CURL_PROGRESS_WRITE_OUT. Read only for exit 28 or 35 on
   * the cloud's unknown-platform Bash shape. Never kept. */
  cloudCurlProgressStdout?: string;
  /** Set only by the generic E2B caller for its confirmed command exit, so
   * a local transport with an unrecognized OS never reads cloud-only wording. */
  cloudCurlExitObserved?: true;
  /** The selected result's own relay terminal. Read only for exit -1, or for
   * exit 124 beside `remoteCommandWait`. */
  terminal?: AttachmentCommandTerminal;
  /** Set only by a remote (non-Desktop) connection, for the selected result's
   * own await. Read only for a POSIX Bash curl exit 124, or as the remote
   * opt-in for exit 23. */
  remoteCommandWait?: AttachmentCommandWait;
  /** Whether the destination itself was a directory at diagnostic time, from
   * the existing failure diagnostic. Read only in the remote curl exit 23 scope. */
  destinationIsDirectory?: boolean;
  /** From the same diagnostic and read only in the same scope. */
  destinationFile?: AttachmentDestinationFile;
  /** This result's native timeout terminal had its Desktop ACK published. */
  desktopNativeCommandTimedOut?: true;
};

const contexts = new WeakMap<object, AttachmentDownloadFailureContext>();
// Kept apart from `contexts`, which attachment events export whole.
const publishUncertainties = new WeakMap<object, PublishUncertainty>();

/** One static `--write-out` line from the selected curl command. Values are
 * scoped to curl's report, not to individual attempts. No URL, host or
 * headers; the status and byte count are read here and never kept.
 * No backslash escape, so Git Bash commands stay free of backslashes.
 * time_starttransfer is deliberately absent: curl reports it positive for a
 * stall before any TLS or HTTP bytes, so it cannot prove a response. */
export const CURL_PROGRESS_WRITE_OUT =
  "hackerai_curl_progress_v1 n=%{time_namelookup} c=%{time_connect} a=%{time_appconnect} h=%{http_code} b=%{size_download} r=%{time_redirect}";
// http_code is `%03ld`: 000 (no response) or a status; size_download an integer.
const CURL_PROGRESS_LINE =
  /^hackerai_curl_progress_v1 n=(\d{1,7}\.\d{6}) c=(\d{1,7}\.\d{6}) a=(\d{1,7}\.\d{6}) h=(000|[1-5]\d\d) b=(\d{1,15}) r=(\d{1,7}\.\d{6})(?:\r?\n)?$/;
// A valid line is ~120 characters; anything longer is never scanned.
const CURL_PROGRESS_MAX_LENGTH = 256;

/** The furthest stage curl reported as completed. A zero timer is not proof a
 * stage was never reached, and none of these is the failing phase. Only a real
 * HTTP status proves a response. curl accumulates redirect time across hops,
 * so any redirect stays ambiguous. */
type CurlProgressMilestone =
  | "none_positive"
  | "name_lookup"
  | "connect"
  | "tls_handshake"
  | "response_status_observed"
  | "response_body_observed"
  | "redirected_or_ambiguous";

const positive = (value: string) => /[1-9]/.test(value);

/** Only one exact, internally consistent marker line is read; empty, truncated,
 * repeated or extra output is never partially interpreted. Raw values are never kept. */
function curlProgressContext(stdout: string) {
  const match =
    stdout.length <= CURL_PROGRESS_MAX_LENGTH
      ? CURL_PROGRESS_LINE.exec(stdout)
      : null;
  let milestone: CurlProgressMilestone | null = null;
  // Body bytes without any HTTP status contradict each other: never guessed.
  const observed =
    match?.[0] === stdout && !(match[4] === "000" && positive(match[5]));
  if (observed) {
    const [, lookup, connect, tls, status, bytes, redirect] = match;
    const response = status !== "000";
    milestone = positive(redirect)
      ? "redirected_or_ambiguous"
      : response && positive(bytes)
        ? "response_body_observed"
        : response
          ? "response_status_observed"
          : positive(tls)
            ? "tls_handshake"
            : positive(connect)
              ? "connect"
              : positive(lookup)
                ? "name_lookup"
                : "none_positive";
  }
  return {
    attachment_download_curl_progress_version: 1 as const,
    attachment_download_curl_progress_state: observed
      ? ("observed" as const)
      : stdout === ""
        ? ("absent" as const)
        : ("unrecognized" as const),
    attachment_download_curl_progress_milestone: milestone,
  };
}

/** Public curl error-buffer wording only, not a proven network phase or the
 * final inner retry. Conflicting observed families stay explicit. */
function curlTimeoutHint(stderr: string) {
  const hints = new Set<
    "resolving" | "connect" | "tls_handshake" | "operation"
  >();
  for (const line of stderr.split(/\r?\n/)) {
    const detail = /^\s*curl:\s*\(28\)\s*(.*)$/i.exec(line)?.[1];
    if (!detail) continue;
    if (/^Resolving timed out\b/i.test(detail)) hints.add("resolving");
    else if (
      /^Connection timed out\b/i.test(detail) ||
      /^Failed to connect\b.*\b(?:timed out|timeout)\b/i.test(detail)
    )
      hints.add("connect");
    else if (
      /^SSL(?:\/TLS)? (?:connection timeout|connect timeout|handshake (?:timed out|timeout))\b/i.test(
        detail,
      )
    )
      hints.add("tls_handshake");
    else if (/^Operation timed out\b/i.test(detail)) hints.add("operation");
  }
  return hints.size > 1
    ? "multiple"
    : (hints.values().next().value ?? "unclassified");
}

/** curlTimeoutHint for a failed upload, from complete lines within the scan
 * budget. Only the closed hint belongs on the upload event. */
export function uploadCurl28Hint(stderr: unknown) {
  if (typeof stderr !== "string") return "unclassified";
  const scanned = stderr.slice(0, 8192);
  // A truncated final segment may continue past the scan budget.
  return curlTimeoutHint(
    stderr.length > 8192
      ? scanned.slice(0, scanned.lastIndexOf("\n") + 1)
      : scanned,
  );
}

/** Complete public curl exit1 wording only; the quoted protocol is never kept.
 * Unsupported and disabled protocols print the same text, so stay merged. */
function curl1Context(stderr: string, truncated: boolean) {
  const lines = stderr.split(/\r?\n/);
  // A truncated final segment may continue past the scan budget.
  const complete = truncated ? lines.slice(0, -1) : lines;
  return {
    attachment_download_curl1_version: 1 as const,
    attachment_download_curl1_line_present: lines.some((line) =>
      /^curl: \(1\) /.test(line),
    ),
    attachment_download_curl1_hint: complete.some((line) =>
      /^curl: \(1\) Protocol "[^"\r\n]{1,64}" not supported or disabled in libcurl$/.test(
        line,
      ),
    )
      ? ("protocol_unsupported_or_disabled" as const)
      : ("unclassified" as const),
  };
}

type Curl35Hint =
  | "schannel_revocation_unavailable"
  | "schannel_illegal_message"
  | "schannel_invalid_token"
  | "schannel_internal_error"
  | "schannel_algorithm_mismatch"
  | "schannel_handshake_receive_failed"
  | "openssl_syscall"
  | "openssl_unexpected_eof"
  | "openssl_wrong_version";

// curl 8.21 schannel.c InitializeSecurityContext failures. Curl_sspi_strerror
// prints `SYMBOL (0x%08lx)`, then optional localized system text.
const SCHANNEL_CONTEXT_FAILED =
  /^curl: \(35\) schannel: (?:initial|next) InitializeSecurityContext failed: ([A-Z_]{1,40} \(0x[0-9a-f]{8}\))(?: - [^\r]{1,255})?$/;
// Only exact symbol and code pairs; other SSPI statuses stay unclassified.
const SCHANNEL_STATUS = new Map<string, Curl35Hint>([
  [
    "CRYPT_E_NO_REVOCATION_CHECK (0x80092012)",
    "schannel_revocation_unavailable",
  ],
  [
    "CRYPT_E_REVOCATION_OFFLINE (0x80092013)",
    "schannel_revocation_unavailable",
  ],
  ["SEC_E_ILLEGAL_MESSAGE (0x80090326)", "schannel_illegal_message"],
  ["SEC_E_INVALID_TOKEN (0x80090308)", "schannel_invalid_token"],
  ["SEC_E_INTERNAL_ERROR (0x80090304)", "schannel_internal_error"],
  ["SEC_E_ALGORITHM_MISMATCH (0x80090331)", "schannel_algorithm_mismatch"],
]);
// curl 8.21 schannel.c receive wording and openssl.c SSL_connect/ossl_strerror
// wording (OpenSSL 3 packed reason codes). The peer host is never kept.
const CURL35_LINES: ReadonlyArray<readonly [RegExp, Curl35Hint]> = [
  [
    /^curl: \(35\) schannel: failed to receive handshake, SSL\/TLS connection failed$/,
    "schannel_handshake_receive_failed",
  ],
  [
    /^curl: \(35\) (?:OpenSSL|LibreSSL|BoringSSL|AWS-LC|quictls) SSL_connect: SSL_ERROR_SYSCALL in connection to \S{1,253}:\d{1,5} ?$/,
    "openssl_syscall",
  ],
  [
    /^curl: \(35\) TLS connect error: (?:OpenSSL|quictls)\/\d[\w.+-]{0,31}: error:0A000126:SSL routines::unexpected eof while reading$/,
    "openssl_unexpected_eof",
  ],
  [
    /^curl: \(35\) TLS connect error: (?:OpenSSL|quictls)\/\d[\w.+-]{0,31}: error:0A00010B:SSL routines::wrong version number$/,
    "openssl_wrong_version",
  ],
];
// Observed in Cloud uploads, whose curl omits the library version. Other
// transfers keep this wording unclassified.
const CLOUD_UPLOAD_CURL35_LINES: typeof CURL35_LINES = [
  ...CURL35_LINES,
  [
    /^curl: \(35\) TLS connect error: error:0A000126:SSL routines::unexpected eof while reading$/,
    "openssl_unexpected_eof",
  ],
];

/** Complete public curl exit35 error-buffer lines only. The hint is observed
 * text, not the proven TLS backend, network cause or final inner retry. SSPI
 * codes, hosts and system text are never kept; conflicting families stay explicit. */
function curl35Context(
  stderr: string,
  truncated: boolean,
  publicLines = CURL35_LINES,
) {
  const lines = stderr.split(/\r?\n/);
  // A truncated final segment may continue past the scan budget.
  const complete = truncated ? lines.slice(0, -1) : lines;
  const hints = new Set<Curl35Hint>();
  for (const line of complete) {
    const status = SCHANNEL_CONTEXT_FAILED.exec(line)?.[1];
    const hint =
      status === undefined
        ? publicLines.find(([pattern]) => pattern.test(line))?.[1]
        : SCHANNEL_STATUS.get(status);
    if (hint) hints.add(hint);
  }
  const hint: Curl35Hint | "multiple" | "unclassified" =
    hints.size > 1
      ? "multiple"
      : (hints.values().next().value ?? "unclassified");
  return {
    attachment_download_curl35_version: 1 as const,
    attachment_download_curl35_line_present: lines.some((line) =>
      /^curl: \(35\) /.test(line),
    ),
    attachment_download_curl35_hint: hint,
  };
}

/** Use the same scan budget and whole-line rules for a failed upload.
 * Only the closed hint belongs on the upload event. */
export function curl35Hint(stderr: unknown) {
  if (typeof stderr !== "string") return "unclassified";
  return curl35Context(stderr.slice(0, 8192), stderr.length > 8192)
    .attachment_download_curl35_hint;
}

/** curl35Hint for the Cloud upload command, with its unversioned wording. */
export function cloudUploadCurl35Hint(stderr: unknown) {
  if (typeof stderr !== "string") return "unclassified";
  return curl35Context(
    stderr.slice(0, 8192),
    stderr.length > 8192,
    CLOUD_UPLOAD_CURL35_LINES,
  ).attachment_download_curl35_hint;
}

type Curl60Hint =
  | "certificate_expired"
  | "certificate_not_yet_valid"
  | "issuer_unavailable"
  | "self_signed"
  | "self_signed_in_chain"
  | "hostname_mismatch";

// curl openssl.c `SSL certificate problem: %s` with OpenSSL's
// X509_verify_cert_error_string text (1.1.1 spaces, 3.x+ hyphens).
const CURL60_VERIFY_REASONS = new Map<string, Curl60Hint>([
  ["certificate has expired", "certificate_expired"],
  ["certificate is not yet valid", "certificate_not_yet_valid"],
  [
    "certificate is not yet valid or the system clock is incorrect",
    "certificate_not_yet_valid",
  ],
  ["unable to get local issuer certificate", "issuer_unavailable"],
  ["unable to get issuer certificate", "issuer_unavailable"],
  ["unable to verify the first certificate", "issuer_unavailable"],
  ["self-signed certificate", "self_signed"],
  ["self signed certificate", "self_signed"],
  ["self-signed certificate in certificate chain", "self_signed_in_chain"],
  ["self signed certificate in certificate chain", "self_signed_in_chain"],
]);
const CURL60_VERIFY_PROBLEM =
  /^curl: \(60\) SSL certificate problem: (.{1,80})$/;
// curl openssl.c subjectAltName check prints "hostname" or "host name".
const CURL60_HOSTNAME_MISMATCH =
  /^curl: \(60\) SSL: no alternative certificate subject name matches target host ?name '[^'\r\n]{1,253}'$/;

/** Complete public curl exit60 certificate-verification lines only, from the
 * generic E2B caller's confirmed exit. A text observation, not the proven
 * certificate, trust store or cause; hosts and other wording are never kept. */
function curl60Context(stderr: string, truncated: boolean) {
  const lines = stderr.split(/\r?\n/);
  // A truncated final segment may continue past the scan budget.
  const complete = truncated ? lines.slice(0, -1) : lines;
  const hints = new Set<Curl60Hint>();
  for (const line of complete) {
    const reason = CURL60_VERIFY_PROBLEM.exec(line)?.[1];
    const hint =
      reason === undefined
        ? CURL60_HOSTNAME_MISMATCH.test(line)
          ? "hostname_mismatch"
          : undefined
        : CURL60_VERIFY_REASONS.get(reason);
    if (hint) hints.add(hint);
  }
  const hint: Curl60Hint | "multiple" | "unclassified" =
    hints.size > 1
      ? "multiple"
      : (hints.values().next().value ?? "unclassified");
  return {
    attachment_download_curl60_version: 1 as const,
    attachment_download_curl60_line_present: lines.some((line) =>
      /^curl: \(60\) /.test(line),
    ),
    attachment_download_curl60_hint: hint,
  };
}

const SELECTED_CLIENT_ALIASES: Record<
  DownloadInput["httpClient"],
  readonly string[]
> = {
  curl: ["curl", "curl.exe"],
  wget: ["wget", "wget.exe"],
  powershell: ["powershell", "powershell.exe"],
};

// bash/dash/busybox, zsh, Ubuntu command-not-found and cmd.exe wording.
const COMMAND_NOT_FOUND = [
  /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|dash)(?:: line \d{1,6}|: \d{1,6})?: ([^\s'"]{1,128}): (?:command )?not found$/,
  /^(?:\/(?:usr\/)?bin\/)?zsh(?::\d{1,6})?: command not found: ([^\s'"]{1,128})$/,
  /^Command '([^\s']{1,128})' not found, (?:but can be installed with|did you mean):$/,
  /^'([^'\r\n]{1,260})' is not recognized as an internal or external command,$/,
];
const POSIX_SYNTAX = [
  /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|dash)(?:: -c)?(?:: line \d{1,6}|: \d{1,6})?: (?:syntax error near unexpected token `[^\r\n]{1,64}'|unexpected EOF while looking for matching `[^\r\n]{1,4}'|Syntax error: (?:Unterminated quoted string|(?:"[^"\r\n]{1,16}"|[a-z]{1,16}(?: [a-z]{1,16}){0,3}) unexpected(?: \(expecting "[^"\r\n]{1,16}"\))?)|syntax error: (?:unterminated quoted string|unexpected (?:end of file|newline|"[^"\r\n]{1,16}")(?: \(expecting "[^"\r\n]{1,16}"\)| from `[^\r\n]{1,16}' command on line \d{1,6})?))$/,
  /^(?:\/(?:usr\/)?bin\/)?zsh(?::\d{1,6})?: (?:parse error near `[^\r\n]{1,64}'|unmatched ["'`])$/,
];
// cmd.exe and Windows PowerShell parser wording.
const WINDOWS_SYNTAX = [
  /^The syntax of the command is incorrect\.$/,
  /^\S{1,64} was unexpected at this time\.$/,
  /^ {0,8}\+ CategoryInfo {1,16}: ParserError: \(:\) \[\], ParentContainsErrorRecordException$/,
];

/** Complete public shell diagnostic lines only. A missing program name is
 * compared with the selected client's aliases and never kept. This is a text
 * observation, not executable identity or cause proof, and never drives recovery. */
function commandHint(
  stderr: string,
  truncated: boolean,
  httpClient: DownloadInput["httpClient"],
) {
  const lines = stderr.split(/\r?\n/);
  // A truncated final segment may continue past the scan budget.
  const complete = truncated ? lines.slice(0, -1) : lines;
  const hints = new Set<
    | "selected_client_not_found"
    | "other_command_not_found"
    | "posix_syntax"
    | "windows_syntax"
  >();
  for (const line of complete) {
    let missing: string | undefined;
    for (const pattern of COMMAND_NOT_FOUND)
      missing ??= pattern.exec(line)?.[1];
    if (missing !== undefined)
      hints.add(
        SELECTED_CLIENT_ALIASES[httpClient]?.includes(missing)
          ? "selected_client_not_found"
          : "other_command_not_found",
      );
    else if (POSIX_SYNTAX.some((pattern) => pattern.test(line)))
      hints.add("posix_syntax");
    else if (WINDOWS_SYNTAX.some((pattern) => pattern.test(line)))
      hints.add("windows_syntax");
  }
  return hints.size > 1
    ? "multiple"
    : (hints.values().next().value ?? "unclassified");
}

/** Use the same scan budget and whole-line rules for a failed curl upload.
 * Only the closed hint belongs on the upload event. */
export function curlCommandHint(stderr: unknown) {
  if (typeof stderr !== "string") return "unclassified";
  return commandHint(stderr.slice(0, 8192), stderr.length > 8192, "curl");
}

/** One complete own flag line. cmd.exe keeps the space echoed before `||`;
 * conflicting or missing lines stay unknown and one flag never implies another. */
function directoryFlag(lines: string[], pattern: RegExp) {
  let value: boolean | null = null;
  for (const line of lines) {
    const match = pattern.exec(line)?.[1];
    if (match === undefined) continue;
    if (value !== null && value !== (match === "true")) return null;
    value = match === "true";
  }
  return value;
}

/** Probe-time observations from the existing diagnostic, not download-time errno,
 * filesystem capacity or recovery. Raw output (paths, df, mounts) is never kept. */
function directoryProbeContext(
  probe: NonNullable<DownloadInput["directoryProbe"]>,
) {
  if (probe.state !== "returned")
    return {
      attachment_download_directory_probe_version: 1 as const,
      attachment_download_directory_probe_state: "unavailable" as const,
      attachment_download_target_dir_exists: null,
      attachment_download_target_dir_writable: null,
      attachment_download_directory_probe_truncated: null,
    };
  const truncated = probe.truncated === true || probe.output.length > 1024;
  const lines = probe.output.slice(0, 1024).split(/\r?\n/);
  // A truncated final segment may continue past the scan budget.
  const complete = truncated ? lines.slice(0, -1) : lines;
  return {
    attachment_download_directory_probe_version: 1 as const,
    attachment_download_directory_probe_state: "returned" as const,
    attachment_download_target_dir_exists: directoryFlag(
      complete,
      /^target_dir_exists=(true|false) *$/,
    ),
    attachment_download_target_dir_writable: directoryFlag(
      complete,
      /^target_dir_writable=(true|false) *$/,
    ),
    attachment_download_directory_probe_truncated: truncated,
  };
}

/** Only for the selected result's own -1; other exits never read a terminal. */
function downloadTerminalContext(input: DownloadInput) {
  const terminal =
    input.exitCode === -1
      ? readTerminal(ownDataValue(input, "terminal"))
      : undefined;
  if (!terminal) return {};
  return {
    attachment_download_terminal_version: 1 as const,
    attachment_download_terminal_type: terminal.type,
    ...(terminal.runnerSpawnError && {
      attachment_download_runner_spawn_error: terminal.runnerSpawnError,
    }),
    ...(terminal.type === "error" &&
      ownDataValue(input, "desktopNativeCommandTimedOut") === true && {
        attachment_download_desktop_native_timeout_acknowledged: true as const,
      }),
  };
}

/** Only for a remote connection's selected POSIX Bash curl exit 124. The local
 * runner's own timeout uses 124, but so can a wrapped command; neither field
 * says which. A missing receipt stays explicit rather than assumed delivered. */
function remoteExit124Context(input: DownloadInput) {
  const wait = ownDataValue(input, "remoteCommandWait");
  if (
    input.platform !== "posix" ||
    input.shell !== "bash" ||
    input.httpClient !== "curl" ||
    input.exitCode !== 124 ||
    !COMMAND_WAITS.has(wait)
  )
    return {};
  return {
    attachment_download_exit124_version: 1 as const,
    // packages/local emits this final stderr line on timeout. Command output
    // can imitate it and delivery can be incomplete, so report wording only.
    attachment_download_exit124_timeout_marker: input.stderr.endsWith(
      "\n[Command timed out and was terminated]",
    ),
    attachment_download_exit124_wait: wait as AttachmentCommandWait,
    attachment_download_exit124_receipt:
      readTerminal(ownDataValue(input, "terminal"))?.type ??
      ("unavailable" as const),
  };
}

const CURL23_OPEN_WARNING = /^Warning: Failed to open the file \S.*: \S/;
const CURL23_CLIENT_WRITE_ERROR =
  /^curl: \(23\) client returned ERROR on write of \d{1,20} bytes$/;
const CURL23_GENERIC_WRITE_FAILURE =
  /^curl: \(23\) (?:Failure writing output to destination(?:, passed \d{1,20} returned -?\d{1,20})?|Failed writing body(?: \(\d{1,20} != \d{1,20}\))?|Failed writing received data to disk\/application)$/;

/** Only for a remote connection's selected POSIX Bash curl exit 23. curl can
 * print its open warning before a write failure, so the warning wins. The
 * download's `-s` can suppress that warning, so neither write hint proves the
 * file opened. Observed wording only, not the OS cause; paths, byte counts and
 * reasons are never kept. The directory flag is a later `test -d`: false also
 * covers a missing or unreadable destination, and absent means unmeasured. The
 * file state is equally late and permission-only, not proof a write succeeds. */
function remoteCurl23Context(
  input: DownloadInput,
  stderr: string,
  truncated: boolean,
) {
  if (
    input.platform !== "posix" ||
    input.shell !== "bash" ||
    input.httpClient !== "curl" ||
    input.exitCode !== 23 ||
    !COMMAND_WAITS.has(ownDataValue(input, "remoteCommandWait"))
  )
    return {};
  const lines = stderr.split(/\r?\n/);
  // A truncated final segment may continue past the scan budget.
  const complete = truncated ? lines.slice(0, -1) : lines;
  // curl wraps a long warning and repeats its prefix on each continuation.
  const unwrapped = complete
    .join("\n")
    .replace(/\nWarning: (?!Failed to open the file )/g, "")
    .split("\n");
  const observed = (pattern: RegExp) =>
    complete.some((line) => pattern.test(line));
  const client = observed(CURL23_CLIENT_WRITE_ERROR);
  const generic = observed(CURL23_GENERIC_WRITE_FAILURE);
  const isDirectory = ownDataValue(input, "destinationIsDirectory");
  const file = ownDataValue(input, "destinationFile");
  return {
    ...(typeof isDirectory === "boolean" && {
      attachment_download_curl23_destination_is_directory: isDirectory,
    }),
    ...(DESTINATION_FILES.has(file) && {
      attachment_download_curl23_destination_file:
        file as AttachmentDestinationFile,
    }),
    attachment_download_curl23_hint: unwrapped.some((line) =>
      CURL23_OPEN_WARNING.test(line),
    )
      ? ("open_failure_warning" as const)
      : client === generic // Neither, or conflicting wordings.
        ? ("unclassified" as const)
        : client
          ? ("client_write_error" as const)
          : ("generic_write_failure" as const),
  };
}

/** Selected client/shell and reported OS are not executable identity. The shell
 * command can fail in mkdir before its client runs; stderr hints are not cause proof. */
function summarize(input: DownloadInput) {
  const stderr = input.stderr.slice(0, 8192);
  const status =
    input.httpClient === "curl"
      ? /curl:\s*\(22\)\s*The requested URL returned error:\s*([45]\d{2})\b/i.exec(
          stderr,
        )
      : input.httpClient === "wget"
        ? /\bERROR\s+([45]\d{2}):/i.exec(stderr)
        : /The remote server returned an error:\s*\(([45]\d{2})\)/i.exec(
            stderr,
          );
  const signal = !stderr
    ? "empty"
    : status
      ? "http_status"
      : /no space left on device|disk quota exceeded/i.test(stderr)
        ? "disk_full"
        : /permission denied|access is denied|read-only file system/i.test(
              stderr,
            )
          ? "permission"
          : /could not resolve host|unable to resolve host|name or service not known/i.test(
                stderr,
              )
            ? "dns"
            : /certificate|TLS handshake|SSL connect error|schannel:|Could not create SSL\/TLS secure channel/i.test(
                  stderr,
                )
              ? "tls"
              : /syntax error|unexpected token|not recognized as an internal|command not found/i.test(
                    stderr,
                  )
                ? "command_syntax"
                : "other";
  const stderrTruncated = input.stderr.length > 8192;
  return {
    attachment_download_diagnostic_version: 1 as const,
    attachment_download_platform: input.platform,
    attachment_download_shell: input.shell,
    attachment_download_http_client: input.httpClient,
    attachment_download_exit_code:
      Number.isInteger(input.exitCode) &&
      input.exitCode >= -1 &&
      input.exitCode <= 255
        ? input.exitCode
        : null,
    attachment_download_stderr_signal: signal,
    attachment_download_reported_http_status: status ? Number(status[1]) : null,
    attachment_download_stderr_truncated: stderrTruncated,
    ...(input.httpClient === "curl" && input.exitCode === 28
      ? {
          attachment_download_timeout_version: 1 as const,
          attachment_download_timeout_hint: curlTimeoutHint(stderr),
        }
      : {}),
    // For exit 23 the exit code alone names the failing phase (curl's local
    // write); the milestone is only the last positive HTTP/TLS/body boundary.
    ...(input.platform === "windows" &&
    input.shell === "bash" &&
    input.httpClient === "curl" &&
    (input.exitCode === 28 || input.exitCode === 23) &&
    typeof input.curlProgressStdout === "string"
      ? curlProgressContext(input.curlProgressStdout)
      : {}),
    // Cloud scope is a distinct input, so local paths never read it.
    ...(input.platform === "unknown" &&
    input.shell === "bash" &&
    input.httpClient === "curl" &&
    (input.exitCode === 28 || input.exitCode === 35) &&
    typeof input.cloudCurlProgressStdout === "string"
      ? curlProgressContext(input.cloudCurlProgressStdout)
      : {}),
    // Only the generic E2B caller's own confirmed exit opts in.
    ...(input.platform === "unknown" &&
    input.shell === "bash" &&
    input.httpClient === "curl" &&
    input.exitCode === 60 &&
    ownDataValue(input, "cloudCurlExitObserved") === true
      ? curl60Context(stderr, input.stderr.length > 8192)
      : {}),
    ...(input.httpClient === "curl" && input.exitCode === 1
      ? curl1Context(stderr, input.stderr.length > 8192)
      : {}),
    ...(input.httpClient === "curl" && input.exitCode === 35
      ? curl35Context(stderr, input.stderr.length > 8192)
      : {}),
    ...(input.exitCode === 127 || signal === "command_syntax"
      ? {
          attachment_download_command_hint_version: 1 as const,
          attachment_download_command_hint: commandHint(
            stderr,
            input.stderr.length > 8192,
            input.httpClient,
          ),
        }
      : {}),
    ...(input.directoryProbe
      ? directoryProbeContext(input.directoryProbe)
      : {}),
    ...downloadTerminalContext(input),
    ...remoteExit124Context(input),
    ...remoteCurl23Context(input, stderr, stderrTruncated),
    // The wording gates only whether to keep the caller's closed value.
    ...(input.httpClient === "curl" &&
    input.exitCode === 127 &&
    CLIENT_SELECTIONS.has(input.clientSelection) &&
    /\bcurl:\s*inaccessible or not found\b/i.test(stderr)
      ? {
          attachment_client_selection_version: 1 as const,
          attachment_client_selection_reason:
            input.clientSelection as AttachmentClientSelection,
        }
      : {}),
  };
}

export type AttachmentDownloadBoundary = {
  phase:
    | "entry"
    | "validate_url"
    | "shell_context"
    | "http_client"
    | "prepare_command"
    | "curl_capabilities"
    | "powershell_prepare"
    | "download_command"
    | "check_result"
    | "retry_delay"
    | "failure_diagnostics";
  attempt: number;
  resultState: "not_observed" | "success" | "nonzero";
  /** Last shell-context call this download entered; kept only for its phase. */
  shellContextStage?: AttachmentDownloadShellContextStage;
  /** This call's own shell probe outcome; kept only with the detect_shell stage. */
  shellContextDetectResult?: AttachmentDownloadShellDetectResult;
  /** That probe's own relay terminal; kept only with its -1 result. */
  shellContextDetectTerminal?: AttachmentCommandTerminal;
};

/** The awaited call last entered inside the shared shell context, not the
 * native cause, delivery result or recovery. Owned by one download call. */
export type AttachmentDownloadShellContextStage =
  "detect_shell" | "native_path_conversion";
/** How this call's own shell probe failed: its setup command rejected before
 * returning a result, or returned the native wrapper's -1 sentinel or another
 * nonzero exit. Not the cause; cached, declared-Unix, aborted-before-run and
 * successful probes record nothing. */
export type AttachmentDownloadShellDetectResult =
  "rejected" | "nonzero_exit_minus_one" | "nonzero_exit_other";
export type AttachmentDownloadShellContextObservation = {
  stage?: AttachmentDownloadShellContextStage;
  detectShellResult?: AttachmentDownloadShellDetectResult;
  /** Set only with `nonzero_exit_minus_one`, from that probe's own receipt. */
  detectShellTerminal?: AttachmentCommandTerminal;
};
type ShellContextStageContext = {
  attachment_download_shell_context_diagnostic_version: 1;
  attachment_download_shell_context_stage: AttachmentDownloadShellContextStage;
  attachment_download_shell_context_detect_version: 1;
  attachment_download_shell_context_detect_result: AttachmentDownloadShellDetectResult;
  attachment_download_shell_context_detect_terminal_version: 1;
  attachment_download_shell_context_detect_terminal_type: AttachmentCommandTerminalType;
  attachment_download_shell_context_detect_runner_spawn_error: AttachmentRunnerSpawnError;
};

type BoundaryContext = {
  attachment_download_boundary_version: 1;
  attachment_download_phase: AttachmentDownloadBoundary["phase"];
  attachment_download_attempt: number;
  attachment_download_result_state: AttachmentDownloadBoundary["resultState"];
  attachment_download_error_kind:
    "type_error" | "error" | "non_error" | "unreadable";
  attachment_download_result_context_present: boolean;
};
type ResultContext = ReturnType<typeof summarize>;
export type AttachmentDownloadRoute =
  "selection" | "native_method" | "generic_command";
type RouteContext = {
  attachment_download_route_version: 1;
  attachment_download_route: AttachmentDownloadRoute;
  attachment_download_boundary_present: boolean;
};
/** Closed values from the SDK error context that selected a terminal
 * client_error. `connectionLimitPredicate` is the receiver's existing computed
 * predicate (a "connection limit" message phrase or code 4503), recorded as
 * computed; neither input is a receipt of an actual broker connection quota. */
export type AttachmentCommandReceiverClientError = {
  type: "connect" | "transport" | "other" | "unavailable";
  /** SDK codes 0-99 and the public 4503 code; other numbers are `other`. */
  code: number | "other" | "unavailable";
  temporary: boolean | "unavailable";
  connectionLimitPredicate: boolean;
};
/** Observed by the command receiver that selected this rejection. Publish
 * completion is the existing dispatch result, not execution or sender receipt. */
export type AttachmentCommandReceiver = {
  reason: ReceiverCleanupReason;
  connectedObserved: boolean;
  subscribedObserved: boolean;
  publicationStarted: boolean;
  publishCompleted: boolean;
  firstMessageObserved: boolean;
  /** Recorded only with reason `client_error`. */
  clientError?: AttachmentCommandReceiverClientError;
  /** Recorded only with reason `deadline` after publication started. */
  publishUncertainty?: PublishUncertainty;
};
type ReceiverContext = {
  attachment_command_receiver_version: 1;
  attachment_command_receiver_reason: ReceiverCleanupReason;
  attachment_command_receiver_connected_observed: boolean;
  attachment_command_receiver_subscribed_observed: boolean;
  attachment_command_receiver_publication_started: boolean;
  attachment_command_receiver_publish_completed: boolean;
  attachment_command_receiver_first_message_observed: boolean;
};
type ReceiverClientErrorContext = {
  attachment_command_receiver_client_error_version: 1;
  attachment_command_receiver_client_error_type: AttachmentCommandReceiverClientError["type"];
  attachment_command_receiver_client_error_code: AttachmentCommandReceiverClientError["code"];
  attachment_command_receiver_client_error_temporary: AttachmentCommandReceiverClientError["temporary"];
  attachment_command_receiver_client_error_connection_limit_predicate: boolean;
};
const CLIENT_ERROR_KEYS = [
  "attachment_command_receiver_client_error_version",
  "attachment_command_receiver_client_error_type",
  "attachment_command_receiver_client_error_code",
  "attachment_command_receiver_client_error_temporary",
  "attachment_command_receiver_client_error_connection_limit_predicate",
] as const satisfies readonly (keyof ReceiverClientErrorContext)[];

/** An own data property only: never invokes getters or inherited values. */
function ownDataValue(value: unknown, key: string): unknown {
  try {
    if (
      (typeof value !== "object" || value === null) &&
      typeof value !== "function"
    )
      return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

const isClientErrorCode = (
  code: unknown,
): code is AttachmentCommandReceiverClientError["code"] =>
  code === "other" ||
  code === "unavailable" ||
  code === 4503 ||
  (typeof code === "number" &&
    Number.isInteger(code) &&
    code >= 0 &&
    code <= 99);

/** Snapshot an SDK error context's closed type/code/temporary values. Reads
 * no message or other field, and never throws. */
export function readAttachmentCommandReceiverClientError(
  ctx: unknown,
  connectionLimitPredicate: boolean,
): AttachmentCommandReceiverClientError {
  const type = ownDataValue(ctx, "type");
  const error = ownDataValue(ctx, "error");
  const code = ownDataValue(error, "code");
  const temporary = ownDataValue(error, "temporary");
  return {
    type:
      typeof type !== "string"
        ? "unavailable"
        : type === "connect" || type === "transport"
          ? type
          : "other",
    code:
      typeof code !== "number"
        ? "unavailable"
        : isClientErrorCode(code)
          ? code
          : "other",
    temporary: typeof temporary === "boolean" ? temporary : "unavailable",
    connectionLimitPredicate: connectionLimitPredicate === true,
  };
}

/** Validate the whole group from own data fields; any invalid value omits it. */
function clientErrorContext(
  input: unknown,
): ReceiverClientErrorContext | undefined {
  const type = ownDataValue(input, "type");
  const code = ownDataValue(input, "code");
  const temporary = ownDataValue(input, "temporary");
  const predicate = ownDataValue(input, "connectionLimitPredicate");
  if (
    (type !== "connect" &&
      type !== "transport" &&
      type !== "other" &&
      type !== "unavailable") ||
    !isClientErrorCode(code) ||
    (typeof temporary !== "boolean" && temporary !== "unavailable") ||
    typeof predicate !== "boolean"
  )
    return undefined;
  return {
    attachment_command_receiver_client_error_version: 1,
    attachment_command_receiver_client_error_type: type,
    attachment_command_receiver_client_error_code: code,
    attachment_command_receiver_client_error_temporary: temporary,
    attachment_command_receiver_client_error_connection_limit_predicate:
      predicate,
  };
}
type SetupContext = {
  attachment_command_setup_version: 1;
  attachment_command_setup_attempt: 1 | 2;
};
/** The cloud DNS-pin recovery this transfer entered. `unavailable` means the
 * helper settled without a decision; `unobserved` is a pinned result that is
 * not a confirmed process exit, so the original failure was kept. */
export type AttachmentDownloadDnsFallback = {
  decision: CloudAttachmentDnsDecision | "unavailable";
  retryResult: "not_attempted" | "nonzero" | "unobserved" | "threw";
  networkReason?: CloudAttachmentNetworkRefusal;
  egressListShape?: CloudAttachmentEgressListShape;
};
type DnsFallbackContext = {
  attachment_download_dns_fallback_version: 1;
  attachment_download_dns_fallback_decision: AttachmentDownloadDnsFallback["decision"];
  attachment_download_dns_fallback_retry_result: AttachmentDownloadDnsFallback["retryResult"];
  attachment_download_dns_fallback_network_version?: 1;
  attachment_download_dns_fallback_network_reason?: CloudAttachmentNetworkRefusal;
  /** Only beside `egress_list_restricted`; a list shape, not the policy. */
  attachment_download_dns_fallback_egress_list_shape?: CloudAttachmentEgressListShape;
};
type AnyFailureContext = Partial<
  ResultContext &
    BoundaryContext &
    ShellContextStageContext &
    RouteContext &
    ReceiverContext &
    ReceiverClientErrorContext &
    SetupContext &
    DnsFallbackContext
>;
export type AttachmentDownloadFailureContext = AnyFailureContext &
  (
    | ResultContext
    | BoundaryContext
    | RouteContext
    | ReceiverContext
    | SetupContext
    | DnsFallbackContext
  );

/** Bind the receiver's own finite observations to the exact rejection it
 * selected. Never inspects the rejection or replaces it. */
export function recordAttachmentCommandReceiver(
  error: unknown,
  input: AttachmentCommandReceiver,
): void {
  if (
    (typeof error !== "object" || error === null) &&
    typeof error !== "function"
  )
    return;
  try {
    const previous: AnyFailureContext = { ...contexts.get(error) };
    // A reused rejection must not keep an earlier receiver's detail.
    for (const key of CLIENT_ERROR_KEYS) delete previous[key];
    publishUncertainties.delete(error);
    if (
      input.reason === "deadline" &&
      input.publicationStarted === true &&
      input.publishUncertainty?.dispatch_uncertain_stage_v1
    )
      publishUncertainties.set(error, input.publishUncertainty);
    const clientError =
      input.reason === "client_error"
        ? clientErrorContext(input.clientError)
        : undefined;
    contexts.set(error, {
      ...previous,
      attachment_command_receiver_version: 1,
      attachment_command_receiver_reason: input.reason,
      attachment_command_receiver_connected_observed: input.connectedObserved,
      attachment_command_receiver_subscribed_observed: input.subscribedObserved,
      attachment_command_receiver_publication_started: input.publicationStarted,
      attachment_command_receiver_publish_completed: input.publishCompleted,
      attachment_command_receiver_first_message_observed:
        input.firstMessageObserved,
      ...clientError,
    });
  } catch {
    // Optional diagnostics must preserve the original rejection.
  }
}

/** Where the exact rejection's own receiver lost its publish outcome before
 * its deadline. Absent for any other error, reason or wrapper. */
export function getAttachmentCommandPublishUncertainty(
  error: unknown,
): PublishUncertainty | undefined {
  // A WeakMap lookup with a primitive is simply a miss.
  return publishUncertainties.get(error as object);
}

/** Record the setup attempt whose rejection is rethrown; retried attempts'
 * rejections are never marked. */
export function recordAttachmentCommandSetupAttempt(
  error: unknown,
  attempt: number,
): void {
  if (
    ((typeof error !== "object" || error === null) &&
      typeof error !== "function") ||
    (attempt !== 1 && attempt !== 2)
  )
    return;
  try {
    contexts.set(error, {
      ...contexts.get(error),
      attachment_command_setup_version: 1,
      attachment_command_setup_attempt: attempt,
    });
  } catch {
    // Optional diagnostics must preserve the original rejection.
  }
}

/** Bind failure evidence to the route actually selected by attachment staging,
 * including native rejection without an adapter boundary receipt. */
export function recordAttachmentDownloadRoute(
  error: unknown,
  route: AttachmentDownloadRoute,
): void {
  if (
    (typeof error !== "object" || error === null) &&
    typeof error !== "function"
  )
    return;
  try {
    const previous = contexts.get(error);
    contexts.set(error, {
      ...previous,
      attachment_download_route_version: 1,
      attachment_download_route: route,
      attachment_download_boundary_present:
        previous?.attachment_download_boundary_version === 1,
    });
  } catch {
    // Preserve the original rejection if optional diagnostics fail.
  }
}

/** Record only this call's finite rejection boundary, preserving any actual
 * nonzero-result evidence. Never inspect private error properties or replace it. */
export function recordAttachmentDownloadBoundary(
  error: unknown,
  input: AttachmentDownloadBoundary,
): void {
  if (
    (typeof error !== "object" || error === null) &&
    typeof error !== "function"
  )
    return;
  try {
    let kind: BoundaryContext["attachment_download_error_kind"];
    try {
      kind =
        error instanceof TypeError
          ? "type_error"
          : error instanceof Error
            ? "error"
            : "non_error";
    } catch {
      kind = "unreadable";
    }
    const previous: AnyFailureContext = { ...contexts.get(error) };
    // A reused rejection must not keep an earlier call's shell-context stage.
    delete previous.attachment_download_shell_context_diagnostic_version;
    delete previous.attachment_download_shell_context_stage;
    delete previous.attachment_download_shell_context_detect_version;
    delete previous.attachment_download_shell_context_detect_result;
    delete previous.attachment_download_shell_context_detect_terminal_version;
    delete previous.attachment_download_shell_context_detect_terminal_type;
    delete previous.attachment_download_shell_context_detect_runner_spawn_error;
    const stage = input.shellContextStage;
    const detect = input.shellContextDetectResult;
    // Only the probe's own -1 reads its terminal.
    const terminal =
      input.phase === "shell_context" &&
      stage === "detect_shell" &&
      detect === "nonzero_exit_minus_one"
        ? readTerminal(ownDataValue(input, "shellContextDetectTerminal"))
        : undefined;
    contexts.set(error, {
      ...previous,
      attachment_download_boundary_version: 1,
      attachment_download_phase: input.phase,
      attachment_download_attempt: input.attempt,
      attachment_download_result_state: input.resultState,
      attachment_download_error_kind: kind,
      attachment_download_result_context_present:
        previous.attachment_download_diagnostic_version === 1,
      // Missing or unrecognized stages stay absent rather than guessed.
      ...(input.phase === "shell_context" &&
      (stage === "detect_shell" || stage === "native_path_conversion")
        ? {
            attachment_download_shell_context_diagnostic_version: 1 as const,
            attachment_download_shell_context_stage: stage,
          }
        : {}),
      // Only the probe's own closed outcome, never with path conversion.
      ...(input.phase === "shell_context" &&
      stage === "detect_shell" &&
      (detect === "rejected" ||
        detect === "nonzero_exit_minus_one" ||
        detect === "nonzero_exit_other")
        ? {
            attachment_download_shell_context_detect_version: 1 as const,
            attachment_download_shell_context_detect_result: detect,
          }
        : {}),
      ...(terminal && {
        attachment_download_shell_context_detect_terminal_version: 1 as const,
        attachment_download_shell_context_detect_terminal_type: terminal.type,
        ...(terminal.runnerSpawnError && {
          attachment_download_shell_context_detect_runner_spawn_error:
            terminal.runnerSpawnError,
        }),
      }),
    });
  } catch {
    // Optional diagnostics must preserve the original rejection.
  }
}

/** Preserve finite result-bound evidence even when image staging is bypassed. */
export function recordAttachmentDownloadFailure<T extends object>(
  error: T,
  input: DownloadInput,
): T {
  try {
    contexts.set(error, summarize(input));
  } catch {
    // Optional diagnostics must preserve the original rejection.
  }
  return error;
}

/** Add the DNS-pin recovery outcome to the failure it kept. Call after
 * recordAttachmentDownloadFailure, which replaces earlier context. */
export function recordAttachmentDownloadDnsFallback(
  error: object,
  input: AttachmentDownloadDnsFallback,
): void {
  try {
    contexts.set(error, {
      ...contexts.get(error),
      attachment_download_dns_fallback_version: 1,
      attachment_download_dns_fallback_decision: input.decision,
      attachment_download_dns_fallback_retry_result: input.retryResult,
      ...(input.decision === "network_not_verified_open" && input.networkReason
        ? {
            attachment_download_dns_fallback_network_version: 1 as const,
            attachment_download_dns_fallback_network_reason:
              input.networkReason,
            ...(input.networkReason === "egress_list_restricted" &&
            input.egressListShape
              ? {
                  attachment_download_dns_fallback_egress_list_shape:
                    input.egressListShape,
                }
              : {}),
          }
        : {}),
    });
  } catch {
    // Optional diagnostics must preserve the original rejection.
  }
}

export function getAttachmentDownloadFailureContext(
  error: unknown,
): AttachmentDownloadFailureContext | undefined {
  if (
    (typeof error !== "object" || error === null) &&
    typeof error !== "function"
  )
    return;
  const context = contexts.get(error);
  return context && { ...context };
}

export function copyAttachmentDownloadFailureContext<T extends object>(
  from: unknown,
  to: T,
): T {
  const context = getAttachmentDownloadFailureContext(from);
  if (context) contexts.set(to, context);
  return to;
}

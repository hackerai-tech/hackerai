// S3's bounded Code is useful; its Message and canonical request can contain
// object keys, credentials and signing material and must never leave the host.
const STORAGE_ERROR_CODES = [
  "AccessDenied",
  "SignatureDoesNotMatch",
  "ExpiredToken",
  "InvalidToken",
  "InvalidAccessKeyId",
  "RequestTimeTooSkewed",
  "AuthorizationHeaderMalformed",
  "AuthorizationQueryParametersError",
  "BadDigest",
  "InvalidDigest",
  "EntityTooLarge",
  "SlowDown",
  "InternalError",
  "ServiceUnavailable",
] as const;
type StorageErrorCode = (typeof STORAGE_ERROR_CODES)[number];
const STORAGE_ERROR_MARKER = "__HACKERAI_UPLOAD_STORAGE_CODE__:";
const CANONICAL_LENGTH_MARKER = "__HACKERAI_UPLOAD_CANONICAL_LENGTH__:";
const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

export type DesktopUploadHttp = "200" | "other_2xx" | "3xx" | "other";

export function isDesktopUploadHttp(
  value: unknown,
): value is DesktopUploadHttp {
  return (
    value === "200" ||
    value === "other_2xx" ||
    value === "3xx" ||
    value === "other"
  );
}

export function desktopUploadEvidence(
  stdout: string,
): [
  http?: DesktopUploadHttp,
  responseBytesObserved?: boolean,
  redirected?: boolean,
] {
  const observed = /^__HACKERAI_PUT__:200:([01])(?::([01]))?\r?\n?$/.exec(
    stdout,
  );
  if (observed) {
    const bytes = observed[1] === "1";
    return observed[2] === undefined
      ? ["200", bytes]
      : ["200", bytes, observed[2] === "1"];
  }
  const value = /^__HACKERAI_PUT__:([a-z0-9_]+)\r?\n?$/.exec(stdout)?.[1];
  return isDesktopUploadHttp(value) ? [value] : [];
}

const POWERSHELL_UPLOAD_STATUSES = [
  "apparent_200",
  "other_http",
  "empty",
  "unrecognized",
] as const;
export type DesktopPowerShellUploadStatus =
  (typeof POWERSHELL_UPLOAD_STATUSES)[number];

export function isDesktopPowerShellUploadStatus(
  value: unknown,
): value is DesktopPowerShellUploadStatus {
  return POWERSHELL_UPLOAD_STATUSES.some((status) => status === value);
}

/** Classify only how Invoke-WebRequest's formatted output begins. The response
 * body follows these two lines, so never look past them. This is the host's
 * unverified text: a hint about the PUT, never proof that storage kept it. */
export function desktopPowerShellUploadStatus(
  stdout: string,
): DesktopPowerShellUploadStatus {
  if (stdout === "") return "empty";
  if (typeof stdout !== "string") return "unrecognized";
  const status =
    /^(?:\r?\n){0,4}StatusCode {1,16}: ([1-5]\d{2})\r?\nStatusDescription {1,16}:/.exec(
      stdout.slice(0, 128),
    )?.[1];
  if (!status) return "unrecognized";
  return status === "200" ? "apparent_200" : "other_http";
}

// Desktop only: split curl's "status:redirects" write-out before any status
// check. Reduce the count to one bit here, so the count never leaves the host.
// An absent or malformed count stays unknown and keeps the shorter marker.
const SPLIT_DESKTOP_REDIRECTS = `
redirect_evidence=
case "$http_status" in
  [0-9][0-9][0-9]:0) redirect_evidence=:0 ;;
  [0-9][0-9][0-9]:[1-9]|[0-9][0-9][0-9]:[1-9][0-9]) redirect_evidence=:1 ;;
esac
http_status=\${http_status%%:*}`;

// Classify curl's final response locally. The host's report is only a hint,
// never a substitute for storage verification. Leave fallback uploads silent.
// Report only whether the existing bounded sink captured bytes. A failed
// sink can also leave it empty. Never read or forward a successful body.
const REPORT_DESKTOP_HTTP = `
case "$http_status" in
  200)
    if [ -s "$response_file" ]; then
      printf '__HACKERAI_PUT__:200:1%s\\n' "$redirect_evidence"
    else
      printf '__HACKERAI_PUT__:200:0%s\\n' "$redirect_evidence"
    fi
    ;;
  2[0-9][0-9]) printf '__HACKERAI_PUT__:other_2xx\\n' ;;
  3[0-9][0-9]) printf '__HACKERAI_PUT__:3xx\\n' ;;
  [0-9][0-9][0-9]) printf '__HACKERAI_PUT__:other\\n' ;;
esac 2>/dev/null || :`;

/**
 * Unix Desktop uses the login shell, which may be fish. Give the entire
 * generated upload (including any exit marker) to sh as one literal argument.
 * Escape quotes and backslashes outside single quotes: fish interprets some
 * backslashes even inside single quotes, unlike POSIX shells.
 */
export function wrapDesktopPosixUpload(program: string): string {
  const literal = program.replace(
    /['\\]/g,
    (character) => "'\\" + character + "'",
  );
  return `/bin/sh -c '${literal}'`;
}

/** Git Bash's bundled curl can lose characters in file names and fail to
 * read files that Bash itself opens. ASCII paths keep curl's own
 * open, as do names with a second colon (NTFS streams), which Bash cannot open.
 */
function bashOpensWindowsFile(path: string): boolean {
  return /^[A-Za-z]:\/[^:]*$/.test(path) && /[^\x00-\x7f]/.test(path);
}

/** Open the file once on FD 5, before any probe, so only curl reads it and a
 * failed open can never become an empty PUT. Keep curl's read-failure exit code
 * but none of Bash's error text, which contains the path. MSYS can resolve a
 * missing `name` to a sibling `name.exe`; never upload that other file.
 * Open on the group: POSIX shells can exit on a redirection error on the
 * special builtin `exec` before the handler runs. Only duplicate the open FD
 * inside it. `command exec` can spin on Bash 3.2 when this subshell exits.
 */
function openWindowsFileInBash(path: string): string {
  const file = quote(path);
  return `
{ [ -f ${file} ] && ! [ ${file} -ef ${quote(`${path}.exe`)} ] && { exec 5<&0; } <${file}; } 2>/dev/null || {
  printf 'Failed to open upload file\\n' >&2
  exit 26
}`;
}

/** POSIX curl PUT with a private, transient response file. Never print its body.
 * If diagnostic tools/storage are unavailable, preserve the ordinary upload.
 */
export function buildPosixCurlUploadCommand(
  path: string,
  url: string,
  contentType: string,
  options: {
    sslNoRevoke?: boolean;
    signedContentLength?: number;
    reportDesktopHttp?: boolean;
    /** Desktop Windows Git Bash only: see `bashOpensWindowsFile`. */
    desktopWindowsBash?: boolean;
  } = {},
): string {
  const bashOpensFile =
    options.desktopWindowsBash === true && bashOpensWindowsFile(path);
  const input = bashOpensFile
    ? `--data-binary @- ${quote(url)} <&5`
    : `--data-binary @${quote(path)} ${quote(url)}`;
  const request = `-X PUT -H ${quote(`Content-Type: ${contentType}`)} --connect-timeout 15 ${input}`;
  const tlsFlags = options.sslNoRevoke ? " --ssl-no-revoke" : "";
  const signedLength = options.signedContentLength;
  const signedLengthArgument =
    signedLength !== undefined &&
    Number.isSafeInteger(signedLength) &&
    signedLength >= 0
      ? String(signedLength)
      : "";
  const ordinaryUpload = `curl -fsSL${tlsFlags} ${request} -o /dev/null`;
  const writeOut = options.reportDesktopHttp
    ? "%{http_code}:%{num_redirects}"
    : "%{http_code}";
  // FD 4 streams the response through a bounded, best-effort file sink. Always
  // drain the rest so a failed diagnostic write cannot cause curl's EPIPE/23.
  // FD 3 returns HTTP status and curl exit status independently of that sink.
  return `(${bashOpensFile ? openWindowsFileInBash(path) : ""}
case "$(command -v curl)" in
  */snap/bin/curl)
    ${ordinaryUpload}
    exit $?
    ;;
esac
# Native Windows curl cannot open MSYS /dev/fd paths. With fail-with-body,
# use inherited stdout instead, retaining curl's own HTTP error and exit code.
windows_curl=0
case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*|CYGWIN*)
    case "$(curl --help all 2>/dev/null)" in
      *--fail-with-body*) windows_curl=1 ;;
      *) ${ordinaryUpload}; exit $? ;;
    esac
    ;;
esac
if { [ "$windows_curl" = 0 ] && [ ! -d /dev/fd ]; } || ! command -v mktemp >/dev/null 2>&1 || ! command -v head >/dev/null 2>&1 || ! command -v sed >/dev/null 2>&1 || ! command -v cat >/dev/null 2>&1 || ! command -v rm >/dev/null 2>&1; then
  ${ordinaryUpload}
  exit $?
fi
response_file=
trap 'if [ -n "$response_file" ]; then rm -f -- "$response_file"; fi' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
response_file=$(umask 077; mktemp "\${TMPDIR:-/tmp}/hackerai-upload-response.XXXXXXXX" 2>/dev/null) || {
  ${ordinaryUpload}
  exit $?
}
curl_result=$(
  {
    {
      curl_exit=0
      http_status=0
      if [ "$windows_curl" = 1 ]; then
        curl --fail-with-body -sSL${tlsFlags} ${request} >&4 || curl_exit=$?
      else
        http_status=$(curl -sSL -o /dev/fd/4 -w '${writeOut}' ${request}) || curl_exit=$?
      fi
      printf '%s %s' "$http_status" "$curl_exit" >&3
    } 4>&1 |
    { head -c 8192 > "$response_file" || :; cat >/dev/null; } 2>/dev/null
  } 3>&1
)
http_status=\${curl_result% *}${options.reportDesktopHttp ? SPLIT_DESKTOP_REDIRECTS : ""}
curl_exit=\${curl_result##* }
report_storage_rejection() {
  storage_code=$(LC_ALL=C head -c 8192 "$response_file" 2>/dev/null | LC_ALL=C sed -nE 's@.*<Code>(${STORAGE_ERROR_CODES.join("|")})</Code>.*@\\1@p' | head -n 1)
  printf '${STORAGE_ERROR_MARKER}%s\\n' "\${storage_code:-Unknown}" >&2
  signed_length='${signedLengthArgument}'
  if [ "$storage_code" = SignatureDoesNotMatch ] && [ -n "$signed_length" ]; then
    # Compare the storage-observed header locally. Never emit the canonical
    # request, query, path, contents, or the header value itself.
    canonical_length=$(LC_ALL=C sed -nE '/<CanonicalRequest>/,/<\\/CanonicalRequest>/s/^content-length:(0|[1-9][0-9]{0,15})[[:space:]]*$/\\1/p' "$response_file" 2>/dev/null)
    case "$canonical_length" in
      ''|*[!0-9]*) ;;
      "$signed_length") printf '${CANONICAL_LENGTH_MARKER}match\\n' >&2 ;;
      *)
        # Only the direction leaves the host: storage saw more or fewer bytes.
        if [ "$canonical_length" -gt "$signed_length" ] 2>/dev/null; then
          printf '${CANONICAL_LENGTH_MARKER}larger\\n' >&2
        elif [ "$canonical_length" -lt "$signed_length" ] 2>/dev/null; then
          printf '${CANONICAL_LENGTH_MARKER}smaller\\n' >&2
        else
          printf '${CANONICAL_LENGTH_MARKER}mismatch\\n' >&2
        fi
        ;;
    esac
  fi
}
if [ "$windows_curl" = 1 ] && [ "$curl_exit" = 22 ]; then
  report_storage_rejection
  exit 22
fi
if [ "$curl_exit" -ne 0 ]; then exit "$curl_exit"; fi
case "$http_status" in
  [45][0-9][0-9])
    printf 'curl: (22) The requested URL returned error: %s\\n' "$http_status" >&2
    report_storage_rejection
    exit 22
    ;;
esac${options.reportDesktopHttp ? REPORT_DESKTOP_HTTP : ""}
)`;
}

/** The dynamic linker's one complete line for a curl whose libcurl lacks a
 * symbol. Nothing else may be present: any other text is another failure.
 * Callers must separately hold a delivered exit 127 for the same command. */
export function isCurlLoaderFailure(stderr: string): boolean {
  return (
    stderr.length <= 2048 &&
    /^curl: symbol lookup error: (?:\/(?:[^:\r\n]*\/)?)?libcurl\.so(?:\.\d+)*: undefined symbol: [\w.@$]+(?:, version [\w.@$]+)?\r?\n?$/.test(
      stderr,
    )
  );
}

/**
 * Send the PUT once with GNU wget when it is installed; otherwise run
 * `curlCommand` unchanged. The choice is made before any transfer, so a failed
 * wget PUT is final and never followed by curl.
 *
 * The probe parses the PUT's own options, so BusyBox, Wget2 and versions
 * without them keep curl. User/system wgetrc, .netrc and HSTS state are
 * ignored. wget can print the signed URL and host, so its output is dropped
 * and only a fixed line and its exit status are returned.
 */
export function buildGnuWgetUploadCommand(
  path: string,
  url: string,
  contentType: string,
  curlCommand: string,
): string {
  return `(
wget_put() {
  LC_ALL=C wget --no-config --no-netrc --no-hsts --max-redirect=0 --tries=1 --connect-timeout=15 --method=PUT "$@" 2>/dev/null
}
wget_version=$(wget_put --version) || wget_version=
case "$wget_version" in
  "GNU Wget 1."*)
    wget_put -q --header=${quote(`Content-Type: ${contentType}`)} --body-file=${quote(path)} -O /dev/null ${quote(url)} >/dev/null
    wget_exit=$?
    if [ "$wget_exit" -ne 0 ]; then printf 'GNU wget upload failed\\n' >&2; fi
    exit "$wget_exit"
    ;;
esac
${curlCommand}
)`;
}

/** Bounded diagnostics only: never return a URL, signing material or error text. */
export function getUploadFailureDiagnostics(
  uploadUrl: string,
  error: unknown,
  now = Date.now(),
) {
  const fields: {
    upload_reported_http_status: number | null;
    upload_reported_storage_code: StorageErrorCode | null;
    upload_storage_diagnostic_present: boolean;
    upload_canonical_length_check?: "match" | "mismatch";
    /** Only with a mismatch: whether storage received more or fewer bytes
     * than were signed (HAC-147). */
    upload_canonical_length_direction?: "larger" | "smaller";
    upload_signature_age_ms: number | null;
    upload_signature_ttl_ms: number | null;
    upload_signature_remaining_ms: number | null;
  } = {
    upload_reported_http_status: null,
    upload_reported_storage_code: null,
    upload_storage_diagnostic_present: false,
    upload_signature_age_ms: null,
    upload_signature_ttl_ms: null,
    upload_signature_remaining_ms: null,
  };
  // Curl's own diagnostic, optionally wrapped by our upload adapter. An
  // arbitrary number in a filename or another error must not become a status.
  try {
    const text =
      typeof error === "string"
        ? error
        : error instanceof Error
          ? error.message
          : "";
    const status = text.match(
      new RegExp(
        `^(?:Failed to upload file: )?curl: \\(22\\) The requested URL returned error: ([45]\\d{2})(?:\\r?\\n${STORAGE_ERROR_MARKER}(${STORAGE_ERROR_CODES.join("|")}|Unknown))?(?:\\r?\\n${CANONICAL_LENGTH_MARKER}(match|mismatch|larger|smaller))?(?:\\r?\\n)?$`,
      ),
    );
    if (status) {
      fields.upload_reported_http_status = Number(status[1]);
      fields.upload_storage_diagnostic_present = status[2] !== undefined;
      if (status[2] && status[2] !== "Unknown")
        fields.upload_reported_storage_code = status[2] as StorageErrorCode;
      if (status[1] === "403" && status[2] === "SignatureDoesNotMatch") {
        const lengthCheck = status[3];
        if (lengthCheck === "match") {
          fields.upload_canonical_length_check = "match";
        } else if (lengthCheck !== undefined) {
          fields.upload_canonical_length_check = "mismatch";
          if (lengthCheck === "larger" || lengthCheck === "smaller")
            fields.upload_canonical_length_direction = lengthCheck;
        }
      }
    }
  } catch {
    // Diagnostics must preserve even an unusual original error.
  }
  try {
    const params = new URL(uploadUrl).searchParams;
    const dates = params.getAll("X-Amz-Date");
    const lifetimes = params.getAll("X-Amz-Expires");
    if (dates.length !== 1 || lifetimes.length !== 1) return fields;
    const date = dates[0];
    if (!/^\d{8}T\d{6}Z$/.test(date) || !/^\d{1,6}$/.test(lifetimes[0]))
      return fields;
    const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}.000Z`;
    const signedAt = Date.parse(iso);
    const ttl = Number(lifetimes[0]) * 1_000;
    if (
      !Number.isFinite(signedAt) ||
      new Date(signedAt).toISOString() !== iso ||
      ttl <= 0 ||
      !Number.isSafeInteger(now)
    )
      return fields;
    const age = now - signedAt;
    const remaining = ttl - age;
    if (!Number.isSafeInteger(age) || !Number.isSafeInteger(remaining))
      return fields;
    fields.upload_signature_age_ms = age;
    fields.upload_signature_ttl_ms = ttl;
    fields.upload_signature_remaining_ms = remaining;
  } catch {
    // Missing/malformed signing timestamps are unknown, not evidence of expiry.
  }
  // Negative age can indicate clock skew; remaining time is an observation at
  // failure logging, not an assertion about the remote server's clock/access.
  return fields;
}

// Treat a single curl exit-7 line as a hint only. A redirect or proxy can
// change the reported destination. Never retain the host, port or reason text.
export function desktopUploadConnectEvidence(
  uploadUrl: string,
  stderr: string,
) {
  const unknown = { desktop_upload_connect_hint_v1: "unclassified" };
  if (typeof stderr !== "string" || stderr.length > 2048) return unknown;
  const match =
    /^curl: \(7\) Failed to connect to (\S{1,255}) port (\d{1,5})(?: after \d{1,8} ms)?: (.+)\r?\n?$/.exec(
      stderr,
    );
  if (!match) return unknown;
  const [, host, port, reason] = match;
  if (Number(port) < 1 || Number(port) > 65535) return unknown;
  try {
    const url = new URL(uploadUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return unknown;
    const expectedPort = url.port || (url.protocol === "https:" ? "443" : "80");
    return {
      desktop_upload_connect_hint_v1: connectHint(reason),
      desktop_upload_target_matches_v1:
        host.toLowerCase() === url.hostname && port === expectedPort,
    };
  } catch {
    return unknown;
  }
}

function connectHint(reason: string) {
  switch (reason) {
    case "Connection refused":
      return "refused";
    case "Network is unreachable":
    case "No route to host":
    case "Host is unreachable":
      return "unreachable";
    case "Connection timed out":
      return "timed_out";
    case "Couldn't connect to server":
    case "Could not connect to server":
      return "generic";
    default:
      return "unclassified";
  }
}

// Treat a single curl exit-6 line as a hint only. It says which name curl
// reported, not why resolution failed or how another name came to be used.
// Never retain either host or any other output.
export function desktopUploadResolveEvidence(
  uploadUrl: string,
  stderr: string,
): {
  desktop_upload_resolve_hint_v1: "upload_host" | "other_host" | "unclassified";
} {
  const unknown = { desktop_upload_resolve_hint_v1: "unclassified" } as const;
  if (typeof stderr !== "string" || stderr.length > 2048) return unknown;
  const host = /^curl: \(6\) Could not resolve host: (\S{1,253})\r?\n?$/.exec(
    stderr,
  )?.[1];
  if (!host || !isDnsHostname(host)) return unknown;
  try {
    const url = new URL(uploadUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return unknown;
    return {
      desktop_upload_resolve_hint_v1:
        host.toLowerCase() === url.hostname ? "upload_host" : "other_host",
    };
  } catch {
    return unknown;
  }
}

// ASCII letter-digit-hyphen labels. A numeric last label is an IP address or
// malformed, not a name to resolve.
function isDnsHostname(host: string) {
  const labels = host.split(".");
  return (
    labels.every((label) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
    ) && !/^\d+$/.test(labels[labels.length - 1])
  );
}

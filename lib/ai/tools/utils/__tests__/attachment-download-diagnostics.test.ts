import {
  copyAttachmentDownloadFailureContext,
  recordAttachmentDownloadBoundary,
  getAttachmentDownloadFailureContext,
  recordAttachmentDownloadFailure,
  recordAttachmentCommandReceiver,
  recordAttachmentDownloadRoute,
  recordAttachmentCommandSetupAttempt,
  readAttachmentCommandReceiverClientError,
  classifyAttachmentCommandWait,
  type AttachmentCommandReceiver,
} from "../attachment-download-diagnostics";

const input = {
  platform: "windows" as const,
  shell: "bash" as const,
  httpClient: "curl" as const,
  exitCode: 1,
  stderr: "",
};

it.each([
  ["", "empty"],
  ["permission denied: /private/customer", "permission"],
  ["No space left on device", "disk_full"],
  ["curl: (6) Could not resolve host: private.example", "dns"],
  ["schannel: certificate private details", "tls"],
  ["bash: syntax error near unexpected token", "command_syntax"],
  ["unclassified private failure", "other"],
])("retains only a finite stderr hint for %s", (stderr, hint) => {
  const error = Object.freeze(new Error("private original"));
  expect(recordAttachmentDownloadFailure(error, { ...input, stderr })).toBe(
    error,
  );
  const fields = getAttachmentDownloadFailureContext(error);
  expect(fields?.attachment_download_stderr_signal).toBe(hint);
  expect(JSON.stringify(fields)).not.toMatch(
    /customer|private|failure|schannel|certificate/,
  );
  expect(Object.keys(error)).toEqual([]);
});

it.each([
  ["curl", "curl: (22) The requested URL returned error: 403"],
  ["wget", "2026-01-01 ERROR 403: Forbidden."],
  ["powershell", "The remote server returned an error: (403) Forbidden."],
] as const)(
  "binds the reported HTTP status to the selected %s stderr format",
  (httpClient, stderr) => {
    const error = recordAttachmentDownloadFailure(new Error(), {
      ...input,
      httpClient,
      stderr: `${stderr} https://private.example/object?signature=secret`,
    });
    expect(getAttachmentDownloadFailureContext(error)).toMatchObject({
      attachment_download_reported_http_status: 403,
      attachment_download_stderr_signal: "http_status",
    });
    expect(
      JSON.stringify(getAttachmentDownloadFailureContext(error)),
    ).not.toMatch(/private|object|signature|secret/);
  },
);

it("bounds stderr scanning, rejects invalid exits and does not treat arbitrary numbers as HTTP status", () => {
  const error = recordAttachmentDownloadFailure(new Error(), {
    ...input,
    exitCode: Infinity,
    stderr:
      "private403 ".repeat(1000) +
      "curl: (22) The requested URL returned error: 403",
  });
  expect(getAttachmentDownloadFailureContext(error)).toMatchObject({
    attachment_download_exit_code: null,
    attachment_download_reported_http_status: null,
    attachment_download_stderr_signal: "other",
    attachment_download_stderr_truncated: true,
  });
});

it("copies final-attempt evidence without serializing the error or sharing mutable returned fields", () => {
  const final = recordAttachmentDownloadFailure(
    Object.freeze(new Error("secret")),
    {
      ...input,
      exitCode: 22,
      stderr: "curl: (22) The requested URL returned error: 404",
    },
  );
  const combined = copyAttachmentDownloadFailureContext(
    final,
    new Error("combined secret"),
  );
  const read = getAttachmentDownloadFailureContext(combined)!;
  read.attachment_download_exit_code = 0;
  expect(
    getAttachmentDownloadFailureContext(combined)
      ?.attachment_download_exit_code,
  ).toBe(22);
  expect(
    getAttachmentDownloadFailureContext(new Error("unrecorded")),
  ).toBeUndefined();
  expect(getAttachmentDownloadFailureContext(null)).toBeUndefined();
});

it("records unreadable rejection identity without reading private properties and copies the finite boundary", () => {
  const privateRead = jest.fn(() => {
    throw new Error("private getter");
  });
  const unreadable = new Proxy({}, { getPrototypeOf: privateRead });
  Object.defineProperty(unreadable, "message", { get: privateRead });
  recordAttachmentDownloadBoundary(unreadable, {
    phase: "download_command",
    attempt: 1,
    resultState: "not_observed",
  });
  const wrapped = copyAttachmentDownloadFailureContext(
    unreadable,
    new Error("existing wrapper"),
  );
  expect(getAttachmentDownloadFailureContext(wrapped)).toMatchObject({
    attachment_download_error_kind: "unreadable",
    attachment_download_result_context_present: false,
    attachment_download_phase: "download_command",
  });
  // instanceof may inspect the prototype, but private name/message getters are never read.
  expect(privateRead).toHaveBeenCalledTimes(1);
  expect(
    JSON.stringify(getAttachmentDownloadFailureContext(wrapped)),
  ).not.toContain("private");
});

it("classifies the public PowerShell secure-channel failure without exporting private suffixes", () => {
  const error = Object.freeze(new Error("private original"));
  expect(
    recordAttachmentDownloadFailure(error, {
      ...input,
      shell: "cmd",
      httpClient: "powershell",
      stderr:
        "Invoke-WebRequest : The request was aborted: Could not create SSL/TLS secure channel. https://private.example/object?signature=secret",
    }),
  ).toBe(error);
  expect(getAttachmentDownloadFailureContext(error)).toMatchObject({
    attachment_download_stderr_signal: "tls",
    attachment_download_reported_http_status: null,
    attachment_download_stderr_truncated: false,
  });
  expect(
    JSON.stringify(getAttachmentDownloadFailureContext(error)),
  ).not.toMatch(/private|signature|secret|Invoke-WebRequest|secure channel/);
});

it("does not treat a generic PowerShell abort as TLS or scan past the existing budget", () => {
  const classify = (stderr: string) =>
    getAttachmentDownloadFailureContext(
      recordAttachmentDownloadFailure(new Error(), {
        ...input,
        shell: "cmd",
        httpClient: "powershell",
        stderr,
      }),
    );
  expect(classify("The request was aborted")).toMatchObject({
    attachment_download_stderr_signal: "other",
  });
  expect(
    classify("x".repeat(8192) + "Could not create SSL/TLS secure channel"),
  ).toMatchObject({
    attachment_download_stderr_signal: "other",
    attachment_download_stderr_truncated: true,
  });
  expect(
    classify(
      "The remote server returned an error: (403) Forbidden. Could not create SSL/TLS secure channel",
    ),
  ).toMatchObject({
    attachment_download_stderr_signal: "http_status",
    attachment_download_reported_http_status: 403,
  });
});

it.each([
  ["curl: (28) Resolving timed out after 10000 milliseconds", "resolving"],
  ["curl: (28) Connection timed out after 30000 milliseconds", "connect"],
  [
    "curl: (28) Failed to connect to private.example port 443 after 10000 ms: Timeout was reached",
    "connect",
  ],
  ["curl: (28) SSL connection timeout", "tls_handshake"],
  ["curl: (28) SSL/TLS connection timeout", "tls_handshake"],
  [
    "curl: (28) Operation timed out after 30000 milliseconds with 0 bytes received",
    "operation",
  ],
  [
    "curl: (28) Resolving timed out after 10000 milliseconds\ncurl: (28) SSL connection timeout",
    "multiple",
  ],
  ["curl: (28) private unrecognized detail", "unclassified"],
  ["private error mentions Resolving timed out", "unclassified"],
  ["", "unclassified"],
])(
  "keeps only the reported curl28 timeout wording family: %s",
  (stderr, hint) => {
    const original = Object.freeze(new Error("private original"));
    expect(
      recordAttachmentDownloadFailure(original, {
        ...input,
        exitCode: 28,
        stderr: `${stderr}\nhttps://private.example/secret?token=private`,
      }),
    ).toBe(original);
    const fields = getAttachmentDownloadFailureContext(original);
    expect(fields).toMatchObject({
      attachment_download_timeout_version: 1,
      attachment_download_timeout_hint: hint,
      attachment_download_exit_code: 28,
    });
    expect(JSON.stringify(fields)).not.toMatch(
      /private|secret|token|milliseconds|Resolving|Connection|SSL/,
    );
  },
);

it.each([
  ["curl", 7],
  ["curl", 35],
  ["curl", 23],
  ["wget", 28],
  ["powershell", 28],
] as const)(
  "does not assign curl28 wording to selected %s exit%s",
  (httpClient, exitCode) => {
    const original = recordAttachmentDownloadFailure(new Error(), {
      ...input,
      httpClient,
      exitCode,
      stderr: "curl: (28) SSL connection timeout",
    });
    const fields = getAttachmentDownloadFailureContext(original);
    expect(fields).not.toHaveProperty("attachment_download_timeout_version");
    expect(fields).not.toHaveProperty("attachment_download_timeout_hint");
  },
);

it("bounds timeout wording scans and retains it through existing boundary and copy propagation", () => {
  const original = recordAttachmentDownloadFailure(
    new Error("private original"),
    {
      ...input,
      exitCode: 28,
      stderr: "x".repeat(8192) + "\ncurl: (28) Resolving timed out",
    },
  );
  recordAttachmentDownloadBoundary(original, {
    phase: "failure_diagnostics",
    attempt: 3,
    resultState: "nonzero",
  });
  const copy = copyAttachmentDownloadFailureContext(
    original,
    new Error("private wrapper"),
  );
  expect(getAttachmentDownloadFailureContext(copy)).toMatchObject({
    attachment_download_timeout_version: 1,
    attachment_download_timeout_hint: "unclassified",
    attachment_download_stderr_truncated: true,
    attachment_download_attempt: 3,
  });
  const fields = getAttachmentDownloadFailureContext(copy)!;
  fields.attachment_download_exit_code = 0;
  expect(
    getAttachmentDownloadFailureContext(copy)?.attachment_download_exit_code,
  ).toBe(28);
});

const progress = (
  n: string,
  c: string,
  a: string,
  h: string,
  b: string,
  r: string,
) => `hackerai_curl_progress_v1 n=${n} c=${c} a=${a} h=${h} b=${b} r=${r}`;
const zero = "0.000000";
const lookupOnly = progress("0.004211", zero, zero, "000", "0", zero);
const afterTls = ["0.004211", "0.031002", "0.129800"] as const;
const progressFields = (curlProgressStdout?: string, overrides = {}) =>
  getAttachmentDownloadFailureContext(
    recordAttachmentDownloadFailure(new Error("private original"), {
      ...input,
      exitCode: 28,
      stderr: "curl: (28) private detail",
      curlProgressStdout,
      ...overrides,
    }),
  );

it.each([
  [progress(zero, zero, zero, "000", "0", zero), "none_positive"],
  // Measured stall before any TLS/HTTP bytes: no status, so no response.
  [`${progress("0.000037", zero, zero, "000", "0", zero)}\n`, "name_lookup"],
  [progress("0.004211", "0.031002", zero, "000", "0", zero), "connect"],
  // Measured stall after TLS, before headers.
  [`${progress(...afterTls, "000", "0", zero)}\r\n`, "tls_handshake"],
  [progress(...afterTls, "200", "0", zero), "response_status_observed"],
  // Measured stalled body: a status and positive downloaded bytes.
  [progress(...afterTls, "200", "21", zero), "response_body_observed"],
  // Plain HTTP never reports a TLS time; the status still proves a response.
  [
    progress("0.004211", "0.031002", zero, "206", "4096", zero),
    "response_body_observed",
  ],
  // Redirect time accumulates across hops, so other values stay ambiguous.
  [progress(...afterTls, "302", "0", "0.700000"), "redirected_or_ambiguous"],
  [progress(...afterTls, "200", "21", "0.700000"), "redirected_or_ambiguous"],
  [
    progress(zero, zero, zero, "000", "0", "0.000001"),
    "redirected_or_ambiguous",
  ],
])("keeps only the furthest completed curl stage: %j", (stdout, milestone) => {
  const fields = progressFields(stdout);
  expect(fields).toMatchObject({
    attachment_download_timeout_hint: "unclassified",
    attachment_download_curl_progress_version: 1,
    attachment_download_curl_progress_state: "observed",
    attachment_download_curl_progress_milestone: milestone,
    // The marker's status is never projected as a reported HTTP status.
    attachment_download_reported_http_status: null,
  });
  expect(JSON.stringify(fields)).not.toMatch(
    /\d\.\d|hackerai_curl|private|200|206|302|4096/,
  );
});

it.each([
  ["", "absent"],
  [`${lookupOnly}\n${lookupOnly}\n`, "unrecognized"],
  [`${lookupOnly}\nprivate https://private.example/object\n`, "unrecognized"],
  [`private body bytes\n${lookupOnly}\n`, "unrecognized"],
  [` ${lookupOnly}`, "unrecognized"],
  [lookupOnly.slice(0, -4), "unrecognized"],
  [lookupOnly.replace("0.004211", "0,004211"), "unrecognized"],
  [lookupOnly.replace("0.004211", "-0.004211"), "unrecognized"],
  [lookupOnly.replace(" r=0.000000", ""), "unrecognized"],
  [lookupOnly.replace("_v1", "_v2"), "unrecognized"],
  // Body bytes without any HTTP status are contradictory, never a response.
  [progress(...afterTls, "000", "21", zero), "unrecognized"],
  [progress(...afterTls, "099", "0", zero), "unrecognized"],
  [progress(...afterTls, "600", "0", zero), "unrecognized"],
  [progress(...afterTls, "20", "0", zero), "unrecognized"],
  [progress(...afterTls, "200", "21.000000", zero), "unrecognized"],
  [progress(...afterTls, "200", "-1", zero), "unrecognized"],
  [progress(...afterTls, "200", "1".repeat(16), zero), "unrecognized"],
  // The superseded marker shape is never read.
  [
    `hackerai_curl_progress_v1 n=${afterTls[0]} c=${afterTls[1]} a=${afterTls[2]} t=0.253703 r=${zero}`,
    "unrecognized",
  ],
  [lookupOnly + " ".repeat(300), "unrecognized"],
  ["private".repeat(100_000), "unrecognized"],
])(
  "never interprets missing, malformed or extra private stdout: %#",
  (stdout, state) => {
    const fields = progressFields(stdout);
    expect(fields).toMatchObject({
      attachment_download_curl_progress_version: 1,
      attachment_download_curl_progress_state: state,
      attachment_download_curl_progress_milestone: null,
      attachment_download_timeout_hint: "unclassified",
    });
    expect(JSON.stringify(fields)).not.toMatch(/\d\.\d|hackerai_curl|private/);
  },
);

// A curl write failure: the exit code names the local write phase, while the
// marker shows only the last positive network boundary before it.
const curl23Stderr =
  "curl: (23) Failure writing output to destination, passed 16384 returned 4294967295";
const bodyMarker = progress(...afterTls, "200", "16384", zero);

it("keeps the last positive boundary for a final Windows Bash curl exit23", () => {
  const original = Object.freeze(new Error("private original"));
  expect(
    recordAttachmentDownloadFailure(original, {
      ...input,
      exitCode: 23,
      stderr: curl23Stderr,
      directoryProbe: {
        state: "returned",
        output: "private df output",
        truncated: false,
      },
      curlProgressStdout: `${bodyMarker}\r\n`,
    }),
  ).toBe(original);
  const fields = getAttachmentDownloadFailureContext(original);
  expect(fields).toMatchObject({
    attachment_download_exit_code: 23,
    attachment_download_stderr_signal: "other",
    attachment_download_reported_http_status: null,
    attachment_download_target_dir_exists: null,
    attachment_download_target_dir_writable: null,
    attachment_download_curl_progress_version: 1,
    attachment_download_curl_progress_state: "observed",
    attachment_download_curl_progress_milestone: "response_body_observed",
  });
  // Exit23 gains no timeout wording; the marker never becomes a status.
  expect(fields).not.toHaveProperty("attachment_download_timeout_hint");
  expect(Object.keys(original)).toEqual([]);
  expect(JSON.stringify(fields)).not.toMatch(
    /\d\.\d|hackerai_curl|private|200|16384|4294967295|destination/,
  );
  // The same strict parser: absent or repeated markers are never read.
  for (const [stdout, state] of [
    ["", "absent"],
    [`${bodyMarker}\n${bodyMarker}\n`, "unrecognized"],
  ] as const)
    expect(
      progressFields(stdout, { exitCode: 23, stderr: curl23Stderr }),
    ).toMatchObject({
      attachment_download_curl_progress_state: state,
      attachment_download_curl_progress_milestone: null,
    });
});

it.each([
  ["not supplied by the caller", undefined, {}],
  ["a non-28 exit", lookupOnly, { exitCode: 7 }],
  [
    "a real Windows curl exit56 receive failure",
    bodyMarker,
    { exitCode: 56, stderr: "curl: (56) Recv failure: Connection was reset" },
  ],
  // Windows Bash stays exit28/23-only; the cloud's exit35 scope is separate.
  ["a Windows exit 35", lookupOnly, { exitCode: 35 }],
  ["successful exit", lookupOnly, { exitCode: 0 }],
  ["Windows cmd", lookupOnly, { shell: "cmd" }],
  ["POSIX Bash", lookupOnly, { platform: "posix" }],
  ["unknown platform", lookupOnly, { platform: "unknown" }],
  ["wget", lookupOnly, { httpClient: "wget" }],
  ["PowerShell", lookupOnly, { httpClient: "powershell" }],
  // Exit23 is read only on the Windows Bash curl scope.
  [
    "Windows cmd exit23",
    bodyMarker,
    { exitCode: 23, stderr: curl23Stderr, shell: "cmd" },
  ],
  [
    "POSIX Bash exit23",
    bodyMarker,
    { exitCode: 23, stderr: curl23Stderr, platform: "posix" },
  ],
  [
    "unknown-platform exit23",
    bodyMarker,
    { exitCode: 23, stderr: curl23Stderr, platform: "unknown" },
  ],
  [
    "wget exit23",
    bodyMarker,
    { exitCode: 23, stderr: curl23Stderr, httpClient: "wget" },
  ],
] as const)("omits curl progress for %s", (_, stdout, overrides) => {
  const fields = progressFields(stdout, overrides);
  expect(fields).toBeDefined();
  expect(Object.keys(fields!).some((key) => key.includes("progress"))).toBe(
    false,
  );
});

// The generic E2B shape: platform stays unknown, shell bash, client curl.
const cloudProgressFields = (
  exitCode: number,
  cloudCurlProgressStdout?: string,
  overrides = {},
) =>
  getAttachmentDownloadFailureContext(
    recordAttachmentDownloadFailure(new Error("private original"), {
      ...input,
      platform: "unknown",
      exitCode,
      stderr: `curl: (${exitCode}) private detail`,
      cloudCurlProgressStdout,
      ...overrides,
    }),
  );

it.each([28, 35])(
  "reads a cloud curl exit%i marker only through the shared strict parser",
  (exitCode) => {
    const cases = [
      [progress(...afterTls, "000", "0", zero), "observed", "tls_handshake"],
      ["", "absent", null],
      [
        `${lookupOnly}\nprivate https://private.example/x`,
        "unrecognized",
        null,
      ],
    ] as const;
    for (const [stdout, state, milestone] of cases) {
      const fields = cloudProgressFields(exitCode, stdout);
      expect(fields).toMatchObject({
        attachment_download_exit_code: exitCode,
        attachment_download_curl_progress_version: 1,
        attachment_download_curl_progress_state: state,
        attachment_download_curl_progress_milestone: milestone,
      });
      expect(JSON.stringify(fields)).not.toMatch(
        /\d\.\d|hackerai_curl|private/,
      );
    }
  },
);

it.each([
  ["not supplied by the caller", 28, undefined, {}],
  ["another curl exit", 7, lookupOnly, {}],
  // The Windows exit23 scope never extends to the cloud input.
  ["a cloud curl exit23", 23, lookupOnly, {}],
  ["successful exit", 0, lookupOnly, {}],
  // The cloud input never applies to a local transport's platform or client.
  ["a Windows platform", 28, lookupOnly, { platform: "windows" }],
  ["a POSIX platform", 35, lookupOnly, { platform: "posix" }],
  ["cmd", 28, lookupOnly, { shell: "cmd" }],
  ["wget", 35, lookupOnly, { httpClient: "wget" }],
] as const)(
  "omits cloud curl progress for %s",
  (_, exitCode, stdout, overrides) => {
    const fields = cloudProgressFields(exitCode, stdout, overrides);
    expect(fields).toBeDefined();
    expect(Object.keys(fields!).some((key) => key.includes("progress"))).toBe(
      false,
    );
  },
);

const curl1Protocol =
  'curl: (1) Protocol "privateproto" not supported or disabled in libcurl';

it.each([
  [curl1Protocol, true, "protocol_unsupported_or_disabled"],
  [
    `progress\r\n${curl1Protocol}\r\n`,
    true,
    "protocol_unsupported_or_disabled",
  ],
  [
    'curl: (1) Protocol "h t/tp:" not supported or disabled in libcurl',
    true,
    "protocol_unsupported_or_disabled",
  ],
  // Other curl versions' or incomplete wording stays unclassified.
  ['curl: (1) Protocol "privateproto" not supported', true, "unclassified"],
  [`${curl1Protocol} private suffix`, true, "unclassified"],
  [
    'curl: (1) Protocol "private"proto" not supported or disabled in libcurl',
    true,
    "unclassified",
  ],
  [
    `curl: (1) Protocol "${"p".repeat(65)}" not supported or disabled in libcurl`,
    true,
    "unclassified",
  ],
  [
    'curl: (1) Protocol "" not supported or disabled in libcurl',
    true,
    "unclassified",
  ],
  ["curl: (1) private unrecognized detail", true, "unclassified"],
  [curl1Protocol.toUpperCase(), false, "unclassified"],
  [curl1Protocol.replace("Protocol", "protocol"), true, "unclassified"],
  [curl1Protocol.slice("curl: (1) ".length), false, "unclassified"],
  [`private prefix ${curl1Protocol}`, false, "unclassified"],
  [` ${curl1Protocol}`, false, "unclassified"],
  [curl1Protocol.replace("(1)", "(10)"), false, "unclassified"],
  ["curl: option --private: is unknown", false, "unclassified"],
  [
    "curl: (26) Failed to open/read local data from private",
    false,
    "unclassified",
  ],
  ["", false, "unclassified"],
])(
  "keeps only the closed public curl1 wording family: %j",
  (stderr, linePresent, hint) => {
    const original = Object.freeze(new Error("private original"));
    expect(
      recordAttachmentDownloadFailure(original, {
        ...input,
        stderr: `${stderr}\nhttps://private.example/secret?token=private`,
      }),
    ).toBe(original);
    const fields = getAttachmentDownloadFailureContext(original);
    expect(fields).toMatchObject({
      attachment_download_curl1_version: 1,
      attachment_download_curl1_line_present: linePresent,
      attachment_download_curl1_hint: hint,
      attachment_download_exit_code: 1,
      attachment_download_stderr_signal: "other",
    });
    expect(fields).not.toHaveProperty("attachment_download_timeout_hint");
    expect(JSON.stringify(fields)).not.toMatch(
      /private|secret|token|libcurl|Protocol|h t\/tp|ppp/,
    );
    expect(Object.keys(original)).toEqual([]);
  },
);

it.each([
  ["curl", 2],
  ["curl", 26],
  ["curl", 28],
  ["curl", 0],
  ["wget", 1],
  ["powershell", 1],
] as const)(
  "does not assign curl1 wording to selected %s exit%s",
  (httpClient, exitCode) => {
    const fields = getAttachmentDownloadFailureContext(
      recordAttachmentDownloadFailure(new Error(), {
        ...input,
        httpClient,
        exitCode,
        stderr: curl1Protocol,
      }),
    );
    expect(fields).toHaveProperty("attachment_download_exit_code", exitCode);
    for (const key of [
      "attachment_download_curl1_version",
      "attachment_download_curl1_line_present",
      "attachment_download_curl1_hint",
    ])
      expect(fields).not.toHaveProperty(key);
  },
);

it("bounds curl1 wording scans and retains it through existing boundary and copy propagation", () => {
  const classify = (stderr: string) => {
    const original = recordAttachmentDownloadFailure(
      Object.freeze(new Error("private original")),
      { ...input, stderr },
    );
    recordAttachmentDownloadBoundary(original, {
      phase: "failure_diagnostics",
      attempt: 3,
      resultState: "nonzero",
    });
    return getAttachmentDownloadFailureContext(
      copyAttachmentDownloadFailureContext(
        original,
        new Error("private wrapper"),
      ),
    );
  };
  expect(classify(`${"x".repeat(8191)}\n${curl1Protocol}`)).toMatchObject({
    attachment_download_curl1_line_present: false,
    attachment_download_curl1_hint: "unclassified",
    attachment_download_stderr_truncated: true,
  });
  // A public line cut by the existing budget is present but unclassified.
  expect(classify(`${"x".repeat(8150)}\n${curl1Protocol}`)).toMatchObject({
    attachment_download_curl1_line_present: true,
    attachment_download_curl1_hint: "unclassified",
    attachment_download_stderr_truncated: true,
  });
  expect(classify(`${"x".repeat(8100)}\n${curl1Protocol}`)).toMatchObject({
    attachment_download_curl1_version: 1,
    attachment_download_curl1_line_present: true,
    attachment_download_curl1_hint: "protocol_unsupported_or_disabled",
    attachment_download_stderr_truncated: false,
    attachment_download_attempt: 3,
    attachment_download_result_context_present: true,
  });
});

it.each([
  // The budget can end exactly after the wording while the line continues.
  [
    `${"x".repeat(8192 - curl1Protocol.length - 1)}\n${curl1Protocol} private suffix`,
    "unclassified",
  ],
  // A newline-terminated line before the cut remains complete.
  [
    `${"x".repeat(8000)}\n${curl1Protocol}\n${"y".repeat(500)}`,
    "protocol_unsupported_or_disabled",
  ],
])(
  "classifies curl1 wording only from lines completed before truncation (%#)",
  (stderr, hint) => {
    expect(
      getAttachmentDownloadFailureContext(
        recordAttachmentDownloadFailure(new Error(), { ...input, stderr }),
      ),
    ).toMatchObject({
      attachment_download_curl1_line_present: true,
      attachment_download_curl1_hint: hint,
      attachment_download_stderr_truncated: true,
    });
  },
);

const illegalMessage =
  "curl: (35) schannel: next InitializeSecurityContext failed: SEC_E_ILLEGAL_MESSAGE (0x80090326) - This error usually occurs when a fatal SSL/TLS alert is received (e.g. handshake failed). More detail may be available in the Windows System event log.";
const noRevocationCheck =
  "curl: (35) schannel: next InitializeSecurityContext failed: CRYPT_E_NO_REVOCATION_CHECK (0x80092012) - The revocation function was unable to check revocation for the certificate.";
const receiveFailed =
  "curl: (35) schannel: failed to receive handshake, SSL/TLS connection failed";
const opensslSyscall =
  "curl: (35) OpenSSL SSL_connect: SSL_ERROR_SYSCALL in connection to private.example:443 ";
const opensslEof =
  "curl: (35) TLS connect error: OpenSSL/3.0.13: error:0A000126:SSL routines::unexpected eof while reading";
const curl35PrivacyCanary =
  /private|secret|token=|SEC_E|CRYPT_E|0x|Initialize|revocation function|SSL routines|error:0A|OpenSSL\/|connection to|443|event log/;

it.each([
  [illegalMessage, "schannel_illegal_message"],
  [noRevocationCheck, "schannel_revocation_unavailable"],
  [
    "curl: (35) schannel: next InitializeSecurityContext failed: CRYPT_E_REVOCATION_OFFLINE (0x80092013)",
    "schannel_revocation_unavailable",
  ],
  // Localized system text after the symbol and code is accepted, never kept.
  [
    "curl: (35) schannel: initial InitializeSecurityContext failed: SEC_E_INVALID_TOKEN (0x80090308) - Le jeton fourni à la fonction n’est pas valide",
    "schannel_invalid_token",
  ],
  [
    "curl: (35) schannel: next InitializeSecurityContext failed: SEC_E_INTERNAL_ERROR (0x80090304) - The Local Security Authority cannot be contacted",
    "schannel_internal_error",
  ],
  [
    "curl: (35) schannel: initial InitializeSecurityContext failed: SEC_E_ALGORITHM_MISMATCH (0x80090331) - The client and server cannot communicate, because they do not possess a common algorithm.",
    "schannel_algorithm_mismatch",
  ],
  [receiveFailed, "schannel_handshake_receive_failed"],
  [opensslSyscall, "openssl_syscall"],
  [opensslSyscall.trimEnd(), "openssl_syscall"],
  [
    "curl: (35) BoringSSL SSL_connect: SSL_ERROR_SYSCALL in connection to 10.0.0.1:8443 ",
    "openssl_syscall",
  ],
  [opensslEof, "openssl_unexpected_eof"],
  [
    "curl: (35) TLS connect error: OpenSSL/3.5.1: error:0A00010B:SSL routines::wrong version number",
    "openssl_wrong_version",
  ],
  [`progress\r\n${illegalMessage}\r\n`, "schannel_illegal_message"],
  // One repeated family, including both revocation statuses, is not conflicting.
  [
    `${noRevocationCheck}\n${noRevocationCheck}`,
    "schannel_revocation_unavailable",
  ],
  [
    `${noRevocationCheck}\ncurl: (35) schannel: initial InitializeSecurityContext failed: CRYPT_E_REVOCATION_OFFLINE (0x80092013)`,
    "schannel_revocation_unavailable",
  ],
  [`${illegalMessage}\ncurl: (35) private detail`, "schannel_illegal_message"],
  [`${illegalMessage}\n${receiveFailed}`, "multiple"],
  [`${opensslEof}\r\n${opensslSyscall}\r\n`, "multiple"],
])("keeps only a closed public curl35 reason family: %j", (stderr, hint) => {
  const original = Object.freeze(new Error("private original"));
  expect(
    recordAttachmentDownloadFailure(original, {
      ...input,
      shell: "cmd",
      exitCode: 35,
      stderr: `${stderr}\nhttps://private.example/secret?token=private`,
    }),
  ).toBe(original);
  const fields = getAttachmentDownloadFailureContext(original);
  expect(fields).toMatchObject({
    attachment_download_curl35_version: 1,
    attachment_download_curl35_line_present: true,
    attachment_download_curl35_hint: hint,
    attachment_download_exit_code: 35,
  });
  expect(JSON.stringify(fields)).not.toMatch(curl35PrivacyCanary);
  expect(Object.keys(original)).toEqual([]);
});

it.each([
  // Other SSPI statuses, unnamed codes and mismatched pairs stay unclassified.
  [
    "curl: (35) schannel: next InitializeSecurityContext failed: SEC_E_CERT_EXPIRED (0x80090328)",
    true,
  ],
  [
    "curl: (35) schannel: next InitializeSecurityContext failed: Unknown error (0x80092012) - The revocation function was unable to check revocation for the certificate.",
    true,
  ],
  [
    "curl: (35) schannel: next InitializeSecurityContext failed: SEC_E_ILLEGAL_MESSAGE (0x80090308)",
    true,
  ],
  [illegalMessage.replace("(0x80090326)", "(0X80090326)"), true],
  [
    "curl: (35) schannel: next InitializeSecurityContext failed: SEC_E_ILLEGAL_MESSAGE (0x80090326) -",
    true,
  ],
  [illegalMessage.replace("next", "final"), true],
  [`${receiveFailed} private suffix`, true],
  // A socket error replaces the public SSL_ERROR_SYSCALL name.
  [
    "curl: (35) OpenSSL SSL_connect: Connection reset by peer in connection to private.example:443 ",
    true,
  ],
  [opensslSyscall.replace("443", "private"), true],
  // Other library formats, reason codes or a private suffix stay unknown.
  [
    "curl: (35) error:1408F10B:SSL routines:ssl3_get_record:wrong version number",
    true,
  ],
  [opensslEof.replace("0A000126", "0A00010B"), true],
  [opensslEof.replace("OpenSSL/3.0.13", "LibreSSL/3.8.2"), true],
  [`${opensslEof} private`, true],
  // Only Cloud uploads recognize the unversioned wording.
  [opensslEof.replace("OpenSSL/3.0.13: ", ""), true],
  ["curl: (35) private unrecognized detail", true],
  // Only anchored complete curl35 lines count.
  [` ${illegalMessage}`, false],
  [`private prefix ${receiveFailed}`, false],
  [`'${receiveFailed}'`, false],
  [`progress\r${illegalMessage}`, false],
  [illegalMessage.replace("(35)", "(60)"), false],
  [illegalMessage.slice("curl: (35) ".length), false],
  ["", false],
])(
  "leaves unsupported or malformed curl35 wording unclassified: %j",
  (stderr, linePresent) => {
    const fields = getAttachmentDownloadFailureContext(
      recordAttachmentDownloadFailure(Object.freeze(new Error("private")), {
        ...input,
        shell: "cmd",
        exitCode: 35,
        stderr: `${stderr}\nhttps://private.example/secret?token=private`,
      }),
    );
    expect(fields).toMatchObject({
      attachment_download_curl35_version: 1,
      attachment_download_curl35_line_present: linePresent,
      attachment_download_curl35_hint: "unclassified",
    });
    expect(JSON.stringify(fields)).not.toMatch(curl35PrivacyCanary);
  },
);

it.each([
  ["curl", 60],
  ["curl", 28],
  ["curl", 1],
  ["curl", 0],
  ["wget", 35],
  ["powershell", 35],
] as const)(
  "does not assign curl35 wording to selected %s exit%s",
  (httpClient, exitCode) => {
    const fields = getAttachmentDownloadFailureContext(
      recordAttachmentDownloadFailure(new Error(), {
        ...input,
        httpClient,
        exitCode,
        stderr: illegalMessage,
      }),
    );
    expect(fields).toHaveProperty("attachment_download_exit_code", exitCode);
    for (const key of [
      "attachment_download_curl35_version",
      "attachment_download_curl35_line_present",
      "attachment_download_curl35_hint",
    ])
      expect(fields).not.toHaveProperty(key);
  },
);

it.each([
  // A newline-terminated line before the cut remains complete.
  [
    `${"x".repeat(8000)}\r\n${receiveFailed}\r\n${"y".repeat(500)}`,
    true,
    "schannel_handshake_receive_failed",
  ],
  // The budget can end exactly after the wording while the line continues.
  [
    `${"x".repeat(8192 - receiveFailed.length - 1)}\n${receiveFailed} private suffix`,
    true,
    "unclassified",
  ],
  // A public line cut by the existing budget is present but unclassified.
  [`${"x".repeat(8150)}\n${illegalMessage}`, true, "unclassified"],
  [`${"x".repeat(8192)}\n${illegalMessage}`, false, "unclassified"],
])(
  "classifies curl35 wording only from lines completed before truncation (%#)",
  (stderr, linePresent, hint) => {
    expect(
      getAttachmentDownloadFailureContext(
        recordAttachmentDownloadFailure(new Error(), {
          ...input,
          exitCode: 35,
          stderr,
        }),
      ),
    ).toMatchObject({
      attachment_download_curl35_line_present: linePresent,
      attachment_download_curl35_hint: hint,
      attachment_download_stderr_truncated: true,
    });
  },
);

it("adds curl35 fields without changing other context and retains them through boundary and copy propagation", () => {
  const original = Object.freeze(new Error("private original"));
  recordAttachmentDownloadFailure(original, {
    ...input,
    shell: "cmd",
    exitCode: 35,
    stderr: `${noRevocationCheck}\r\n`,
    directoryProbe: {
      state: "returned",
      output: "target_dir_exists=true\r\n",
      truncated: false,
    },
  });
  recordAttachmentDownloadBoundary(original, {
    phase: "failure_diagnostics",
    attempt: 3,
    resultState: "nonzero",
  });
  const copy = copyAttachmentDownloadFailureContext(
    original,
    new Error("private wrapper"),
  );
  const fields = getAttachmentDownloadFailureContext(copy)!;
  expect(fields).toEqual({
    attachment_download_diagnostic_version: 1,
    attachment_download_platform: "windows",
    attachment_download_shell: "cmd",
    attachment_download_http_client: "curl",
    attachment_download_exit_code: 35,
    attachment_download_stderr_signal: "tls",
    attachment_download_reported_http_status: null,
    attachment_download_stderr_truncated: false,
    attachment_download_curl35_version: 1,
    attachment_download_curl35_line_present: true,
    attachment_download_curl35_hint: "schannel_revocation_unavailable",
    attachment_download_directory_probe_version: 1,
    attachment_download_directory_probe_state: "returned",
    attachment_download_target_dir_exists: true,
    attachment_download_target_dir_writable: null,
    attachment_download_directory_probe_truncated: false,
    attachment_download_boundary_version: 1,
    attachment_download_phase: "failure_diagnostics",
    attachment_download_attempt: 3,
    attachment_download_result_state: "nonzero",
    attachment_download_error_kind: "error",
    attachment_download_result_context_present: true,
  });
  fields.attachment_download_curl35_hint = "multiple";
  expect(
    getAttachmentDownloadFailureContext(copy)?.attachment_download_curl35_hint,
  ).toBe("schannel_revocation_unavailable");
  expect(original.message).toBe("private original");
  expect(Object.keys(original)).toEqual([]);
});

// Linux curl/OpenSSL exit60 wording; hosts here are privacy canaries.
const curl60 = (reason: string) =>
  `curl: (60) SSL certificate problem: ${reason}`;
const curl60Expired = curl60("certificate has expired");
const curl60HostMismatch =
  "curl: (60) SSL: no alternative certificate subject name matches target host name 'private.example'";
const curl60Footer = [
  "More details here: https://curl.se/docs/sslcerts.html",
  "",
  "curl failed to verify the legitimacy of the server and therefore could not",
  "establish a secure connection to it. To learn more about this situation and",
  "how to fix it, please visit the web page mentioned above.",
].join("\n");
const curl60PrivacyCanary =
  /private|secret|token|curl\.se|legitimacy|certificate problem|has expired|not yet valid|issuer cert|first cert|self[- ]signed|subject name|target host|clock/;
// The generic E2B caller's own confirmed-exit opt-in.
const cloudCurl60 = {
  ...input,
  platform: "unknown" as const,
  exitCode: 60,
  cloudCurlExitObserved: true as const,
};
const curl60Fields = (stderr: string, overrides: object = {}) =>
  getAttachmentDownloadFailureContext(
    recordAttachmentDownloadFailure(new Error("private original"), {
      ...cloudCurl60,
      stderr: `${stderr}\nhttps://private.example/secret?token=private`,
      ...overrides,
    }),
  );

it.each([
  [curl60Expired, true, "certificate_expired"],
  [`${curl60Expired}\r\n${curl60Footer}\r\n`, true, "certificate_expired"],
  [curl60("certificate is not yet valid"), true, "certificate_not_yet_valid"],
  [
    curl60("certificate is not yet valid or the system clock is incorrect"),
    true,
    "certificate_not_yet_valid",
  ],
  [
    curl60("unable to get local issuer certificate"),
    true,
    "issuer_unavailable",
  ],
  [curl60("unable to get issuer certificate"), true, "issuer_unavailable"],
  [
    curl60("unable to verify the first certificate"),
    true,
    "issuer_unavailable",
  ],
  // OpenSSL 3 hyphenates what 1.1.1 printed with a space.
  [curl60("self-signed certificate"), true, "self_signed"],
  [curl60("self signed certificate"), true, "self_signed"],
  [
    curl60("self-signed certificate in certificate chain"),
    true,
    "self_signed_in_chain",
  ],
  [
    curl60("self signed certificate in certificate chain"),
    true,
    "self_signed_in_chain",
  ],
  [curl60HostMismatch, true, "hostname_mismatch"],
  [
    curl60HostMismatch.replace("target host name", "target hostname"),
    true,
    "hostname_mismatch",
  ],
  [`${curl60Expired}\n${curl60Expired}`, true, "certificate_expired"],
  [`${curl60Expired}\n${curl60HostMismatch}`, true, "multiple"],
  // Other or incomplete wording stays unclassified.
  [curl60("certificate revoked"), true, "unclassified"],
  ["curl: (60) SSL certificate verification failed", true, "unclassified"],
  [curl60("private detail"), true, "unclassified"],
  [`${curl60Expired} private suffix`, true, "unclassified"],
  [curl60("Certificate has expired"), true, "unclassified"],
  [curl60("certificate has expired "), true, "unclassified"],
  [`${curl60HostMismatch} private`, true, "unclassified"],
  [curl60HostMismatch.replace("'private.example'", "''"), true, "unclassified"],
  [
    curl60HostMismatch.replace("'private.example'", "'private'example'"),
    true,
    "unclassified",
  ],
  [curl60Expired.slice("curl: (60) ".length), false, "unclassified"],
  [` ${curl60Expired}`, false, "unclassified"],
  [`private prefix ${curl60Expired}`, false, "unclassified"],
  [curl60Expired.replace("(60)", "(35)"), false, "unclassified"],
  ["", false, "unclassified"],
])(
  "keeps only the closed public cloud curl60 wording family: %j",
  (stderr, linePresent, hint) => {
    const fields = curl60Fields(stderr);
    expect(fields).toMatchObject({
      attachment_download_platform: "unknown",
      attachment_download_exit_code: 60,
      attachment_download_reported_http_status: null,
      attachment_download_curl60_version: 1,
      attachment_download_curl60_line_present: linePresent,
      attachment_download_curl60_hint: hint,
    });
    expect(JSON.stringify(fields)).not.toMatch(curl60PrivacyCanary);
  },
);

const { cloudCurlExitObserved: _optIn, ...withoutOptIn } = cloudCurl60;
const inheritedOptIn = Object.assign(
  Object.create({ cloudCurlExitObserved: true }),
  withoutOptIn,
);
const getterOptIn = Object.defineProperty(
  { ...cloudCurl60 },
  "cloudCurlExitObserved",
  {
    get: () => true,
    enumerable: true,
  },
);

it.each([
  // A local Desktop or runner with an unrecognized OS has the same shape.
  ["no confirmed-exit opt-in", { cloudCurlExitObserved: undefined }],
  ["a non-true opt-in", { cloudCurlExitObserved: "true" }],
  ["another curl exit", { exitCode: 35 }],
  ["curl exit28", { exitCode: 28 }],
  ["successful exit", { exitCode: 0 }],
  ["a Windows platform", { platform: "windows" }],
  ["a POSIX platform", { platform: "posix" }],
  ["cmd", { shell: "cmd" }],
  ["wget", { httpClient: "wget" }],
] as const)("omits cloud curl60 fields for %s", (_, overrides) => {
  const fields = curl60Fields(curl60Expired, overrides);
  expect(fields).toBeDefined();
  expect(Object.keys(fields!).some((key) => key.includes("curl60"))).toBe(
    false,
  );
});

it.each([
  ["an inherited", inheritedOptIn],
  ["a getter", getterOptIn],
])("never reads %s cloud curl60 opt-in", (_, base) => {
  const error = new Error("private original");
  recordAttachmentDownloadFailure(
    error,
    Object.assign(base, { stderr: curl60Expired }),
  );
  const fields = getAttachmentDownloadFailureContext(error);
  expect(fields).toMatchObject({ attachment_download_exit_code: 60 });
  expect(Object.keys(fields!).some((key) => key.includes("curl60"))).toBe(
    false,
  );
});

it.each([
  // A newline-terminated line before the cut remains complete.
  [
    `${"x".repeat(8000)}\r\n${curl60Expired}\r\n${"y".repeat(500)}`,
    true,
    "certificate_expired",
  ],
  // The budget can end exactly after the wording while the line continues.
  [
    `${"x".repeat(8192 - curl60Expired.length - 1)}\n${curl60Expired} private suffix`,
    true,
    "unclassified",
  ],
  // A public line cut by the existing budget is present but unclassified.
  [`${"x".repeat(8150)}\n${curl60Expired}`, true, "unclassified"],
  [`${"x".repeat(8192)}\n${curl60Expired}`, false, "unclassified"],
])(
  "classifies cloud curl60 wording only from lines completed before truncation (%#)",
  (stderr, linePresent, hint) => {
    expect(
      getAttachmentDownloadFailureContext(
        recordAttachmentDownloadFailure(new Error(), {
          ...cloudCurl60,
          stderr,
        }),
      ),
    ).toMatchObject({
      attachment_download_curl60_line_present: linePresent,
      attachment_download_curl60_hint: hint,
      attachment_download_stderr_truncated: true,
    });
  },
);

it("adds only the bounded curl60 group and retains it through boundary and copy propagation", () => {
  const original = Object.freeze(new Error("private original"));
  recordAttachmentDownloadFailure(original, {
    ...cloudCurl60,
    stderr: `${curl60HostMismatch}\n${curl60Footer}\n`,
    cloudCurlProgressStdout: "hackerai_curl_progress_v1 private",
  });
  recordAttachmentDownloadRoute(original, "generic_command");
  const copy = copyAttachmentDownloadFailureContext(
    original,
    new Error("private wrapper"),
  );
  const fields = getAttachmentDownloadFailureContext(copy)!;
  expect(fields).toEqual({
    attachment_download_diagnostic_version: 1,
    attachment_download_platform: "unknown",
    attachment_download_shell: "bash",
    attachment_download_http_client: "curl",
    attachment_download_exit_code: 60,
    attachment_download_stderr_signal: "tls",
    attachment_download_reported_http_status: null,
    attachment_download_stderr_truncated: false,
    attachment_download_curl60_version: 1,
    attachment_download_curl60_line_present: true,
    attachment_download_curl60_hint: "hostname_mismatch",
    attachment_download_route_version: 1,
    attachment_download_route: "generic_command",
    attachment_download_boundary_present: false,
  });
  expect(JSON.stringify(fields)).not.toMatch(curl60PrivacyCanary);
  expect(original.message).toBe("private original");
  expect(Object.keys(original)).toEqual([]);
});

const notRecognized = (program: string) =>
  `'${program}' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n`;
const powerShellParserError = [
  "At C:\\private\\hackerai-transfer.ps1:1 char:20",
  "+ $url='https://private.example' 'x'",
  "+                                ~~~",
  "Unexpected token ''x'' in expression or statement.",
  "    + CategoryInfo          : ParserError: (:) [], ParentContainsErrorRecordException",
  "    + FullyQualifiedErrorId : UnexpectedToken",
].join("\r\n");

it.each([
  // Both previously reported only the coarse command_syntax signal.
  [
    "curl",
    "bash",
    127,
    "/bin/bash: line 1: curl: command not found",
    "selected_client_not_found",
  ],
  [
    "curl",
    "bash",
    2,
    "/bin/bash: -c: line 1: syntax error near unexpected token `('\n/bin/bash: -c: line 1: `curl -o '/private/path' 'https://private.example/x'('",
    "posix_syntax",
  ],
  [
    "curl",
    "bash",
    127,
    "bash: curl: command not found\n",
    "selected_client_not_found",
  ],
  [
    "curl",
    "bash",
    127,
    "/usr/bin/bash: line 1: curl.exe: command not found",
    "selected_client_not_found",
  ],
  ["curl", "bash", 127, "sh: 1: curl: not found", "selected_client_not_found"],
  [
    "curl",
    "bash",
    127,
    "/bin/sh: curl: not found",
    "selected_client_not_found",
  ],
  [
    "curl",
    "bash",
    127,
    "zsh:1: command not found: curl",
    "selected_client_not_found",
  ],
  [
    "curl",
    "bash",
    127,
    "Command 'curl' not found, but can be installed with:\n\nsudo apt install curl",
    "selected_client_not_found",
  ],
  ["curl", "cmd", 9009, notRecognized("curl"), "selected_client_not_found"],
  ["curl", "cmd", 9009, notRecognized("curl.exe"), "selected_client_not_found"],
  [
    "wget",
    "bash",
    127,
    "bash: line 1: wget: command not found\r\n",
    "selected_client_not_found",
  ],
  [
    "wget",
    "bash",
    127,
    "/usr/bin/bash: line 1: wget.exe: command not found",
    "selected_client_not_found",
  ],
  [
    "powershell",
    "cmd",
    9009,
    notRecognized("powershell"),
    "selected_client_not_found",
  ],
  [
    "powershell",
    "bash",
    127,
    "/usr/bin/bash: line 1: powershell.exe: command not found",
    "selected_client_not_found",
  ],
  // Another program, a non-alias spelling or a path is not the selected client.
  [
    "wget",
    "bash",
    127,
    "bash: line 1: curl: command not found",
    "other_command_not_found",
  ],
  [
    "curl",
    "bash",
    127,
    "/bin/bash: line 1: privatetool: command not found",
    "other_command_not_found",
  ],
  [
    "curl",
    "bash",
    127,
    "bash: line 1: Curl: command not found",
    "other_command_not_found",
  ],
  [
    "curl",
    "cmd",
    9009,
    notRecognized("C:\\private\\curl.exe"),
    "other_command_not_found",
  ],
  ["powershell", "cmd", 9009, notRecognized("pwsh"), "other_command_not_found"],
  // Missing selected client while the command's mkdir failed is still a 127 result.
  [
    "curl",
    "bash",
    127,
    "mkdir: cannot create directory '/private': Permission denied\nbash: line 1: curl: command not found",
    "selected_client_not_found",
  ],
  [
    "curl",
    "bash",
    2,
    "bash: -c: line 2: syntax error: unexpected end of file",
    "posix_syntax",
  ],
  [
    "curl",
    "bash",
    2,
    "bash: -c: line 1: syntax error: unexpected end of file from `{' command on line 1",
    "posix_syntax",
  ],
  [
    "curl",
    "bash",
    2,
    "/bin/bash: -c: line 1: unexpected EOF while looking for matching `''\n/bin/bash: -c: line 2: syntax error: unexpected end of file",
    "posix_syntax",
  ],
  ["curl", "bash", 2, 'sh: 1: Syntax error: "(" unexpected', "posix_syntax"],
  [
    "curl",
    "bash",
    2,
    "/bin/sh: 1: Syntax error: Unterminated quoted string",
    "posix_syntax",
  ],
  [
    "curl",
    "bash",
    2,
    "sh: syntax error: unterminated quoted string",
    "posix_syntax",
  ],
  ["powershell", "cmd", 1, powerShellParserError, "windows_syntax"],
  // Conflicting observed families stay explicit; one repeated family does not.
  [
    "curl",
    "bash",
    127,
    "bash: line 1: curl: command not found\nbash: line 1: privatetool: command not found",
    "multiple",
  ],
  [
    "curl",
    "bash",
    127,
    "bash: line 1: curl: command not found\nbash: line 2: curl: command not found",
    "selected_client_not_found",
  ],
  [
    "curl",
    "bash",
    2,
    "/bin/bash: -c: line 1: syntax error near unexpected token `('\nbash: line 1: curl: command not found",
    "multiple",
  ],
  [
    "curl",
    "bash",
    127,
    "zsh:1: command not found: curl\nzsh:1: parse error near `)'",
    "multiple",
  ],
  [
    "curl",
    "cmd",
    9009,
    `${notRecognized("curl")}& was unexpected at this time.\r\n`,
    "multiple",
  ],
  // Eligible results without a complete public shell line stay unclassified.
  ["curl", "bash", 127, "", "unclassified"],
  [
    "curl",
    "bash",
    127,
    "private note: curl: command not found",
    "unclassified",
  ],
  [
    "curl",
    "bash",
    127,
    " bash: line 1: curl: command not found",
    "unclassified",
  ],
  [
    "curl",
    "bash",
    127,
    "bash: line 1: curl: command not found private suffix",
    "unclassified",
  ],
  [
    "curl",
    "bash",
    127,
    "/home/private/bin/bash: line 1: curl: command not found",
    "unclassified",
  ],
  [
    "curl",
    "bash",
    127,
    "bash: line 1: private tool: command not found",
    "unclassified",
  ],
  [
    "curl",
    "bash",
    127,
    "progress\rbash: line 1: curl: command not found",
    "unclassified",
  ],
  [
    "curl",
    "bash",
    2,
    "private text mentions syntax error near unexpected token `('",
    "unclassified",
  ],
  ["curl", "bash", 1, "unexpected token in private input", "unclassified"],
  [
    "curl",
    "cmd",
    1,
    "'curl' is not recognized as an internal command",
    "unclassified",
  ],
] as const)(
  "keeps only a closed command hint for selected %s via %s exit%s: %j",
  (httpClient, shell, exitCode, stderr, hint) => {
    const original = Object.freeze(new Error("private original"));
    expect(
      recordAttachmentDownloadFailure(original, {
        ...input,
        platform: "unknown",
        httpClient,
        shell,
        exitCode,
        stderr,
      }),
    ).toBe(original);
    const fields = getAttachmentDownloadFailureContext(original);
    expect(fields).toMatchObject({
      attachment_download_command_hint_version: 1,
      attachment_download_command_hint: hint,
      attachment_download_http_client: httpClient,
    });
    expect(JSON.stringify(fields)).not.toMatch(
      /private|pwsh|Curl|\.exe|not found|recognized|syntax error|unexpected|token|Command '|apt/,
    );
    expect(Object.keys(original)).toEqual([]);
  },
);

it.each([
  [22, "curl: (22) The requested URL returned error: 403", "http_status"],
  [6, "curl: (6) Could not resolve host: private.example", "dns"],
  [28, "curl: (28) Resolving timed out after 10000 milliseconds", "other"],
  [1, curl1Protocol, "other"],
  [126, "bash: line 1: /usr/bin/curl: Permission denied", "permission"],
  [1, "The syntax of the command is incorrect.", "other"],
  [1, "zsh:1: parse error near `)'", "other"],
])(
  "does not add a command hint to unrelated exit%s results",
  (exitCode, stderr, signal) => {
    const fields = getAttachmentDownloadFailureContext(
      recordAttachmentDownloadFailure(new Error(), {
        ...input,
        exitCode,
        stderr,
      }),
    );
    expect(fields).toHaveProperty("attachment_download_stderr_signal", signal);
    expect(fields).not.toHaveProperty(
      "attachment_download_command_hint_version",
    );
    expect(fields).not.toHaveProperty("attachment_download_command_hint");
  },
);

const selectedMissing = "bash: line 1: curl: command not found";

it.each([
  // The budget can end exactly after the wording while the line continues.
  [
    `${"x".repeat(8192 - selectedMissing.length - 1)}\n${selectedMissing} private suffix`,
    "unclassified",
  ],
  [`${"x".repeat(8192)}\n${selectedMissing}`, "unclassified"],
  // A newline-terminated line before the cut remains complete.
  [
    `${"x".repeat(8000)}\r\n${selectedMissing}\r\n${"y".repeat(500)}`,
    "selected_client_not_found",
  ],
])(
  "classifies command hints only from lines completed before truncation (%#)",
  (stderr, hint) => {
    expect(
      getAttachmentDownloadFailureContext(
        recordAttachmentDownloadFailure(new Error(), {
          ...input,
          exitCode: 127,
          stderr,
        }),
      ),
    ).toMatchObject({
      attachment_download_command_hint: hint,
      attachment_download_stderr_truncated: true,
    });
  },
);

it("retains the command hint through existing boundary and copy propagation", () => {
  const original = recordAttachmentDownloadFailure(
    Object.freeze(new Error("private original")),
    { ...input, exitCode: 127, stderr: selectedMissing },
  );
  recordAttachmentDownloadBoundary(original, {
    phase: "failure_diagnostics",
    attempt: 3,
    resultState: "nonzero",
  });
  const copy = copyAttachmentDownloadFailureContext(
    original,
    new Error("private wrapper"),
  );
  const fields = getAttachmentDownloadFailureContext(copy)!;
  expect(fields).toMatchObject({
    attachment_download_command_hint_version: 1,
    attachment_download_command_hint: "selected_client_not_found",
    attachment_download_attempt: 3,
    attachment_download_result_context_present: true,
  });
  fields.attachment_download_command_hint = "posix_syntax";
  expect(
    getAttachmentDownloadFailureContext(copy)?.attachment_download_command_hint,
  ).toBe("selected_client_not_found");
  expect(
    getAttachmentDownloadFailureContext(original)
      ?.attachment_download_command_hint,
  ).toBe("selected_client_not_found");
  expect(Object.keys(original)).toEqual([]);
});

const notExecutable = "/system/bin/sh: curl: inaccessible or not found";
const selectionFields = (error: object) =>
  Object.fromEntries(
    Object.entries(getAttachmentDownloadFailureContext(error) ?? {}).filter(
      ([key]) => key.startsWith("attachment_client_selection_"),
    ),
  );

it.each([
  "current_probe_positive",
  "cached_probe_positive",
  "current_unverified_default",
  "cached_unverified_default",
] as const)(
  "keeps the %s selection of a curl exit127 not-executable result through copy",
  (clientSelection) => {
    const original = recordAttachmentDownloadFailure(
      Object.freeze(new Error("private original")),
      { ...input, exitCode: 127, stderr: notExecutable, clientSelection },
    );
    const copy = copyAttachmentDownloadFailureContext(
      original,
      new Error("private wrapper"),
    );
    for (const error of [original, copy])
      expect(selectionFields(error)).toEqual({
        attachment_client_selection_version: 1,
        attachment_client_selection_reason: clientSelection,
      });
    // Existing command-hint evidence for the same result is unchanged.
    expect(getAttachmentDownloadFailureContext(copy)).toMatchObject({
      attachment_download_exit_code: 127,
      attachment_download_command_hint: "unclassified",
    });
  },
);

it.each([
  ["another client", { httpClient: "wget" as const }],
  ["another exit", { exitCode: 126 }],
  ["command-not-found wording", { stderr: "sh: curl: not found" }],
  [
    "another program's wording",
    { stderr: "sh: wget: inaccessible or not found" },
  ],
  ["an unrecorded selection", { clientSelection: undefined }],
  ["an unknown value", { clientSelection: "private" as never }],
])("omits client selection for %s", (_case, override) => {
  const error = recordAttachmentDownloadFailure(new Error(), {
    ...input,
    exitCode: 127,
    stderr: notExecutable,
    clientSelection: "current_probe_positive",
    ...override,
  });
  expect(getAttachmentDownloadFailureContext(error)).toHaveProperty(
    "attachment_download_diagnostic_version",
    1,
  );
  expect(selectionFields(error)).toEqual({});
});

const directoryKeys = [
  "attachment_download_directory_probe_version",
  "attachment_download_directory_probe_state",
  "attachment_download_target_dir_exists",
  "attachment_download_target_dir_writable",
  "attachment_download_directory_probe_truncated",
];
const probeFields = (
  directoryProbe: Parameters<
    typeof recordAttachmentDownloadFailure
  >[1]["directoryProbe"],
) =>
  getAttachmentDownloadFailureContext(
    recordAttachmentDownloadFailure(Object.freeze(new Error("private")), {
      ...input,
      exitCode: 23,
      directoryProbe,
    }),
  );
const dfPrivate =
  "Filesystem Size Used Avail Use% Mounted on\n/dev/private-disk 10G 9G 1G 90% /private-mount\n";

it("omits directory probe fields when the caller supplied no observation", () => {
  const fields = probeFields(undefined);
  expect(fields).toHaveProperty("attachment_download_exit_code", 23);
  for (const key of directoryKeys) expect(fields).not.toHaveProperty(key);
});

it("keeps an unavailable directory probe unmeasured rather than false", () => {
  const fields = probeFields({ state: "unavailable" })!;
  expect(fields).toMatchObject({
    attachment_download_directory_probe_version: 1,
    attachment_download_directory_probe_state: "unavailable",
  });
  for (const key of [
    "attachment_download_target_dir_exists",
    "attachment_download_target_dir_writable",
    "attachment_download_directory_probe_truncated",
  ])
    expect(fields[key as keyof typeof fields]).toBeNull();
});

it.each([
  [
    `target_dir_exists=true\ntarget_dir_writable=false\n${dfPrivate}`,
    true,
    false,
  ],
  ["target_dir_exists=false\ntarget_dir_writable=false", false, false],
  // cmd.exe output uses CRLF and keeps the space echoed before `||`.
  ["target_dir_exists=true\r\ntarget_dir_writable=true \r\n", true, true],
  // Each flag is independent; a missing one is never inferred.
  ["target_dir_exists=true\n", true, null],
  [`target_dir_writable=false\n${dfPrivate}`, null, false],
  ["", null, null],
  // Same valid duplicate is kept; a conflicting duplicate is unknown.
  ["target_dir_exists=true\ntarget_dir_exists=true\n", true, null],
  [
    "target_dir_exists=true\ntarget_dir_writable=true\ntarget_dir_exists=false\n",
    null,
    true,
  ],
  // Only complete exact anchored lines count.
  ["target_dir_exists=TRUE\ntarget_dir_writable=yes\n", null, null],
  [" target_dir_exists=true\nprivate target_dir_writable=true\n", null, null],
  ["target_dir_exists=true private\nxtarget_dir_writable=true\n", null, null],
  ["target_dir_exists=true\rtarget_dir_writable=true\n", null, null],
  ["\ttarget_dir_exists=true\ntarget_dir_writable=\ttrue\n", null, null],
])(
  "parses only closed directory probe lines: %j",
  (output, exists, writable) => {
    const fields = probeFields({ state: "returned", output, truncated: false });
    expect(fields).toMatchObject({
      attachment_download_directory_probe_version: 1,
      attachment_download_directory_probe_state: "returned",
      attachment_download_target_dir_exists: exists,
      attachment_download_target_dir_writable: writable,
      attachment_download_directory_probe_truncated: false,
    });
    expect(JSON.stringify(fields)).not.toMatch(
      /private|Filesystem|Mounted|dev\/|90%|=true|=false/,
    );
  },
);

it.each([
  // The scan-cut final line may continue past the existing budget.
  [`target_dir_exists=true\ntarget_dir_writable=true`, true, true, null],
  [`target_dir_exists=false\ntarget_dir_writable=false\n`, true, false, false],
  ["target_dir_exists=true", true, null, null],
  // The helper caps independently even if the caller did not report a cut.
  [
    `target_dir_exists=true\n${"x".repeat(1100)}\ntarget_dir_writable=false\n`,
    false,
    true,
    null,
  ],
  [
    `target_dir_exists=false\n${"x".repeat(1024 - "target_dir_exists=false\n".length - "\ntarget_dir_writable=true".length)}\ntarget_dir_writable=true more`,
    false,
    false,
    null,
  ],
])(
  "drops only the incomplete scan tail of a truncated directory probe (%#)",
  (output, truncated, exists, writable) => {
    expect(probeFields({ state: "returned", output, truncated })).toMatchObject(
      {
        attachment_download_directory_probe_state: "returned",
        attachment_download_target_dir_exists: exists,
        attachment_download_target_dir_writable: writable,
        attachment_download_directory_probe_truncated: true,
      },
    );
  },
);

it("retains directory probe fields through existing boundary and copy propagation", () => {
  const original = recordAttachmentDownloadFailure(
    Object.freeze(new Error("private original")),
    {
      ...input,
      exitCode: 23,
      directoryProbe: {
        state: "returned",
        output: `target_dir_exists=true\r\ntarget_dir_writable=false\r\n${dfPrivate}`,
        truncated: false,
      },
    },
  );
  recordAttachmentDownloadBoundary(original, {
    phase: "failure_diagnostics",
    attempt: 3,
    resultState: "nonzero",
  });
  const fields = getAttachmentDownloadFailureContext(
    copyAttachmentDownloadFailureContext(
      original,
      new Error("private wrapper"),
    ),
  )!;
  expect(fields).toMatchObject({
    attachment_download_directory_probe_state: "returned",
    attachment_download_target_dir_exists: true,
    attachment_download_target_dir_writable: false,
    attachment_download_attempt: 3,
    attachment_download_result_context_present: true,
  });
  expect(JSON.stringify(fields)).not.toMatch(/private|Filesystem|dev\//);
  expect(Object.keys(original)).toEqual([]);
});

const deadlineReceiver: AttachmentCommandReceiver = {
  reason: "deadline",
  connectedObserved: true,
  subscribedObserved: true,
  publicationStarted: true,
  publishCompleted: true,
  firstMessageObserved: false,
};

it("records receiver and setup context on a hostile rejection without touching it", () => {
  const privateRead = jest.fn(() => {
    throw new Error("private trap");
  });
  const hostile = new Proxy(
    {},
    {
      get: privateRead,
      has: privateRead,
      ownKeys: privateRead,
      getOwnPropertyDescriptor: privateRead,
      getPrototypeOf: privateRead,
      set: privateRead,
      defineProperty: privateRead,
    },
  );
  recordAttachmentCommandReceiver(hostile, deadlineReceiver);
  recordAttachmentCommandSetupAttempt(hostile, 2);
  recordAttachmentDownloadRoute(hostile, "native_method");
  const wrapper = copyAttachmentDownloadFailureContext(
    hostile,
    new Error("private wrapper"),
  );
  expect(privateRead).not.toHaveBeenCalled();
  expect(getAttachmentDownloadFailureContext(wrapper)).toEqual({
    attachment_command_receiver_version: 1,
    attachment_command_receiver_reason: "deadline",
    attachment_command_receiver_connected_observed: true,
    attachment_command_receiver_subscribed_observed: true,
    attachment_command_receiver_publication_started: true,
    attachment_command_receiver_publish_completed: true,
    attachment_command_receiver_first_message_observed: false,
    attachment_command_setup_version: 1,
    attachment_command_setup_attempt: 2,
    attachment_download_route_version: 1,
    attachment_download_route: "native_method",
    attachment_download_boundary_present: false,
  });
});

it("retains receiver and setup context through the later existing boundary", () => {
  const error = Object.freeze(new Error("private original"));
  recordAttachmentCommandSetupAttempt(error, 1);
  recordAttachmentCommandReceiver(error, {
    ...deadlineReceiver,
    reason: "presence_missing",
    publicationStarted: false,
    publishCompleted: false,
  });
  recordAttachmentDownloadBoundary(error, {
    phase: "http_client",
    attempt: 0,
    resultState: "not_observed",
  });
  expect(getAttachmentDownloadFailureContext(error)).toMatchObject({
    attachment_command_receiver_reason: "presence_missing",
    attachment_command_receiver_publication_started: false,
    attachment_command_setup_attempt: 1,
    attachment_download_phase: "http_client",
    attachment_download_result_context_present: false,
  });
  expect(Object.keys(error)).toEqual([]);
});

const shellStageKeys = [
  "attachment_download_shell_context_diagnostic_version",
  "attachment_download_shell_context_stage",
  "attachment_download_shell_context_detect_version",
  "attachment_download_shell_context_detect_result",
];
const shellStageFields = (error: unknown) =>
  Object.fromEntries(
    Object.entries(getAttachmentDownloadFailureContext(error) ?? {}).filter(
      ([key]) => shellStageKeys.includes(key),
    ),
  );

it.each([
  ["shell_context", "detect_shell", true],
  ["shell_context", "native_path_conversion", true],
  ["shell_context", undefined, false],
  ["shell_context", "PRIVATE_PATH_CANARY", false],
  ["shell_context", new String("detect_shell"), false],
  ["http_client", "detect_shell", false],
  ["download_command", "native_path_conversion", false],
] as const)(
  "binds the %s/%s shell-context stage only to its own closed phase",
  (phase, stage, recorded) => {
    const error = Object.freeze(new Error("private original"));
    recordAttachmentCommandSetupAttempt(error, 1);
    recordAttachmentDownloadBoundary(error, {
      phase,
      attempt: 0,
      resultState: "not_observed",
      shellContextStage: stage as never,
    });
    expect(shellStageFields(error)).toEqual(
      recorded
        ? {
            attachment_download_shell_context_diagnostic_version: 1,
            attachment_download_shell_context_stage: stage,
          }
        : {},
    );
    expect(getAttachmentDownloadFailureContext(error)).toMatchObject({
      attachment_command_setup_attempt: 1,
      attachment_download_phase: phase,
    });
    expect(
      JSON.stringify(getAttachmentDownloadFailureContext(error)),
    ).not.toMatch(/PRIVATE|private/);
    expect(Object.keys(error)).toEqual([]);
  },
);

it.each([
  ["shell_context", "detect_shell", "rejected", true],
  ["shell_context", "detect_shell", "nonzero_exit_minus_one", true],
  ["shell_context", "detect_shell", "nonzero_exit_other", true],
  ["shell_context", "detect_shell", undefined, false],
  ["shell_context", "detect_shell", -1, false],
  ["shell_context", "detect_shell", "PRIVATE_EXIT_CANARY", false],
  ["shell_context", "native_path_conversion", "nonzero_exit_other", false],
  ["shell_context", undefined, "rejected", false],
  ["http_client", "detect_shell", "nonzero_exit_minus_one", false],
] as const)(
  "binds the %s/%s shell probe result %s only to its own closed stage",
  (phase, stage, detect, recorded) => {
    const error = Object.freeze(new Error("private original"));
    recordAttachmentDownloadBoundary(error, {
      phase,
      attempt: 0,
      resultState: "not_observed",
      shellContextStage: stage as never,
      shellContextDetectResult: detect as never,
    });
    const fields = shellStageFields(error);
    expect(fields).toMatchObject(
      recorded
        ? {
            attachment_download_shell_context_detect_version: 1,
            attachment_download_shell_context_detect_result: detect,
          }
        : {},
    );
    if (!recorded) {
      expect(fields).not.toHaveProperty(
        "attachment_download_shell_context_detect_version",
      );
      expect(fields).not.toHaveProperty(
        "attachment_download_shell_context_detect_result",
      );
    }
    expect(
      JSON.stringify(getAttachmentDownloadFailureContext(error)),
    ).not.toMatch(/PRIVATE|private|-1/);
    expect(Object.keys(error)).toEqual([]);
  },
);

it("clears an earlier shell probe result when the same rejection is recorded again", () => {
  const reused = Object.freeze(new Error("private reused"));
  recordAttachmentDownloadBoundary(reused, {
    phase: "shell_context",
    attempt: 0,
    resultState: "not_observed",
    shellContextStage: "detect_shell",
    shellContextDetectResult: "nonzero_exit_minus_one",
  });
  const copy = copyAttachmentDownloadFailureContext(reused, new Error());
  // A later probe that never reached a result keeps only its own stage.
  recordAttachmentDownloadBoundary(reused, {
    phase: "shell_context",
    attempt: 0,
    resultState: "not_observed",
    shellContextStage: "detect_shell",
  });
  expect(shellStageFields(reused)).toEqual({
    attachment_download_shell_context_diagnostic_version: 1,
    attachment_download_shell_context_stage: "detect_shell",
  });
  recordAttachmentDownloadBoundary(reused, {
    phase: "shell_context",
    attempt: 0,
    resultState: "not_observed",
    shellContextStage: "native_path_conversion",
    shellContextDetectResult: "rejected",
  });
  expect(shellStageFields(reused)).toEqual({
    attachment_download_shell_context_diagnostic_version: 1,
    attachment_download_shell_context_stage: "native_path_conversion",
  });
  expect(shellStageFields(copy)).toEqual({
    attachment_download_shell_context_diagnostic_version: 1,
    attachment_download_shell_context_stage: "detect_shell",
    attachment_download_shell_context_detect_version: 1,
    attachment_download_shell_context_detect_result: "nonzero_exit_minus_one",
  });
});

it("clears an earlier shell-context stage when the same rejection reaches a later boundary", () => {
  const reused = Object.freeze(new Error("private reused"));
  recordAttachmentDownloadBoundary(reused, {
    phase: "shell_context",
    attempt: 0,
    resultState: "not_observed",
    shellContextStage: "native_path_conversion",
  });
  const copy = copyAttachmentDownloadFailureContext(reused, new Error());
  expect(shellStageFields(copy)).toEqual({
    attachment_download_shell_context_diagnostic_version: 1,
    attachment_download_shell_context_stage: "native_path_conversion",
  });
  recordAttachmentCommandSetupAttempt(reused, 2);
  recordAttachmentDownloadBoundary(reused, {
    phase: "download_command",
    attempt: 1,
    resultState: "not_observed",
    // A later caller's stale observation is not this phase's evidence.
    shellContextStage: "detect_shell",
  });
  expect(shellStageFields(reused)).toEqual({});
  expect(getAttachmentDownloadFailureContext(reused)).toMatchObject({
    attachment_command_setup_attempt: 2,
    attachment_download_phase: "download_command",
    attachment_download_attempt: 1,
  });
  // A later shell-context failure without an observed stage is not guessed.
  recordAttachmentDownloadBoundary(reused, {
    phase: "shell_context",
    attempt: 0,
    resultState: "not_observed",
  });
  expect(shellStageFields(reused)).toEqual({});
  // The earlier copy keeps its own finite evidence.
  expect(shellStageFields(copy)).toEqual({
    attachment_download_shell_context_diagnostic_version: 1,
    attachment_download_shell_context_stage: "native_path_conversion",
  });
});

it("keeps setup attempts bounded and primitives unrecorded", () => {
  for (const attempt of [0, 3, 1.5, NaN]) {
    const error = new Error();
    recordAttachmentCommandSetupAttempt(error, attempt);
    expect(getAttachmentDownloadFailureContext(error)).toBeUndefined();
  }
  recordAttachmentCommandReceiver("private", deadlineReceiver);
  recordAttachmentCommandSetupAttempt("private", 1);
  expect(getAttachmentDownloadFailureContext("private")).toBeUndefined();
});

it("reports only the final rejection's receiver context when an earlier failure is wrapped", () => {
  const earlier = new Error("private earlier");
  recordAttachmentCommandReceiver(earlier, deadlineReceiver);
  recordAttachmentCommandSetupAttempt(earlier, 2);
  const final = new Error("private final");
  recordAttachmentCommandReceiver(final, {
    ...deadlineReceiver,
    reason: "client_error",
    subscribedObserved: false,
    publicationStarted: false,
    publishCompleted: false,
  });
  // The existing wrapper copies only the final rejection's evidence.
  const combined = copyAttachmentDownloadFailureContext(
    final,
    new Error("private combined"),
  );
  const fields = getAttachmentDownloadFailureContext(combined)!;
  expect(fields).toMatchObject({
    attachment_command_receiver_reason: "client_error",
    attachment_command_receiver_subscribed_observed: false,
  });
  expect(fields).not.toHaveProperty("attachment_command_setup_attempt");
  // A later attempt record on the final error cannot be replaced by the earlier one.
  recordAttachmentCommandSetupAttempt(final, 1);
  expect(getAttachmentDownloadFailureContext(final)).toMatchObject({
    attachment_command_receiver_reason: "client_error",
    attachment_command_setup_attempt: 1,
  });
  expect(getAttachmentDownloadFailureContext(earlier)).toMatchObject({
    attachment_command_receiver_reason: "deadline",
    attachment_command_setup_attempt: 2,
  });
});

const clientErrorKeys = [
  "attachment_command_receiver_client_error_version",
  "attachment_command_receiver_client_error_type",
  "attachment_command_receiver_client_error_code",
  "attachment_command_receiver_client_error_temporary",
  "attachment_command_receiver_client_error_connection_limit_predicate",
];
const clientErrorFields = (error: unknown) =>
  Object.fromEntries(
    Object.entries(getAttachmentDownloadFailureContext(error) ?? {}).filter(
      ([key]) => clientErrorKeys.includes(key),
    ),
  );
const clientErrorReceiver: AttachmentCommandReceiver = {
  ...deadlineReceiver,
  reason: "client_error",
  subscribedObserved: false,
  publicationStarted: false,
  publishCompleted: false,
};

it.each([
  [
    "a non-temporary connect rejection",
    { type: "connect", error: { code: 3500, temporary: false } },
    { type: "connect", code: "other", temporary: false },
  ],
  [
    "a temporary transport failure",
    { type: "transport", error: { code: 2, temporary: true } },
    { type: "transport", code: 2, temporary: true },
  ],
  [
    "the public connection-limit code",
    { type: "connect", error: { code: 4503 } },
    { type: "connect", code: 4503, temporary: "unavailable" },
  ],
  [
    "the lowest code",
    { type: "connect", error: { code: 0 } },
    { type: "connect", code: 0 },
  ],
  [
    "the highest SDK code",
    { type: "connect", error: { code: 99 } },
    { type: "connect", code: 99 },
  ],
  ["the first server code", { error: { code: 100 } }, { code: "other" }],
  ["a negative code", { error: { code: -1 } }, { code: "other" }],
  ["a fractional code", { error: { code: 1.5 } }, { code: "other" }],
  ["a NaN code", { error: { code: NaN } }, { code: "other" }],
  ["an infinite code", { error: { code: Infinity } }, { code: "other" }],
  ["a numeric string code", { error: { code: "4503" } }, {}],
  ["an object code", { error: { code: { valueOf: () => 4503 } } }, {}],
  ["another SDK error type", { type: "subscribe" }, { type: "other" }],
  ["a numeric type", { type: 7 }, {}],
  ["a string temporary flag", { error: { temporary: "true" } }, {}],
  ["a missing error", { type: "connect" }, { type: "connect" }],
  [
    "a primitive error",
    { type: "transport", error: "PRIVATE" },
    { type: "transport" },
  ],
  ["an absent context", undefined, {}],
  ["a primitive context", "PRIVATE", {}],
])("snapshots only closed SDK fields for %s", (_name, ctx, expected) => {
  expect(readAttachmentCommandReceiverClientError(ctx, false)).toEqual({
    type: "unavailable",
    code: "unavailable",
    temporary: "unavailable",
    connectionLimitPredicate: false,
    ...expected,
  });
});

it("records the supplied connection-limit predicate without re-deriving it from the code", () => {
  // The receiver's computed predicate is the single source; the reader never
  // recomputes it from the code (or reads the message).
  expect(
    readAttachmentCommandReceiverClientError(
      { type: "connect", error: { code: 3501, temporary: false } },
      true,
    ),
  ).toMatchObject({ code: "other", connectionLimitPredicate: true });
  expect(
    readAttachmentCommandReceiverClientError(
      { type: "connect", error: { code: 4503 } },
      false,
    ),
  ).toMatchObject({ code: 4503, connectionLimitPredicate: false });
});

it("reads only own data fields of the SDK context without invoking getters or traps", () => {
  const getter = jest.fn(() => {
    throw new Error("PRIVATE_GETTER");
  });
  const error = { message: "PRIVATE_MESSAGE" };
  for (const key of ["code", "temporary", "message"])
    Object.defineProperty(error, key, { enumerable: true, get: getter });
  const ctx = Object.defineProperty({ error }, "type", {
    enumerable: true,
    get: getter,
  });
  // Inherited values are not the SDK's own context.
  const inherited = Object.create({ type: "connect", error: { code: 1 } });
  const trap = jest.fn(() => {
    throw new Error("PRIVATE_TRAP");
  });
  const hostile = new Proxy(
    {},
    { get: trap, getOwnPropertyDescriptor: trap, ownKeys: trap, has: trap },
  );
  for (const value of [ctx, inherited, hostile])
    expect(readAttachmentCommandReceiverClientError(value, true)).toEqual({
      type: "unavailable",
      code: "unavailable",
      temporary: "unavailable",
      connectionLimitPredicate: true,
    });
  expect(getter).not.toHaveBeenCalled();
});

it("binds a complete closed client-error group only to a client_error receiver", () => {
  const error = Object.freeze(new Error("PRIVATE_ORIGINAL"));
  recordAttachmentCommandReceiver(error, {
    ...clientErrorReceiver,
    clientError: {
      type: "connect",
      code: 4503,
      temporary: false,
      connectionLimitPredicate: true,
    },
  });
  expect(getAttachmentDownloadFailureContext(error)).toEqual({
    attachment_command_receiver_version: 1,
    attachment_command_receiver_reason: "client_error",
    attachment_command_receiver_connected_observed: true,
    attachment_command_receiver_subscribed_observed: false,
    attachment_command_receiver_publication_started: false,
    attachment_command_receiver_publish_completed: false,
    attachment_command_receiver_first_message_observed: false,
    attachment_command_receiver_client_error_version: 1,
    attachment_command_receiver_client_error_type: "connect",
    attachment_command_receiver_client_error_code: 4503,
    attachment_command_receiver_client_error_temporary: false,
    attachment_command_receiver_client_error_connection_limit_predicate: true,
  });
  expect(Object.keys(error)).toEqual([]);

  const other = new Error("PRIVATE_OTHER");
  recordAttachmentCommandReceiver(other, {
    ...deadlineReceiver,
    clientError: {
      type: "transport",
      code: 1,
      temporary: true,
      connectionLimitPredicate: false,
    },
  });
  expect(clientErrorFields(other)).toEqual({});
  expect(getAttachmentDownloadFailureContext(other)).toMatchObject({
    attachment_command_receiver_reason: "deadline",
  });
});

it.each([
  ["an unknown type", { type: "PRIVATE" }],
  ["an unlisted code", { code: 4504 }],
  ["a numeric string code", { code: "4503" }],
  ["a non-finite code", { code: Infinity }],
  ["a string temporary flag", { temporary: "false" }],
  ["a string predicate", { connectionLimitPredicate: "true" }],
  ["a missing predicate", { connectionLimitPredicate: undefined }],
])("omits the whole client-error group for %s", (_name, change) => {
  const error = new Error("PRIVATE_ORIGINAL");
  recordAttachmentCommandReceiver(error, {
    ...clientErrorReceiver,
    clientError: {
      type: "connect",
      code: 3,
      temporary: true,
      connectionLimitPredicate: false,
      ...(change as object),
    } as never,
  });
  expect(clientErrorFields(error)).toEqual({});
  // The existing receiver fields are still recorded.
  expect(getAttachmentDownloadFailureContext(error)).toMatchObject({
    attachment_command_receiver_version: 1,
    attachment_command_receiver_reason: "client_error",
  });
  expect(
    JSON.stringify(getAttachmentDownloadFailureContext(error)),
  ).not.toMatch(/PRIVATE/);
});

it("validates the client-error group from own data fields without invoking getters", () => {
  const getter = jest.fn(() => "connect");
  const clientError = Object.defineProperty(
    { code: 1, temporary: true, connectionLimitPredicate: false },
    "type",
    { enumerable: true, get: getter },
  );
  const error = new Error();
  recordAttachmentCommandReceiver(error, {
    ...clientErrorReceiver,
    clientError: clientError as never,
  });
  expect(getter).not.toHaveBeenCalled();
  expect(clientErrorFields(error)).toEqual({});
  expect(getAttachmentDownloadFailureContext(error)).toMatchObject({
    attachment_command_receiver_reason: "client_error",
  });
});

it("clears an earlier client-error group when a reused rejection is recorded again", () => {
  const reused = Object.freeze(new Error("PRIVATE_REUSED"));
  const group = {
    type: "transport",
    code: 2,
    temporary: true,
    connectionLimitPredicate: false,
  } as const;
  recordAttachmentCommandReceiver(reused, {
    ...clientErrorReceiver,
    clientError: group,
  });
  recordAttachmentCommandSetupAttempt(reused, 2);
  const copy = copyAttachmentDownloadFailureContext(reused, new Error());
  const expected = {
    attachment_command_receiver_client_error_version: 1,
    attachment_command_receiver_client_error_type: "transport",
    attachment_command_receiver_client_error_code: 2,
    attachment_command_receiver_client_error_temporary: true,
    attachment_command_receiver_client_error_connection_limit_predicate: false,
  };
  expect(clientErrorFields(copy)).toEqual(expected);

  // A later reason on the same rejection never keeps the earlier detail.
  recordAttachmentCommandReceiver(reused, deadlineReceiver);
  expect(clientErrorFields(reused)).toEqual({});
  expect(getAttachmentDownloadFailureContext(reused)).toMatchObject({
    attachment_command_receiver_reason: "deadline",
    attachment_command_setup_attempt: 2,
  });

  // An invalid replacement group does not partially inherit the earlier one.
  recordAttachmentCommandReceiver(reused, {
    ...clientErrorReceiver,
    clientError: group,
  });
  recordAttachmentCommandReceiver(reused, {
    ...clientErrorReceiver,
    clientError: { ...group, code: 4504 } as never,
  });
  expect(clientErrorFields(reused)).toEqual({});

  // The copy keeps its own complete group.
  expect(clientErrorFields(copy)).toEqual(expected);
});

it("retains the client-error group through later route and boundary records but not a result overwrite", () => {
  const error = new Error("PRIVATE_ORIGINAL");
  recordAttachmentCommandReceiver(error, {
    ...clientErrorReceiver,
    clientError: {
      type: "connect",
      code: "other",
      temporary: "unavailable",
      connectionLimitPredicate: true,
    },
  });
  recordAttachmentDownloadBoundary(error, {
    phase: "http_client",
    attempt: 0,
    resultState: "not_observed",
  });
  recordAttachmentDownloadRoute(error, "native_method");
  expect(clientErrorFields(error)).toEqual({
    attachment_command_receiver_client_error_version: 1,
    attachment_command_receiver_client_error_type: "connect",
    attachment_command_receiver_client_error_code: "other",
    attachment_command_receiver_client_error_temporary: "unavailable",
    attachment_command_receiver_client_error_connection_limit_predicate: true,
  });
  // A returned-result failure replaces earlier rejection context entirely.
  recordAttachmentDownloadFailure(error, input);
  expect(clientErrorFields(error)).toEqual({});
});

describe("attachment command terminal source", () => {
  const terminalFields = (error: unknown) =>
    Object.fromEntries(
      Object.entries(getAttachmentDownloadFailureContext(error) ?? {}).filter(
        ([key]) => /_terminal_|runner_spawn_error/.test(key),
      ),
    );
  const runner = { type: "error", runnerSpawnError: "spawn_enoent" } as const;

  it("keeps a download terminal only for the result's own -1", () => {
    const minusOne = recordAttachmentDownloadFailure(new Error("x"), {
      ...input,
      exitCode: -1,
      terminal: runner,
    });
    expect(terminalFields(minusOne)).toEqual({
      attachment_download_terminal_version: 1,
      attachment_download_terminal_type: "error",
      attachment_download_runner_spawn_error: "spawn_enoent",
    });
    const other = recordAttachmentDownloadFailure(new Error("x"), {
      ...input,
      exitCode: 22,
      terminal: runner,
    });
    expect(terminalFields(other)).toEqual({});
    // A runner category never accompanies an exit frame.
    const exit = recordAttachmentDownloadFailure(new Error("x"), {
      ...input,
      exitCode: -1,
      terminal: { type: "exit", runnerSpawnError: "spawn_enoent" },
    });
    expect(terminalFields(exit)).toEqual({
      attachment_download_terminal_version: 1,
      attachment_download_terminal_type: "exit",
    });
  });

  it("never invokes getters or keeps values outside the closed sets", () => {
    const getter = jest.fn(() => "error");
    const cases: unknown[] = [
      Object.defineProperty({}, "type", { get: getter, enumerable: true }),
      new Proxy(
        {},
        {
          getOwnPropertyDescriptor() {
            throw new Error("PRIVATE_TRAP");
          },
        },
      ),
      Object.create({ type: "error" }),
      { type: "PRIVATE_TYPE" },
    ];
    for (const terminal of cases) {
      const error = new Error("x");
      recordAttachmentDownloadFailure(error, {
        ...input,
        exitCode: -1,
        terminal: terminal as never,
      });
      expect(getAttachmentDownloadFailureContext(error)).toMatchObject({
        attachment_download_exit_code: -1,
      });
      expect(terminalFields(error)).toEqual({});
    }
    const spawn = new Error("x");
    recordAttachmentDownloadFailure(spawn, {
      ...input,
      exitCode: -1,
      terminal: {
        type: "error",
        runnerSpawnError: "PRIVATE spawn /bin/bash" as never,
      },
    });
    expect(terminalFields(spawn)).toEqual({
      attachment_download_terminal_version: 1,
      attachment_download_terminal_type: "error",
    });
    expect(getter).not.toHaveBeenCalled();
  });

  it("keeps a probe terminal only with its -1 and drops it on reuse", () => {
    const reused = new Error("x");
    const boundary = {
      phase: "shell_context",
      attempt: 0,
      resultState: "not_observed",
      shellContextStage: "detect_shell",
      shellContextDetectTerminal: runner,
    } as const;
    recordAttachmentDownloadBoundary(reused, {
      ...boundary,
      shellContextDetectResult: "nonzero_exit_minus_one",
    });
    expect(terminalFields(reused)).toEqual({
      attachment_download_shell_context_detect_terminal_version: 1,
      attachment_download_shell_context_detect_terminal_type: "error",
      attachment_download_shell_context_detect_runner_spawn_error:
        "spawn_enoent",
    });
    recordAttachmentDownloadBoundary(reused, {
      ...boundary,
      shellContextDetectResult: "nonzero_exit_other",
    });
    expect(terminalFields(reused)).toEqual({});
    recordAttachmentDownloadBoundary(reused, {
      ...boundary,
      shellContextDetectResult: "nonzero_exit_minus_one",
    });
    recordAttachmentDownloadBoundary(reused, {
      ...boundary,
      phase: "download_command",
      shellContextDetectResult: "nonzero_exit_minus_one",
    });
    expect(terminalFields(reused)).toEqual({});
  });
});

describe("remote curl exit 23 wording", () => {
  const openWarning =
    "Warning: Failed to open the file /PRIVATE/report.pdf: Permission denied";
  const writeFailure = "curl: (23) Failure writing output to destination";
  const clientError = "curl: (23) client returned ERROR on write of 331 bytes";
  const remote = {
    ...input,
    platform: "posix" as const,
    exitCode: 23,
    remoteCommandWait: "under_half" as const,
  };
  const contextFor = (candidate: object) =>
    getAttachmentDownloadFailureContext(
      recordAttachmentDownloadFailure(
        new Error("PRIVATE original"),
        candidate as typeof remote,
      ),
    );

  it.each([
    [openWarning, "open_failure_warning"],
    // The generic failure that follows an open warning never hides it.
    [`${openWarning}\r\n${writeFailure}\r\n`, "open_failure_warning"],
    // curl wraps long warnings at whitespace, or inside an unbroken path.
    [
      `Warning: Failed to open the file \nWarning: /PRIVATE/${"p".repeat(60)}\nWarning: pp.pdf: Is a \nWarning: directory\n${writeFailure}`,
      "open_failure_warning",
    ],
    [`Warning: PRIVATE other\n${openWarning}`, "open_failure_warning"],
    [`${openWarning}\n${clientError}`, "open_failure_warning"],
    // Measured with macOS curl 8.14.1 -fsSL writing to a directory.
    [`${clientError}\n`, "client_write_error"],
    // Measured with Linux curl 7.88.1 -fsSL for a directory and for /dev/full.
    [`${writeFailure}\n`, "generic_write_failure"],
    [
      `${writeFailure}, passed 1369 returned 4294967295`,
      "generic_write_failure",
    ],
    [`${writeFailure}, passed 1369 returned -1`, "generic_write_failure"],
    ["curl: (23) Failed writing body", "generic_write_failure"],
    ["curl: (23) Failed writing body (0 != 1369)\n", "generic_write_failure"],
    [
      "curl: (23) Failed writing received data to disk/application",
      "generic_write_failure",
    ],
    // A partial warning adds nothing to a complete generic failure.
    [
      `Warning: Failed to open the file \n${writeFailure}`,
      "generic_write_failure",
    ],
    // Conflicting write wordings stay ambiguous.
    [`${clientError}\n${writeFailure}`, "unclassified"],
    // Partial, embedded, reworded or other-exit text is never guessed.
    ["", "unclassified"],
    ["Warning: Failed to open the file", "unclassified"],
    ["Warning: Failed to open the file /PRIVATE/report.pdf", "unclassified"],
    [`PRIVATE ${openWarning}`, "unclassified"],
    [`PRIVATE ${writeFailure}`, "unclassified"],
    [`${writeFailure} PRIVATE`, "unclassified"],
    [`${clientError} PRIVATE`, "unclassified"],
    [clientError.replace("331", "PRIVATE"), "unclassified"],
    [clientError.replace("331", "3".repeat(21)), "unclassified"],
    ["curl: (23) PRIVATE detail", "unclassified"],
    [writeFailure.replace("(23)", "(56)"), "unclassified"],
  ])("keeps only the closed wording family: %j", (stderr, hint) => {
    const context = contextFor({ ...remote, stderr });
    expect(context).toMatchObject({
      attachment_download_exit_code: 23,
      attachment_download_curl23_hint: hint,
    });
    expect(JSON.stringify(context)).not.toMatch(
      /PRIVATE|report\.pdf|directory|Warning|writing|ERROR|bytes|33|1369|4294967295/,
    );
  });

  it.each([
    // The budget can end exactly after the wording while the line continues.
    [
      `${"x".repeat(8192 - writeFailure.length - 1)}\n${writeFailure} PRIVATE`,
      "unclassified",
    ],
    [`${"x".repeat(8192)}\n${openWarning}`, "unclassified"],
    [`${openWarning}\n${"x".repeat(8192)}`, "open_failure_warning"],
  ])("reads only lines completed before truncation (%#)", (stderr, hint) => {
    expect(contextFor({ ...remote, stderr })).toMatchObject({
      attachment_download_stderr_truncated: true,
      attachment_download_curl23_hint: hint,
    });
  });

  it("keeps only an own boolean destination observation", () => {
    const key = "attachment_download_curl23_destination_is_directory";
    for (const destinationIsDirectory of [true, false])
      expect(contextFor({ ...remote, destinationIsDirectory })).toHaveProperty(
        key,
        destinationIsDirectory,
      );
    const getter = jest.fn(() => true);
    for (const candidate of [
      remote,
      { ...remote, destinationIsDirectory: "PRIVATE" },
      Object.defineProperty({ ...remote }, "destinationIsDirectory", {
        get: getter,
      }),
    ]) {
      const context = contextFor(candidate);
      expect(context).toHaveProperty("attachment_download_curl23_hint");
      expect(context).not.toHaveProperty(key);
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it("keeps only an own closed destination file state", () => {
    const key = "attachment_download_curl23_destination_file";
    for (const destinationFile of ["writable", "not_writable", "unconfirmed"])
      expect(contextFor({ ...remote, destinationFile })).toHaveProperty(
        key,
        destinationFile,
      );
    const getter = jest.fn(() => "writable");
    for (const candidate of [
      remote,
      { ...remote, destinationFile: "PRIVATE" },
      { ...remote, destinationFile: true },
      Object.defineProperty({ ...remote }, "destinationFile", { get: getter }),
    ]) {
      const context = contextFor(candidate);
      expect(context).toHaveProperty("attachment_download_curl23_hint");
      expect(context).not.toHaveProperty(key);
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it("stays absent outside the remote POSIX Bash curl exit 23 scope", () => {
    const getter = jest.fn(() => "under_half");
    const { remoteCommandWait: _optIn, ...withoutOptIn } = remote;
    for (const candidate of [
      withoutOptIn,
      { ...remote, remoteCommandWait: "PRIVATE" },
      Object.defineProperty({ ...withoutOptIn }, "remoteCommandWait", {
        get: getter,
      }),
      { ...remote, platform: "windows" },
      { ...remote, platform: "unknown" },
      { ...remote, shell: "cmd" },
      { ...remote, httpClient: "wget" },
      { ...remote, exitCode: 22 },
      { ...remote, exitCode: 124 },
    ]) {
      const context = contextFor(
        Object.defineProperties(candidate, {
          stderr: { value: openWarning },
          destinationIsDirectory: { value: true },
          destinationFile: { value: "writable" },
        }),
      );
      expect(context).toHaveProperty("attachment_download_exit_code");
      expect(context).not.toHaveProperty("attachment_download_curl23_hint");
      expect(context).not.toHaveProperty(
        "attachment_download_curl23_destination_is_directory",
      );
      expect(context).not.toHaveProperty(
        "attachment_download_curl23_destination_file",
      );
    }
    expect(getter).not.toHaveBeenCalled();
  });
});

describe("remote exit 124 wait", () => {
  it.each([
    [0, "under_half"],
    [59_999, "under_half"],
    [60_000, "half_to_near"],
    [113_999, "half_to_near"],
    [114_000, "near_deadline"],
    [120_000, "near_deadline"],
    [132_000, "near_deadline"],
    [132_001, "beyond_deadline"],
    [-1, undefined],
    [Number.NaN, undefined],
    [Number.POSITIVE_INFINITY, undefined],
  ])("reduces a %sms wait on a 120s command to %s", (elapsed, wait) => {
    expect(classifyAttachmentCommandWait(elapsed, 120_000)).toBe(wait);
  });

  it("scales with the configured timeout and rejects an unusable one", () => {
    expect(classifyAttachmentCommandWait(30_000, 30_000)).toBe("near_deadline");
    expect(classifyAttachmentCommandWait(30_000, 0)).toBeUndefined();
  });

  it.each([
    ["PRIVATE\n[Command timed out and was terminated]", true],
    ["[Command timed out and was terminated]", false],
    ["\n[Command timed out and was terminated] PRIVATE", false],
  ] as const)(
    "checks only the complete runner suffix (case %#)",
    (stderr, expected) => {
      const context = getAttachmentDownloadFailureContext(
        recordAttachmentDownloadFailure(
          {},
          {
            ...input,
            platform: "posix",
            shell: "bash",
            httpClient: "curl",
            exitCode: 124,
            remoteCommandWait: "near_deadline",
            stderr,
          },
        ),
      );
      expect(context?.attachment_download_exit124_timeout_marker).toBe(
        expected,
      );
      expect(JSON.stringify(context)).not.toMatch(/PRIVATE|timed out/);
    },
  );

  it("omits the group for a wait outside the closed set and never reads getters", () => {
    const getter = jest.fn(() => "near_deadline");
    const base = {
      ...input,
      platform: "posix" as const,
      exitCode: 124,
      terminal: { type: "exit" as const },
    };
    for (const candidate of [
      { ...base, remoteCommandWait: "PRIVATE 120000ms" as never },
      { ...base, remoteCommandWait: 120_000 as never },
      Object.defineProperty({ ...base }, "remoteCommandWait", { get: getter }),
      base,
    ]) {
      const context = getAttachmentDownloadFailureContext(
        recordAttachmentDownloadFailure(new Error("x"), candidate),
      );
      expect(context).toMatchObject({ attachment_download_exit_code: 124 });
      expect(JSON.stringify(context)).not.toMatch(/exit124|PRIVATE|120000/);
    }
    expect(getter).not.toHaveBeenCalled();
  });
});

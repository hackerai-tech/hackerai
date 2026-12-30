import {
  desktopPowerShellUploadStatus,
  desktopUploadConnectEvidence,
  desktopUploadResolveEvidence,
  getUploadFailureDiagnostics,
} from "../sandbox-upload-diagnostics";

const signedUrl =
  "https://upload.example/private-file?X-Amz-Date=20261025T175700Z&X-Amz-Expires=60&X-Amz-Credential=fixture-credential&X-Amz-Signature=fixture-signature";
const now = Date.parse("2026-10-25T17:57:09.000Z");

test("reports a curl HTTP failure and signing timing without signing material", () => {
  const result = getUploadFailureDiagnostics(
    signedUrl,
    new Error(
      "Failed to upload file: curl: (22) The requested URL returned error: 403",
    ),
    now,
  );
  expect(result).toEqual({
    upload_reported_http_status: 403,
    upload_reported_storage_code: null,
    upload_storage_diagnostic_present: false,
    upload_signature_age_ms: 9_000,
    upload_signature_ttl_ms: 60_000,
    upload_signature_remaining_ms: 51_000,
  });
  expect(JSON.stringify(result)).not.toMatch(
    /upload\.example|private-file|fixture-|X-Amz/,
  );
});

test.each([
  ["2026-10-25T17:59:00Z", 120_000, -60_000],
  ["2026-10-25T17:56:59Z", -1_000, 61_000],
])(
  "retains signed timing for expiry or clock-skew investigation (%s)",
  (time, age, remaining) => {
    expect(
      getUploadFailureDiagnostics(signedUrl, "", Date.parse(time)),
    ).toMatchObject({
      upload_signature_age_ms: age,
      upload_signature_remaining_ms: remaining,
    });
  },
);

test.each([
  "not-a-url",
  "https://upload.example/no-signature",
  signedUrl.replace("20261025", "20260230"),
  signedUrl.replace("Expires=60", "Expires=0"),
  signedUrl.replace("Expires=60", "Expires=Infinity"),
  `${signedUrl}&X-Amz-Date=20261025T175700Z`,
  `${signedUrl}&X-Amz-Expires=90`,
])("keeps unavailable signing timing unknown (%s)", (url) => {
  expect(
    getUploadFailureDiagnostics(
      url,
      "curl: (22) The requested URL returned error: 500",
      now,
    ),
  ).toEqual({
    upload_reported_http_status: 500,
    upload_reported_storage_code: null,
    upload_storage_diagnostic_present: false,
    upload_signature_age_ms: null,
    upload_signature_ttl_ms: null,
    upload_signature_remaining_ms: null,
  });
});

test.each([
  "File not found: /private/403",
  "server returned 403",
  "File not found: /private/Failed to upload file: curl: (22) The requested URL returned error: 403",
  "File not found: /private/report\ncurl: (22) The requested URL returned error: 403",
  "curl: (22) The requested URL returned error: 403-private-data",
  "curl: (22) The requested URL returned error: 403 https://private.example",
  "curl: (35) SSL connection failed",
  "curl: (22) The requested URL returned error: 403\n__HACKERAI_UPLOAD_STORAGE_CODE__:private-data",
  "curl: (22) The requested URL returned error: 403\n__HACKERAI_UPLOAD_STORAGE_CODE__:AccessDenied\nprivate-data",
])("does not guess an HTTP status from arbitrary error text (%s)", (error) => {
  expect(
    getUploadFailureDiagnostics(signedUrl, error, now)
      .upload_reported_http_status,
  ).toBeNull();
});

test("unusual errors and invalid clocks cannot break failure logging", () => {
  const error = new Error();
  Object.defineProperty(error, "message", {
    get: () => {
      throw new Error("unreadable");
    },
  });
  expect(() =>
    getUploadFailureDiagnostics(signedUrl, error, now),
  ).not.toThrow();
  expect(
    getUploadFailureDiagnostics(signedUrl, error, NaN).upload_signature_age_ms,
  ).toBeNull();
});

describe("PowerShell upload status", () => {
  const formatted = (code: string, description = "OK") =>
    `StatusCode        : ${code}\r\nStatusDescription : ${description}\r\n`;
  const body = "Content           : {}\r\nRawContent        : HTTP/1.1 ";

  test.each([
    ["Windows PowerShell", `\r\n\r\n${formatted("200")}${body}`, "200"],
    ["PowerShell 7", `\n${formatted("200").replaceAll("\r", "")}`, "200"],
    ["an empty reason phrase", formatted("200", ""), "200"],
    ["a later conflicting body", formatted("200") + formatted("403"), "200"],
    ["another 2xx", `\r\n\r\n${formatted("204", "No Content")}`, "other"],
    ["a redirect", formatted("307", "Temporary Redirect"), "other"],
    ["a later 200 in the body", formatted("503") + formatted("200"), "other"],
  ])("classifies the leading status for %s", (_, stdout, expected) => {
    expect(desktopPowerShellUploadStatus(stdout)).toBe(
      expected === "200" ? "apparent_200" : "other_http",
    );
  });

  test.each([
    ["only blank lines", "\r\n\r\n"],
    ["a status only in the body", `PRIVATE\r\n${formatted("200")}`],
    ["an indented status", ` ${formatted("200")}`],
    ["a status after many blank lines", "\r\n".repeat(5) + formatted("200")],
    ["a status beyond the prefix", "\n".repeat(200) + formatted("200")],
    ["no description", "StatusCode        : 200\r\n"],
    ["another second line", `StatusCode        : 200\r\n${body}`],
    ["a truncated description label", formatted("200").slice(0, 40)],
    ["a reason on the status line", formatted("200 OK")],
    ["a long number", formatted("2000")],
    ["an impossible status", formatted("999")],
    ["a named status", formatted("OK")],
    ["a duplicated status line", `StatusCode : 403\r\n${formatted("200")}`],
    ["overlong padding", formatted("200").replace(" :", `${" ".repeat(20)}:`)],
    ["the POSIX marker", "__HACKERAI_PUT__:200:1\n"],
    ["non-string output", undefined as unknown as string],
  ])("does not recognize %s", (_, stdout) => {
    expect(desktopPowerShellUploadStatus(stdout)).toBe("unrecognized");
  });

  test("separates empty output", () => {
    expect(desktopPowerShellUploadStatus("")).toBe("empty");
  });
});

describe("Windows curl connect hints", () => {
  const line = "curl: (7) Failed to connect to UPLOAD.example port 443";
  test.each([
    ["Connection refused", "refused"],
    ["Network is unreachable", "unreachable"],
    ["No route to host", "unreachable"],
    ["Connection timed out", "timed_out"],
    ["Couldn't connect to server", "generic"],
    ["Could not connect to server", "generic"],
    ["private detail", "unclassified"],
  ])("reduces %s to closed evidence", (reason, hint) => {
    expect(
      desktopUploadConnectEvidence(
        signedUrl,
        `${line} after 2150 ms: ${reason}\r\n`,
      ),
    ).toStrictEqual({
      desktop_upload_connect_hint_v1: hint,
      desktop_upload_target_matches_v1: true,
    });
  });
  test.each([
    ["https://upload.example:8443", false],
    ["https://other.example", false],
    ["https://upload.example", true],
  ])("compares both host and port for %s", (url, matches) => {
    expect(
      desktopUploadConnectEvidence(url, `${line}: Connection refused`),
    ).toStrictEqual({
      desktop_upload_connect_hint_v1: "refused",
      desktop_upload_target_matches_v1: matches,
    });
  });
  test.each([
    "Connection refused",
    "private " + line + ": Connection refused",
    line.replace("(7)", "(6)") + ": Connection refused",
    line + ": Connection refused\n" + line + ": No route to host",
    line + ": " + "x".repeat(2048),
    line.replace("443", "99999") + ": Connection refused",
  ])("does not attribute ambiguous or malformed output %#", (stderr) => {
    expect(desktopUploadConnectEvidence(signedUrl, stderr)).toStrictEqual({
      desktop_upload_connect_hint_v1: "unclassified",
    });
  });
  test("does not let an invalid URL replace the transfer error", () => {
    expect(
      desktopUploadConnectEvidence("private", line + ": Connection refused"),
    ).toStrictEqual({ desktop_upload_connect_hint_v1: "unclassified" });
  });
});

describe("Windows curl resolve hints", () => {
  const line = "curl: (6) Could not resolve host: ";
  const label = "a".repeat(63);
  const longest = `${label}.${label}.${label}.${"a".repeat(61)}`;
  const hint = (value: string) => ({ desktop_upload_resolve_hint_v1: value });

  test.each([
    ["upload.example", "upload_host"],
    ["UPLOAD.example\n", "upload_host"],
    ["upload.example\r\n", "upload_host"],
    ["other.example\r\n", "other_host"],
    // Neither a parent, a child nor a lookalike is the exact upload host.
    ["example", "other_host"],
    ["cdn.upload.example", "other_host"],
    ["upload.example.attacker.test", "other_host"],
    [longest, "other_host"],
  ])("compares the exact reported host %#", (host, expected) => {
    expect(desktopUploadResolveEvidence(signedUrl, line + host)).toStrictEqual(
      hint(expected),
    );
  });

  test.each([
    ["no output", ""],
    ["no host", "curl: (6) Could not resolve host"],
    ["an empty host", line],
    ["another exit-6 reason", "curl: (6) getaddrinfo() thread failed to start"],
    ["another exit code", line.replace("(6)", "(7)") + "upload.example"],
    ["a proxy line", line.replace("host", "proxy") + "upload.example"],
    ["a prefix", `private ${line}upload.example`],
    ["a suffix", `${line}upload.example private`],
    ["a preceding line", `private\n${line}upload.example`],
    ["a following line", `${line}upload.example\nprivate`],
    ["a trailing blank line", `${line}upload.example\n\n`],
    ["repeated lines", `${line}upload.example\n${line}upload.example\n`],
    ["conflicting lines", `${line}upload.example\n${line}other.example\n`],
    ["a URL", `${line}https://upload.example/`],
    ["a port", `${line}upload.example:443`],
    ["userinfo", `${line}user@upload.example`],
    ["an IPv4 address", `${line}192.0.2.1`],
    ["an IPv6 address", `${line}[2001:db8::1]`],
    ["an empty label", `${line}upload..example`],
    ["a trailing dot", `${line}upload.example.`],
    ["a leading hyphen", `${line}-upload.example`],
    ["a trailing hyphen", `${line}upload-.example`],
    ["a non-ASCII host", `${line}uplo\u0430d.example`],
    ["a control character", `${line}upload.example\u0000`],
    ["a label over 63 characters", `${line}${label}a.example`],
    ["a host over 253 characters", `${line}${longest}a`],
    ["output over the limit", `${line}upload.example${"\n".repeat(2048)}`],
    ["non-string output", undefined as unknown as string],
  ])("leaves %s unclassified", (_, stderr) => {
    expect(desktopUploadResolveEvidence(signedUrl, stderr)).toStrictEqual(
      hint("unclassified"),
    );
  });

  test.each(["private", "file://upload.example/private"])(
    "does not compare against an unusable upload URL (%s)",
    (url) => {
      expect(
        desktopUploadResolveEvidence(url, `${line}upload.example`),
      ).toStrictEqual(hint("unclassified"));
    },
  );
});

import {
  desktopUploadConnectEvidence,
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

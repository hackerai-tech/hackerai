/** @jest-environment node */
import {
  collectCredentialValues,
  findSecrets,
  redactSecrets,
  type SecretKind,
} from "../secrets";

/**
 * Secret-shaped values are assembled at runtime from a seeded generator, so
 * the repository holds no literal that looks like a real credential to
 * scanners or push protection. None of them is valid.
 */
const random = (() => {
  let seed = 284;
  return () => {
    // mulberry32
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
})();
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const DIGITS = "0123456789";
const pick = (alphabet: string, length: number) =>
  Array.from(
    { length },
    () => alphabet[Math.floor(random() * alphabet.length)],
  ).join("");
const mixed = (length: number) =>
  `${pick(LOWER, 1)}${pick(UPPER, 1)}${pick(DIGITS, 1)}${pick(LOWER + UPPER + DIGITS, length - 3)}`;
const urlSafe = (length: number) => pick(LOWER + UPPER + DIGITS + "-_", length);

const fake = {
  jwt: ["ey", "J", urlSafe(20), ".ey", "J", urlSafe(40), ".", urlSafe(43)].join(
    "",
  ),
  githubToken: ["gh", "p_", mixed(36)].join(""),
  awsAccessKey: ["AK", "IA", pick(UPPER + DIGITS, 16)].join(""),
  stripeKey: ["sk", "_live_", mixed(24)].join(""),
  slackToken: ["xo", "xb-", pick(DIGITS, 12), "-", mixed(24)].join(""),
  googleApiKey: ["AI", "za", urlSafe(35)].join(""),
  skAntKey: ["sk-", "ant-", "api03-", urlSafe(40)].join(""),
  skProjKey: ["sk-", "proj-", mixed(40)].join(""),
  gitlabToken: ["gl", "pat-", mixed(20)].join(""),
  privateKey: [
    "-----BEGIN ",
    "PRIVATE KEY-----\n",
    mixed(64),
    "\n",
    mixed(64),
    "\n-----END ",
    "PRIVATE KEY-----",
  ].join(""),
  session: mixed(40),
  bearer: mixed(40),
  accessToken: mixed(40),
  apiKey: mixed(32),
  password: `${pick(UPPER, 1)}${pick(LOWER, 7)}${pick(DIGITS, 4)}!`,
  opaque: mixed(40),
};

const redact = (text: string, knownValues?: string[]) =>
  redactSecrets(
    text,
    findSecrets(text, knownValues),
    (match) => `<${match.kind.toUpperCase()}>`,
  );

describe("secret detection", () => {
  test.each<[SecretKind, string]>([
    ["jwt", fake.jwt],
    ["github_token", fake.githubToken],
    ["aws_access_key", fake.awsAccessKey],
    ["stripe_key", fake.stripeKey],
    ["slack_token", fake.slackToken],
    ["google_api_key", fake.googleApiKey],
    ["sk_api_key", fake.skAntKey],
    ["sk_api_key", fake.skProjKey],
    ["gitlab_token", fake.gitlabToken],
    ["private_key", fake.privateKey],
  ])("recognises a %s in running text", (kind, secret) => {
    const text = `Found in the bundle: ${secret} (line 12).`;
    expect(findSecrets(text)).toEqual([
      expect.objectContaining({ kind, confidence: "high", value: secret }),
    ]);
    expect(redact(text)).toBe(
      `Found in the bundle: <${kind.toUpperCase()}> (line 12).`,
    );
  });

  test.each([
    [
      "an Authorization header",
      `Authorization: Bearer ${fake.bearer}`,
      fake.bearer,
    ],
    ["a token header", `X-Api-Key: ${fake.apiKey}`, fake.apiKey],
    [
      "a curl header",
      `curl -H 'X-Auth-Token: ${fake.apiKey}' https://a.test`,
      fake.apiKey,
    ],
    ["a cookie", `Cookie: theme=dark; session=${fake.session}`, fake.session],
    [
      "a Set-Cookie header",
      `Set-Cookie: sid=${fake.session}; HttpOnly; Secure`,
      fake.session,
    ],
    [
      "a JSON field",
      `{"access_token":"${fake.accessToken}","token_type":"Bearer"}`,
      fake.accessToken,
    ],
    ["a form body", `username=alice&password=${fake.password}`, fake.password],
    [
      "a query string",
      `GET /v1/export?format=csv&api_key=${fake.apiKey} HTTP/1.1`,
      fake.apiKey,
    ],
  ])("takes the value from %s", (_name, text, secret) => {
    expect(collectCredentialValues(text)).toEqual([secret]);
    expect(redact(text)).not.toContain(secret);
  });

  it("redacts a session token echoed in a response body", () => {
    const request = [
      "GET /api/v2/me HTTP/1.1",
      "Host: app.example.test",
      `Cookie: session=${fake.session}`,
    ].join("\n");
    const response = [
      "HTTP/1.1 200 OK",
      "Content-Type: application/json",
      "",
      `{"user":"alice","debug":{"current":"${fake.session}"}}`,
    ].join("\n");

    const known = collectCredentialValues(request);
    expect(redact(response, known)).toBe(
      [
        "HTTP/1.1 200 OK",
        "Content-Type: application/json",
        "",
        `{"user":"alice","debug":{"current":"<CREDENTIAL>"}}`,
      ].join("\n"),
    );
  });

  it("redacts a token issued in a response body", () => {
    const response = `HTTP/1.1 200 OK\n\n{"id_token":"${fake.jwt}","refresh_token":"${fake.opaque}"}`;
    const redacted = redact(response);
    expect(redacted).not.toContain(fake.jwt);
    expect(redacted).not.toContain(fake.opaque);
  });

  it("marks an unlabelled high-entropy string as only a likely secret", () => {
    const value = mixed(48);
    expect(findSecrets(`config value ${value} found`)).toEqual([
      expect.objectContaining({
        kind: "high_entropy",
        confidence: "low",
        value,
      }),
    ]);
  });

  test.each([
    ["a placeholder session", "Cookie: session=<USER_A_SESSION>"],
    ["a placeholder bearer", "Authorization: Bearer <USER_B_TOKEN>"],
    ["a UUID", "GET /api/drafts/3f2b8c1e-9a4d-4f6b-8e2a-1c5d7e9f0a3b"],
    [
      "a SHA-256 digest",
      "sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    ],
    ["a commit hash", "fixed in 3fa52ca0b1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6"],
    [
      "descriptive fields",
      `{"token_type":"Bearer","auth_method":"password","author":"Alice Smith"}`,
    ],
    ["a plain word in a header-like line", "Session: expired"],
    [
      "a CVSS vector",
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:L/VI:L/VA:N/SC:N/SI:N/SA:N",
    ],
    [
      "prose",
      "User A could read and overwrite User B's draft by changing the ID.",
    ],
  ])("ignores %s", (_name, text) => {
    expect(findSecrets(text)).toEqual([]);
  });
});

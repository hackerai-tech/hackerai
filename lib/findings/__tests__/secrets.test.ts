/** @jest-environment node */
import {
  collectCredentialValues,
  findSecrets,
  MAX_KNOWN_VALUE_TOTAL_CHARS,
  redactSecrets,
  SecretScanLimitError,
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

  const alphaPassword = pick(LOWER, 10);
  test.each([
    [
      "URL userinfo",
      `https://alice:${fake.password}@app.example.test/`,
      fake.password,
    ],
    [
      "an OAuth fragment",
      `https://app.example.test/cb#access_token=${fake.accessToken}&token_type=bearer`,
      fake.accessToken,
    ],
    [
      "a bearer token with a quote",
      `Authorization: Bearer my'${fake.bearer}`,
      `my'${fake.bearer}`,
    ],
    [
      "an API key header with a quote",
      `X-Api-Key: abc'${fake.apiKey}`,
      `abc'${fake.apiKey}`,
    ],
    [
      "an alphabetic JSON password",
      `{"user":"alice","password":"${alphaPassword}"}`,
      alphaPassword,
    ],
    [
      "an alphabetic form password",
      `user=alice&password=${alphaPassword}`,
      alphaPassword,
    ],
    ["a pwd field", `{"pwd":"${fake.password}"}`, fake.password],
    ["a pass field", `pass=${fake.password}`, fake.password],
    ["a jwt field", `{"jwt":"${fake.opaque}"}`, fake.opaque],
    ["a bearer field", `{"bearer":"${fake.opaque}"}`, fake.opaque],
    ["a six-character cookie value", `Cookie: sid=${mixed(6)}`, undefined],
  ])("takes the value from %s", (_name, text, secret) => {
    const expected = secret ?? text.slice(text.indexOf("=") + 1);
    expect(collectCredentialValues(text)).toEqual([expected]);
    expect(redact(text)).not.toContain(expected);
  });

  it("takes the nonce and response from a Digest header", () => {
    const nonce = pick(DIGITS + "abcdef", 32);
    const response = pick(DIGITS + "abcdef", 32);
    const text = `Authorization: Digest username="alice", realm="api", nonce="${nonce}", uri="/v1", response="${response}"`;
    expect(collectCredentialValues(text).sort()).toEqual(
      [nonce, response].sort(),
    );
    const redacted = redact(text);
    expect(redacted).not.toContain(nonce);
    expect(redacted).not.toContain(response);
    expect(redacted).toContain('username="alice"');
  });

  test.each(["expired", "anonymous", "required", "redacted", "Bearer"])(
    "does not treat the word %s as a credential",
    (word) => {
      expect(collectCredentialValues(`{"password":"${word}"}`)).toEqual([]);
    },
  );

  it("redacts a PGP private key block", () => {
    const block = [
      "-----BEGIN PGP ",
      "PRIVATE KEY BLOCK-----\n\n",
      mixed(64),
      "\n=",
      mixed(4),
      "\n-----END PGP ",
      "PRIVATE KEY BLOCK-----",
    ].join("");
    expect(redact(`key:\n${block}\ndone`)).toBe("key:\n<PRIVATE_KEY>\ndone");
  });

  it("redacts a truncated private key without an END marker", () => {
    const text = `${"-----BEGIN PRIVATE"} KEY-----\n${mixed(64)}\n${mixed(30)}`;
    expect(redact(text)).toBe("<PRIVATE_KEY>");
  });

  it("finds a base64 secret that contains a slash", () => {
    const value = `${mixed(20)}/${mixed(20)}`;
    expect(findSecrets(`value ${value} end`)).toEqual([
      expect.objectContaining({ kind: "high_entropy", value }),
    ]);
  });

  it("ignores known values shorter than six characters", () => {
    expect(findSecrets("id 12345 and abcde", ["12345", "abcde"])).toEqual([]);
  });

  it("lets a known credential win over a likely secret that contains it", () => {
    const token = mixed(40);
    const text = `blob ${mixed(10)}${token} end`;
    expect(findSecrets(text, [token])).toEqual([
      expect.objectContaining({ kind: "credential", value: token }),
    ]);
  });
});

describe("credentials in quotes, encodings and other syntaxes", () => {
  test.each<[string, string, string]>([
    [
      "a quoted Set-Cookie value",
      'Set-Cookie: sid="MySecretCookie123"; HttpOnly; Secure',
      "MySecretCookie123",
    ],
    [
      "a Set-Cookie value with an apostrophe",
      "Set-Cookie: sid=my'secret123456; HttpOnly",
      "my'secret123456",
    ],
    [
      "an unquoted Set-Cookie value",
      "Set-Cookie: sid=MySecretCookie123; HttpOnly",
      "MySecretCookie123",
    ],
    [
      "a quoted Cookie pair",
      'Cookie: theme=dark; session="MySecretCookie123"',
      "MySecretCookie123",
    ],
    [
      "a quoted Cookie pair in curl",
      `curl -H 'Cookie: session="MySecretCookie123"' https://example.test/`,
      "MySecretCookie123",
    ],
    [
      "a double-quoted form value",
      'api_key="MySecretKey12345"',
      "MySecretKey12345",
    ],
    [
      "a single-quoted form value",
      "password='MySecretPass123'",
      "MySecretPass123",
    ],
    [
      "a form value ended by a semicolon",
      "user=alice;password=MySecretPass123;role=admin",
      "MySecretPass123",
    ],
    [
      "a token-like URL username",
      "https://my_secret_token_123@api.example.test/v1",
      "my_secret_token_123",
    ],
    [
      "a GraphQL inline argument",
      'mutation { login(user: "alice", password: "MyGqlPass12345") { ok } }',
      "MyGqlPass12345",
    ],
    [
      "a multipart form field",
      'Content-Disposition: form-data; name="password"\r\n\r\nMyFormPass12345\r\n',
      "MyFormPass12345",
    ],
  ])("takes the value from %s", (_name, text, value) => {
    expect(collectCredentialValues(text)).toEqual([value]);
  });

  it("ignores a plain URL username", () => {
    expect(
      collectCredentialValues("https://alice@api.example.test/v1"),
    ).toEqual([]);
  });

  it("ignores a multipart-like name outside a Content-Disposition line", () => {
    expect(
      collectCredentialValues(
        '<input name="password" type="password">\n\n<p>Welcome back</p>',
      ),
    ).toEqual([]);
  });

  it("adds the password decoded from Basic authorization", () => {
    const password = `${mixed(12)}!`;
    const encoded = Buffer.from(`alice:${password}`).toString("base64");
    expect(collectCredentialValues(`Authorization: Basic ${encoded}`)).toEqual([
      encoded,
      password,
    ]);
  });

  it("adds the percent-decoded form of a value", () => {
    expect(
      collectCredentialValues("GET /cb?token=abc%2Fdef%2B123 HTTP/1.1"),
    ).toEqual(["abc%2Fdef%2B123", "abc/def+123"]);
  });
});

describe("secret detection bounds", () => {
  // CPU time, because other Jest workers can stall the wall clock past a budget.
  // It includes garbage collection, which can add hundreds of milliseconds when
  // earlier test files have filled the worker's heap, so the budgets need room.
  // The slow matcher takes about 2 seconds or more on the shared-prefix inputs,
  // so 1,000 ms still catches it.
  const within = (budgetMs: number, run: () => void) => {
    const started = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(started);
    expect((user + system) / 1000).toBeLessThan(budgetMs);
  };

  it("scans 20k unterminated private key markers in linear time", () => {
    const text = `${"-----BEGIN PRIVATE"} KEY-----\n`.repeat(20_000);
    within(2_000, () => {
      const matches = findSecrets(text);
      expect(matches.length).toBeGreaterThan(0);
      expect(matches.every((match) => match.kind === "private_key")).toBe(true);
    });
  });

  it("scans 20k undelimited 'token' runs in linear time", () => {
    within(2_000, () => {
      expect(findSecrets("token".repeat(20_000))).toEqual([]);
      expect(collectCredentialValues(`?${"token".repeat(20_000)}`)).toEqual([]);
    });
  });

  it("matches thousands of known values over a large text in linear time", () => {
    const values = Array.from({ length: 2_000 }, () => mixed(24));
    // About 2.5 MB with 80,000 hits.
    const text = `${values.join(" filler ")} `.repeat(40);
    within(5_000, () => {
      expect(findSecrets(text, values)).toHaveLength(80_000);
    });
  });

  it("matches 100 long values sharing a prefix without rescanning it", () => {
    const values = Array.from(
      { length: 100 },
      (_, index) => `${"a".repeat(1_000)}${index}`,
    );
    within(1_000, () => {
      expect(findSecrets("a".repeat(20_000), values)).toEqual([]);
    });
  });

  it("matches 2,000 values with one JWT prefix over a 512 KiB text", () => {
    const values = Array.from({ length: 2_000 }, () => `eyJhbG${mixed(24)}`);
    const text = "eyJhbG!".repeat(Math.ceil((512 * 1024) / 7));
    within(1_000, () => {
      expect(findSecrets(text, values)).toEqual([]);
    });
  });

  it("still finds every occurrence of values that share a prefix", () => {
    const values = ["abcdefgh1", "abcdefgh12", "bcdefgh123"];
    const matches = findSecrets("x abcdefgh123 abcdefgh1 y", values);
    // "bcdefgh123" sticks out of "abcdefgh12" by one character, which gets a
    // match of its own.
    expect(matches.map(({ start, value }) => [start, value])).toEqual([
      [2, "abcdefgh12"],
      [12, "bcdefgh123"],
      [14, "abcdefgh1"],
    ]);
  });

  const redacted = (text: string, values: string[]) =>
    redactSecrets(text, findSecrets(text, values), () => "#");

  it("covers overlapping occurrences of one value", () => {
    expect(redacted("x abcabcabc y", ["abcabc"])).toBe("x # y");
  });

  it("covers the union of overlapping values", () => {
    const text = "x abcdef12 y";
    const matches = findSecrets(text, ["abcdef", "cdef12"]);
    expect(matches.map(({ start, end, value }) => [start, end, value])).toEqual(
      [
        [2, 8, "abcdef"],
        [8, 10, "cdef12"],
      ],
    );
    expect(redacted(text, ["abcdef", "cdef12"])).toBe("x ## y");
  });

  it("drops a value found inside another, and a value given twice", () => {
    const matches = findSecrets("x abcdefgh y", [
      "abcdefgh",
      "cdefgh",
      "abcdefgh",
    ]);
    expect(matches.map(({ start, value }) => [start, value])).toEqual([
      [2, "abcdefgh"],
    ]);
  });

  it("covers a credential that runs past a token format", () => {
    const jwt = `eyJ${"a".repeat(10)}.eyJ${"b".repeat(10)}.${"c".repeat(10)}`;
    const value = `${jwt}.tail99secret`;
    expect(redacted(`x ${value} y`, [value])).toBe("x ## y");
  });

  it("fails closed, fast, when values repeat throughout the text", () => {
    // Each position ends an occurrence of all 100 values: about 1.9 million
    // overlapping occurrences, of which only about 1,900 could be reported.
    const values = Array.from({ length: 100 }, (_, index) =>
      "a".repeat(1_000 + index),
    );
    within(1_000, () => {
      expect(() => findSecrets("a".repeat(20_000), values)).toThrow(
        SecretScanLimitError,
      );
    });
  });

  it("fails closed when the known values are too long in total", () => {
    const values = Array.from(
      { length: 3 },
      (_, index) => `${"k".repeat(MAX_KNOWN_VALUE_TOTAL_CHARS / 2)}${index}`,
    );
    expect(() => findSecrets("text", values)).toThrow(SecretScanLimitError);
  });

  it("preserves JWT word boundaries, part length limits, and linear '.eyJ' scanning", () => {
    const valid = "eyJ12345678.eyJ12345678.sig";
    expect(findSecrets(`-${valid}`).map((m) => [m.start, m.value])).toEqual([
      [1, valid],
    ]);
    expect(findSecrets(`_${valid}`)).toEqual([]);
    expect(findSecrets(`x${valid}`)).toEqual([]);

    const maxHeader = `eyJ${"a".repeat(4096)}.eyJ${"b".repeat(8)}.s`;
    expect(findSecrets(maxHeader).map((m) => m.kind)).toEqual(["jwt"]);
    expect(
      findSecrets(`eyJ${"a".repeat(4097)}.eyJ${"b".repeat(8)}.s`).filter(
        (m) => m.kind === "jwt",
      ),
    ).toEqual([]);
    // Signature truncates at 4096 base64url chars rather than rejecting.
    const longSig = `eyJ${"a".repeat(8)}.eyJ${"b".repeat(8)}.${"c".repeat(4100)}`;
    const sigMatch = findSecrets(longSig).find((m) => m.kind === "jwt");
    expect(sigMatch?.end).toBe(3 + 8 + 1 + 3 + 8 + 1 + 4096);

    // Leftmost valid boundary wins when multiple "eyJ" prefixes precede ".eyJ".
    const multiPrefix = "a-eyJ12345678-eyJ87654321.eyJ12345678.sig";
    expect(findSecrets(multiPrefix).map((m) => [m.start, m.value])).toEqual([
      [2, "eyJ12345678-eyJ87654321.eyJ12345678.sig"],
    ]);

    within(1_000, () => {
      expect(findSecrets(".eyJ".repeat(130_000))).toEqual([]);
    });
  });

  it("handles common-prefix self-overlaps, non-ASCII, and dense-table overflow in ValueMatcher", () => {
    // Common prefix itself is a value AND prefixes longer values.
    expect(
      findSecrets("x abcdef abcdef1 y", ["abcdef", "abcdef1"]).map((m) => [
        m.start,
        m.value,
      ]),
    ).toEqual([
      [2, "abcdef"],
      [9, "abcdef1"],
    ]);

    // Self-overlapping common prefix ("abab") and consecutive touch ("eyJhbGeyJhbG2").
    expect(
      findSecrets("ababab12 eyJhbG!eyJhbGeyJhbG2", ["abab12", "abab34"]).map(
        (m) => [m.start, m.value],
      ),
    ).toEqual([[2, "abab12"]]);
    expect(
      findSecrets("eyJhbG!eyJhbGeyJhbG2 eyJhbG😀", [
        "eyJhbG1",
        "eyJhbG2",
        "eyJhbG😀",
      ]).map((m) => [m.start, m.value]),
    ).toEqual([
      [13, "eyJhbG2"],
      [21, "eyJhbG😀"],
    ]);

    // Exceed MAX_DENSE_TABLES (1024) branching nodes to exercise overflowMaps.
    const overflowValues = Array.from({ length: 1_100 }, (_, i) => {
      const p = `k${i.toString(36).padStart(3, "0")}__`;
      return [`${p}a`, `${p}b`, `${p}c`, `${p}d`];
    }).flat();
    const hits = findSecrets("k000__a k00z__d k0uj__c", overflowValues);
    expect(hits.map((m) => [m.start, m.value])).toEqual([
      [0, "k000__a"],
      [8, "k00z__d"],
      [16, "k0uj__c"],
    ]);
  });

  it("keeps credential pre-guards exact for nested quotes and max-length header names", () => {
    expect(
      collectCredentialValues('foo="a&password=nested_secret_99"'),
    ).toEqual(["nested_secret_99"]);
    const maxName = `${"a".repeat(64)}authorization${"b".repeat(64)}`;
    const tooLongName = `${"a".repeat(65)}token`;
    expect(
      collectCredentialValues(
        `${maxName}: max_hdr_val_123\n${tooLongName}: skipped_hdr_val`,
      ),
    ).toEqual(["max_hdr_val_123"]);
    expect(
      collectCredentialValues(
        "Host: example.test\u2028X-Api-Key: u2028_secret_val\u2029X-Auth-Token: u2029_secret_val",
      ),
    ).toEqual(["u2028_secret_val\u2029X-Auth-Token: u2029_secret_val"]);
    expect(
      findSecrets(
        "Host: example.test\u2028X-Api-Key: headk3y99\u2028tailsecret77\nX-Api-Key: k3y\u2028tailsecret77",
      ).map((m) => m.value),
    ).toEqual(["headk3y99\u2028tailsecret77", "k3y\u2028tailsecret77"]);
  });
});

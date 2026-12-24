import { describe, expect, it } from "@jest/globals";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import {
  SavedLoginStateError,
  filterBrowserState,
  openAgentBrowserState,
  savedLoginValues,
  sealAgentBrowserState,
} from "../browser-state";
import { SAVED_LOGIN_MAX_PLAINTEXT_BYTES } from "../../../convex/lib/savedLoginEnvelope";
import { SAVED_LOGIN_REDACTION, SavedLoginRedactor } from "../shared/redactor";

const RUN_KEY = "ab".repeat(32);
const NOW = Date.UTC(2026, 11, 8);
const FUTURE = NOW / 1000 + 3600;
const PAST = NOW / 1000 - 1;

const cookie = (overrides: Record<string, unknown>) => ({
  name: "sid",
  value: "synthetic-value-1",
  domain: "app.example.test",
  path: "/",
  expires: FUTURE,
  size: 20,
  httpOnly: true,
  secure: true,
  session: false,
  sameSite: "Lax",
  ...overrides,
});

// The 0.39.3 daemon layout from the spike: nonce | ciphertext | tag, with
// the key derived as sha256 of the key string itself (not hex-decoded).
function daemonSeal(json: string, key: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    createHash("sha256").update(key, "utf8").digest(),
    nonce,
  );
  const body = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

const errorCode = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof SavedLoginStateError ? error.code : "other";
  }
  return "none";
};

describe("agent-browser state files", () => {
  it("opens a file the daemon sealed with the run key", () => {
    const state = { cookies: [cookie({})], origins: [] };
    expect(
      openAgentBrowserState(
        daemonSeal(JSON.stringify(state), RUN_KEY),
        RUN_KEY,
      ),
    ).toEqual(state);
  });

  it("seals in the layout the daemon opens", () => {
    const state = { cookies: [cookie({})], origins: [] };
    const sealed = sealAgentBrowserState(state, RUN_KEY);
    expect(openAgentBrowserState(sealed, RUN_KEY)).toEqual(state);
    expect(sealed.includes(Buffer.from("synthetic-value-1"))).toBe(false);
  });

  it("refuses another key, a tampered file and a truncated file", () => {
    const sealed = daemonSeal('{"cookies":[],"origins":[]}', RUN_KEY);
    const tampered = Buffer.from(sealed);
    tampered[14] ^= 1;
    for (const [bytes, key] of [
      [sealed, "cd".repeat(32)],
      [tampered, RUN_KEY],
      [sealed.subarray(0, 27), RUN_KEY],
    ] as const) {
      expect(errorCode(() => openAgentBrowserState(bytes, key))).toBe("failed");
    }
  });
});

describe("filtering a saved browser state", () => {
  const ORIGINS = ["https://app.example.test", "http://localhost:3000"];

  it("keeps cookies that reach a listed host and drops the rest", () => {
    const result = filterBrowserState(
      {
        cookies: [
          cookie({ name: "host", domain: "app.example.test" }),
          cookie({ name: "parent", domain: ".example.test" }),
          cookie({ name: "local", domain: "localhost" }),
          cookie({ name: "sibling", domain: "api.example.test" }),
          cookie({ name: "lookalike", domain: ".badexample.test" }),
          cookie({ name: "child", domain: ".app.example.test.evil" }),
          cookie({ name: "tracker", domain: ".tracker.test" }),
        ],
        origins: [],
      },
      ORIGINS,
      NOW,
    );
    expect(result.state.cookies.map((c) => c.name)).toEqual([
      "host",
      "parent",
      "local",
    ]);
    expect(result.cookieCount).toBe(3);
    expect(result.droppedCookieDomains).toEqual([
      "api.example.test",
      ".badexample.test",
      ".app.example.test.evil",
      ".tracker.test",
    ]);
  });

  it("drops expired cookies and keeps session cookies", () => {
    const result = filterBrowserState(
      {
        cookies: [
          cookie({ name: "old", expires: PAST }),
          cookie({ name: "session", expires: -1, session: true }),
          cookie({ name: "fresh" }),
        ],
        origins: [],
      },
      ORIGINS,
      NOW,
    );
    expect(result.state.cookies.map((c) => c.name)).toEqual([
      "session",
      "fresh",
    ]);
    expect(result.droppedCookieDomains).toEqual([]);
  });

  it("keeps localStorage of listed origins only and never sessionStorage", () => {
    const result = filterBrowserState(
      {
        cookies: [],
        origins: [
          {
            origin: "https://app.example.test",
            localStorage: [{ name: "token", value: "synthetic-token-2" }],
            sessionStorage: [{ name: "tab", value: "synthetic-tab-3" }],
          },
          {
            origin: "https://other.example.test",
            localStorage: [{ name: "token", value: "synthetic-other-4" }],
            sessionStorage: [],
          },
          {
            origin: "http://localhost:3000",
            localStorage: [],
            sessionStorage: [{ name: "only", value: "synthetic-only-5" }],
          },
        ],
      },
      ORIGINS,
      NOW,
    );
    expect(result.state.origins).toEqual([
      {
        origin: "https://app.example.test",
        localStorage: [{ name: "token", value: "synthetic-token-2" }],
        sessionStorage: [],
      },
    ]);
    expect(result.storageOriginCount).toBe(1);
    expect(result.plaintext).not.toContain("synthetic-tab-3");
    expect(result.plaintext).not.toContain("synthetic-other-4");
    expect(result.stateBytes).toBe(Buffer.byteLength(result.plaintext));
  });

  it("copies only the known cookie fields", () => {
    const result = filterBrowserState(
      {
        cookies: [cookie({ partitionKey: "x", sourcePort: 443 })],
        origins: [],
      },
      ORIGINS,
      NOW,
    );
    expect(Object.keys(result.state.cookies[0]).sort()).toEqual(
      [
        "domain",
        "expires",
        "httpOnly",
        "name",
        "path",
        "sameSite",
        "secure",
        "session",
        "size",
        "value",
      ].sort(),
    );
  });

  it("refuses an empty result, an oversized result and a malformed file", () => {
    expect(
      errorCode(() =>
        filterBrowserState(
          { cookies: [cookie({ domain: ".tracker.test" })], origins: [] },
          ORIGINS,
          NOW,
        ),
      ),
    ).toBe("nothing_to_save");
    expect(
      errorCode(() =>
        filterBrowserState(
          {
            cookies: [
              cookie({ value: "x".repeat(SAVED_LOGIN_MAX_PLAINTEXT_BYTES) }),
            ],
            origins: [],
          },
          ORIGINS,
          NOW,
        ),
      ),
    ).toBe("too_large");
    expect(
      errorCode(() =>
        filterBrowserState(
          {
            cookies: Array.from({ length: 501 }, (_, i) =>
              cookie({ name: `c${i}`, value: "v" }),
            ),
            origins: [],
          },
          ORIGINS,
          NOW,
        ),
      ),
    ).toBe("too_large");
    for (const raw of [
      null,
      "text",
      { cookies: "x", origins: [] },
      { cookies: [cookie({ value: 5 })], origins: [] },
      { cookies: [], origins: [{ origin: 5, localStorage: [] }] },
    ]) {
      expect(errorCode(() => filterBrowserState(raw, ORIGINS, NOW))).toBe(
        "failed",
      );
    }
  });

  it("error messages never contain a value", () => {
    expect.assertions(1);
    try {
      filterBrowserState(
        { cookies: [cookie({ value: 5, name: "synthetic-name-6" })] },
        ORIGINS,
        NOW,
      );
    } catch (error) {
      expect(String(error)).not.toContain("synthetic-name-6");
    }
  });
});

describe("values a saved login puts in the redactor", () => {
  it("masks a standalone secret leaf from deeply nested storage after filtering", () => {
    const origin = "https://app.example.test";
    const leaf = "Zt4Kq9Lm2Np7Rs1Vx8Wb3Yc6Hd0Jf5Gk2Mn9Pq4";
    const value =
      '{"child":'.repeat(1000) + JSON.stringify(leaf) + "}".repeat(1000);
    const { state } = filterBrowserState(
      {
        cookies: [],
        origins: [{ origin, localStorage: [{ name: "data", value }] }],
      },
      [origin],
    );
    const redactor = new SavedLoginRedactor();
    redactor.add(savedLoginValues(state));
    expect(redactor.redact(leaf)).toBe(SAVED_LOGIN_REDACTION);
  });

  it("includes cookie secrets, secret-named storage fields and unlabelled random tokens", () => {
    const unlabelledRandom = "k9M4xQ7pL2nR8vW5zB3cF6hJ9tQ2";
    const values = savedLoginValues({
      cookies: [cookie({ value: "synthetic-cookie-7" })],
      origins: [
        {
          origin: "https://app.example.test",
          localStorage: [
            { name: "plain", value: unlabelledRandom },
            {
              name: "json",
              value: JSON.stringify({
                accessToken: "synthetic-access-9",
                nested: [{ refresh: "synthetic-refresh-10" }],
                count: 3,
              }),
            },
          ],
          sessionStorage: [],
        },
      ],
    });
    expect(values).toEqual(
      expect.arrayContaining([
        "synthetic-cookie-7",
        unlabelledRandom,
        "synthetic-access-9",
        "synthetic-refresh-10",
      ]),
    );
  });

  it("recursively extracts secret leaves from double-encoded and nested JSON storage values under a depth bound", () => {
    const doubleEncoded = JSON.stringify({
      auth: JSON.stringify({
        token: "synthetic-nested-jwt-11",
        nested: JSON.stringify({
          refresh: 'synthetic-quote-"12"\\end',
        }),
      }),
    });
    const quotedLeaf = JSON.stringify("synthetic-quoted-token-13");
    const jsonCookie = JSON.stringify({
      session: JSON.stringify({ id: "synthetic-cookie-nested-14" }),
    });
    let deep = JSON.stringify({ secret: "synthetic-too-deep-15" });
    for (let i = 0; i < 8; i++) {
      deep = JSON.stringify({ layer: deep });
    }

    const values = savedLoginValues({
      cookies: [cookie({ value: jsonCookie })],
      origins: [
        {
          origin: "https://app.example.test",
          localStorage: [
            { name: "persist:root", value: doubleEncoded },
            { name: "api_token", value: quotedLeaf },
            { name: "deep", value: deep },
          ],
          sessionStorage: [],
        },
      ],
    });

    expect(values).toEqual(
      expect.arrayContaining([
        "synthetic-nested-jwt-11",
        'synthetic-quote-"12"\\end',
        "synthetic-quoted-token-13",
        "synthetic-cookie-nested-14",
      ]),
    );
    expect(values).not.toContain("synthetic-too-deep-15");
  });

  it("leaves normal app data unmasked while masking secrets in the same browser state", () => {
    const sessionCookie = "sess_k9M4xQ7pL2nR8vW5zB3cF6hJ";
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const refreshToken = "rt_9f8a7b6c5d4e3f2a1b0c";
    const passwordValue = "S3cur3-P@ss-99";
    const unlabelledRandom = "Zt4Kq9Lm2Np7Rs1Vx8Wb3Yc6Hd0Jf5Gk2Mn9Pq4";
    const unlabelledHex = "a9f4c2e8b1d7063f9e2a5c8d1b4f70a3";

    const values = savedLoginValues({
      cookies: [
        cookie({ name: "sid", value: sessionCookie, httpOnly: true }),
        cookie({ name: "theme", value: "dark", httpOnly: false }),
        cookie({ name: "invoice_filter", value: "paid", httpOnly: false }),
      ],
      origins: [
        {
          origin: "https://app.example.test",
          localStorage: [
            {
              name: "user_profile",
              value: JSON.stringify({
                id: "550e8400-e29b-41d4-a716-446655440000",
                name: "Alice Smith",
                email: "alice@example.com",
                role: "admin",
                status: "success",
              }),
            },
            {
              name: "invoices",
              value: JSON.stringify([
                {
                  invoiceId: "INV-2026-0042",
                  customer: "Acme Corp",
                  status: "paid",
                  updatedAt: "2026-12-24T06:00:00.000Z",
                },
              ]),
            },
            {
              name: "auth",
              value: JSON.stringify({
                accessToken: jwt,
                refresh_token: refreshToken,
                token_type: "Bearer",
                expires_at: "2026-12-31T23:59:59Z",
                status: "success",
                user: { id: "USR-42", name: "Alice Smith", plan: "paid" },
              }),
            },
            { name: "saved_password", value: passwordValue },
            { name: "opaque_cache", value: unlabelledRandom },
            { name: "digest_blob", value: unlabelledHex },
          ],
          sessionStorage: [],
        },
      ],
    });

    const redactor = new SavedLoginRedactor();
    redactor.add(values);

    // Secrets are masked.
    for (const secret of [
      sessionCookie,
      jwt,
      refreshToken,
      passwordValue,
      unlabelledRandom,
      unlabelledHex,
    ]) {
      expect(redactor.redact(`seen=${secret}`)).toBe(
        `seen=${SAVED_LOGIN_REDACTION}`,
      );
    }

    // Normal app words, names, invoice IDs, UUIDs, dates and metadata stay intact.
    const normalOutput =
      "User Alice Smith (USR-42, alice@example.com, 550e8400-e29b-41d4-a716-446655440000) viewed INV-2026-0042 for Acme Corp: status paid, result success, theme dark, Bearer.";
    expect(redactor.redact(normalOutput)).toBe(normalOutput);
  });

  it("masks dictionary words in explicit credential fields and non-string JSON HttpOnly cookies while skipping sentinels and metadata keys", () => {
    const values = savedLoginValues({
      cookies: [
        cookie({ name: "role_cookie", value: "admin", httpOnly: true }),
        cookie({
          name: "numeric_json",
          value: "[123456789]",
          httpOnly: true,
        }),
        cookie({
          name: "cookie_consent",
          value: "accepted",
          httpOnly: false,
        }),
      ],
      origins: [
        {
          origin: "https://app.example.test",
          localStorage: [
            { name: "saved_password", value: "password" },
            { name: "access_token", value: "null" },
            { name: "session_flag", value: "enabled" },
          ],
          sessionStorage: [],
        },
      ],
    });

    expect(values).toEqual(
      expect.arrayContaining(["admin", "[123456789]", "password"]),
    );
    expect(values).not.toContain("null");
    expect(values).not.toContain("accepted");
    expect(values).not.toContain("enabled");
  });
});

/** @jest-environment node */
import { describe, expect, it } from "@jest/globals";
import {
  captureContainsStepExchange,
  compileCaptureStep,
  createCaptureVerificationBudget,
  matchCaptureStep,
  MAX_CAPTURE_EXCHANGES,
  MAX_CAPTURE_HEADERS_PER_MESSAGE,
  parseCapture,
  resolveAllowedCapturePath,
  resolveAllowedCapturePaths,
} from "../bounty-capture-verification";
import type { BountyRequest, BountyResponse } from "../bounty-report";

const request: BountyRequest = {
  method: "GET",
  url: "https://app.example.test/api/v2/drafts/10482",
  headers: [["Cookie", "session=<USER_A_SESSION>"]],
};

const response: BountyResponse = {
  status: 200,
  reason: "OK",
  headers: [["Content-Type", "application/json"]],
  body: '{"id":10482,"debug":{"owner_session":"<USER_B_SESSION>"}}',
};

const rawCapture = [
  "GET /api/v2/drafts/10482 HTTP/1.1",
  "Host: app.example.test",
  "Cookie: session=real_attacker_cookie_value",
  "",
  "HTTP/1.1 200 OK",
  "Content-Type: application/json; charset=utf-8",
  "",
  '{"id":10482,"debug":{"owner_session":"real_victim_cookie_value"}}',
].join("\r\n");

describe("resolveAllowedCapturePath", () => {
  it("resolves exact and normalized file refs present in finding evidence_refs", () => {
    expect(
      resolveAllowedCapturePath("/workspace/evidence/idor.http", [
        "/workspace/evidence/idor.http",
      ]),
    ).toBe("/workspace/evidence/idor.http");
    expect(
      resolveAllowedCapturePath("/workspace/evidence/idor.http", [
        "file:/workspace/evidence/idor.http#L1-L40",
      ]),
    ).toBe("/workspace/evidence/idor.http");
    expect(
      resolveAllowedCapturePath("file:/workspace/evidence/idor.http", [
        "/workspace/evidence/idor.http",
      ]),
    ).toBe("/workspace/evidence/idor.http");
  });

  it("rejects refs missing from evidence_refs, traversal paths, URLs and control bytes", () => {
    const refs = [
      "/workspace/evidence/idor.http",
      "/workspace/evidence/../etc/passwd",
      "https://app.example.test/api/v2/drafts/10482",
    ];
    expect(
      resolveAllowedCapturePath("/workspace/evidence/other.http", refs),
    ).toBeNull();
    expect(resolveAllowedCapturePath("/etc/passwd", refs)).toBeNull();
    expect(
      resolveAllowedCapturePath("/workspace/evidence/../etc/passwd", refs),
    ).toBeNull();
    expect(resolveAllowedCapturePath("../evidence/idor.http", refs)).toBeNull();
    expect(
      resolveAllowedCapturePath(
        "https://app.example.test/api/v2/drafts/10482",
        refs,
      ),
    ).toBeNull();
    expect(
      resolveAllowedCapturePath("/workspace/evidence/idor.http\0.txt", refs),
    ).toBeNull();
    expect(resolveAllowedCapturePath("/workspace/evidence/idor.http", [])).toBe(
      null,
    );
  });

  it("collects unique safe capture paths from finding evidence_refs in order", () => {
    expect(
      resolveAllowedCapturePaths([
        "https://app.example.test/api/v2/drafts/10482",
        "/workspace/evidence/../etc/passwd",
        "/workspace/evidence/idor.http\0.txt",
        "file:/workspace/evidence/setup.http#L1-L20",
        "/workspace/evidence/./setup.http",
        "/workspace/evidence//setup.http",
        "/workspace/evidence/setup.http",
        "/workspace/evidence/exploit.http",
      ]),
    ).toEqual([
      "/workspace/evidence/setup.http",
      "/workspace/evidence/exploit.http",
    ]);
    expect(resolveAllowedCapturePaths(undefined)).toEqual([]);
  });
});

describe("captureContainsStepExchange", () => {
  it("verifies raw HTTP/1.1 exchanges including placeholder credential substitution", () => {
    expect(captureContainsStepExchange(rawCapture, { request, response })).toBe(
      true,
    );
    expect(captureContainsStepExchange(rawCapture, { request })).toBe(true);
  });

  it("verifies curl -v captures, absolute-URI requests, default ports, 100 Continue, and HAR/JSON", () => {
    const curlVerbose = [
      "* Connected to app.example.test (127.0.0.1) port 443",
      "> GET /api/v2/drafts/10482 HTTP/1.1",
      "> Host: app.example.test:443",
      "> Cookie: session=real_token",
      ">",
      "< HTTP/1.1 100 Continue",
      "<",
      "< HTTP/1.1 200 OK",
      "< Content-Type: application/json",
      "<",
      '{"id":10482,"debug":{"owner_session":"real_victim_secret"}}',
      "* Connection #0 to host app.example.test left intact",
    ].join("\n");
    expect(
      captureContainsStepExchange(curlVerbose, { request, response }),
    ).toBe(true);

    const absoluteUri = [
      "GET https://app.example.test/api/v2/drafts/10482 HTTP/1.1",
      "Cookie: session=real_attacker_cookie_value",
      "",
      "HTTP/1.1 200 OK",
      "Content-Type: application/json",
      "",
      '{"id":10482,"debug":{"owner_session":"real_victim_secret"}}',
    ].join("\n");
    expect(
      captureContainsStepExchange(absoluteUri, { request, response }),
    ).toBe(true);

    const har = JSON.stringify({
      log: {
        entries: [
          {
            request: {
              method: "GET",
              url: "https://app.example.test/api/v2/drafts/10482",
              headers: [{ name: "Cookie", value: "session=real" }],
            },
            response: {
              httpVersion: "HTTP/1.1",
              status: 200,
              statusText: "OK",
              headers: [{ name: "Content-Type", value: "application/json" }],
              content: {
                text: '{"id":10482,"debug":{"owner_session":"real_victim_secret"}}',
              },
            },
          },
        ],
      },
    });
    expect(captureContainsStepExchange(har, { request, response })).toBe(true);
  });

  it("fails closed on method, URL, host, body, header, status, version, or cross-exchange mismatches", () => {
    expect(
      captureContainsStepExchange(rawCapture, {
        request: { ...request, method: "POST" },
        response,
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(rawCapture, {
        request: {
          ...request,
          url: "https://app.example.test/api/v2/drafts/99999",
        },
        response,
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(rawCapture, {
        request: { ...request, url: "https://app.example.test/api/v2/drafts" },
        response,
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(rawCapture, {
        request: {
          ...request,
          url: "https://other.example.test/api/v2/drafts/10482",
        },
        response,
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(rawCapture, {
        request,
        response: { ...response, status: 403 },
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(rawCapture, {
        request,
        response: { ...response, http_version: "HTTP/1.0" },
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(rawCapture, {
        request,
        response: {
          ...response,
          headers: [["Content-Type", "text/plain"]],
        },
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(rawCapture, {
        request,
        response: {
          ...response,
          body: '{"id":99999,"admin":true}',
        },
      }),
    ).toBe(false);

    // Response-only capture must never pass as a captured request exchange.
    const responseOnly = [
      "HTTP/1.1 200 OK",
      "Content-Type: application/json",
      "",
      '{"id":10482,"debug":{"owner_session":"real_victim_secret"}}',
    ].join("\n");
    expect(
      captureContainsStepExchange(responseOnly, { request, response }),
    ).toBe(false);

    // Request-only capture fails when the step includes a response.
    const requestOnly = [
      "GET /api/v2/drafts/10482 HTTP/1.1",
      "Host: app.example.test",
      "Cookie: session=real_attacker_cookie_value",
      "",
    ].join("\n");
    expect(captureContainsStepExchange(requestOnly, { request })).toBe(true);
    expect(
      captureContainsStepExchange(requestOnly, { request, response }),
    ).toBe(false);

    // Cross-exchange mismatch: path in exchange 1 (other host) + host in exchange 2 (other path).
    const crossExchange = [
      "GET /api/v2/drafts/10482 HTTP/1.1",
      "Host: other.example.test",
      "",
      "HTTP/1.1 200 OK",
      "Content-Type: application/json",
      "",
      '{"id":10482,"debug":{"owner_session":"real"}}',
      "",
      "GET /health HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 404 Not Found",
      "",
    ].join("\n");
    expect(
      captureContainsStepExchange(crossExchange, { request, response }),
    ).toBe(false);

    // Step without request or binary capture fails closed.
    expect(captureContainsStepExchange(rawCapture, {})).toBe(false);
    expect(
      captureContainsStepExchange(`${rawCapture}\0`, { request, response }),
    ).toBe(false);
  });

  it("verifies provided request headers with placeholder support, Content-Length tolerance, and empty-header passthrough", () => {
    const authCapture = [
      "POST /api/v2/drafts HTTP/1.1",
      "Host: app.example.test",
      "Authorization: Bearer real_bearer_token_value",
      "Cookie: session=real_attacker_cookie_value",
      "Content-Type: application/json; charset=utf-8",
      "Content-Length: 56",
      "",
      '{"title":"Q3 plan","token":"real_body_secret_value_123"}',
      "",
      "HTTP/1.1 201 Created",
      "Content-Type: application/json",
      "",
      '{"id":10482}',
    ].join("\n");

    const basePost: BountyRequest = {
      method: "POST",
      url: "https://app.example.test/api/v2/drafts",
      headers: [
        ["Authorization", "Bearer <USER_A_TOKEN>"],
        ["Cookie", "session=<USER_A_SESSION>"],
        ["Content-Type", "application/json"],
        ["Content-Length", "36"],
      ],
      body: '{"title":"Q3 plan","token":"<BODY_TOKEN>"}',
    };

    // Placeholder request headers match real captured values, and Content-Length
    // differing due to a body placeholder does not block verification.
    expect(
      captureContainsStepExchange(authCapture, { request: basePost }),
    ).toBe(true);

    // Step with no request headers still matches the exchange.
    expect(
      captureContainsStepExchange(authCapture, {
        request: { ...basePost, headers: [] },
      }),
    ).toBe(true);

    // Mismatched literal Cookie or Authorization header yields false.
    expect(
      captureContainsStepExchange(authCapture, {
        request: {
          ...basePost,
          headers: [["Cookie", "session=wrong_literal_cookie"]],
        },
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(authCapture, {
        request: {
          ...basePost,
          headers: [["Authorization", "Basic <USER_A_TOKEN>"]],
        },
      }),
    ).toBe(false);

    // Request header absent from the capture yields false.
    expect(
      captureContainsStepExchange(authCapture, {
        request: {
          ...basePost,
          headers: [["X-Admin-Bypass", "true"]],
        },
      }),
    ).toBe(false);

    // Content-Length still has to match when the step's body has no placeholders.
    expect(
      captureContainsStepExchange(authCapture, {
        request: {
          ...basePost,
          headers: [
            ["Authorization", "Bearer <USER_A_TOKEN>"],
            ["Content-Length", "999"],
          ],
          body: '{"title":"Q3 plan","token":"real_body_secret_value_123"}',
        },
      }),
    ).toBe(false);

    // Supplying Content-Length with a body placeholder still requires
    // Content-Length to exist in the capture.
    const captureWithoutContentLength = authCapture.replace(
      "Content-Length: 56\n",
      "",
    );
    expect(
      captureContainsStepExchange(captureWithoutContentLength, {
        request: basePost,
      }),
    ).toBe(false);

    // Semicolon parameter tolerance applies only to Content-Type, not arbitrary headers.
    const semicolonCapture = authCapture.replace(
      "Content-Type: application/json; charset=utf-8",
      "Content-Type: application/json; charset=utf-8\nX-Mode: preview;different",
    );
    expect(
      captureContainsStepExchange(semicolonCapture, {
        request: {
          ...basePost,
          headers: [
            ["Content-Type", "application/json"],
            ["X-Mode", "preview"],
          ],
        },
      }),
    ).toBe(false);
  });

  it("preserves dot segments in request targets and compares HTTP methods case-sensitively", () => {
    const traversalCapture = [
      "GET /files/../../etc/passwd HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 200 OK",
      "",
      "root:x:0:0:root:/root:/bin/bash",
    ].join("\n");

    expect(
      captureContainsStepExchange(traversalCapture, {
        request: {
          method: "GET",
          url: "https://app.example.test/files/../../etc/passwd",
          headers: [],
        },
      }),
    ).toBe(true);
    expect(
      captureContainsStepExchange(traversalCapture, {
        request: {
          method: "GET",
          url: "https://app.example.test/etc/passwd",
          headers: [],
        },
      }),
    ).toBe(false);

    const normalizedCapture = traversalCapture.replace(
      "/files/../../etc/passwd",
      "/etc/passwd",
    );
    expect(
      captureContainsStepExchange(normalizedCapture, {
        request: {
          method: "GET",
          url: "https://app.example.test/files/../../etc/passwd",
          headers: [],
        },
      }),
    ).toBe(false);

    const absoluteTraversal = [
      "GET https://app.example.test/a/../b HTTP/1.1",
      "",
    ].join("\n");
    expect(
      captureContainsStepExchange(absoluteTraversal, {
        request: {
          method: "GET",
          url: "https://app.example.test/b",
          headers: [],
        },
      }),
    ).toBe(false);

    // Case-sensitive method matching (lowercase token does not match uppercase).
    expect(
      captureContainsStepExchange(traversalCapture, {
        request: {
          method: "get",
          url: "https://app.example.test/files/../../etc/passwd",
          headers: [],
        },
      }),
    ).toBe(false);
    const lowercaseCapture = traversalCapture.replace(/^GET /, "get ");
    expect(
      captureContainsStepExchange(lowercaseCapture, {
        request: {
          method: "get",
          url: "https://app.example.test/files/../../etc/passwd",
          headers: [],
        },
      }),
    ).toBe(true);
    expect(
      captureContainsStepExchange(lowercaseCapture, {
        request: {
          method: "GET",
          url: "https://app.example.test/files/../../etc/passwd",
          headers: [],
        },
      }),
    ).toBe(false);
  });

  it("respects Content-Length and chunked framing when bodies contain request-line-shaped text", () => {
    const reqBody = "GET /smuggled-req HTTP/1.1\nHost: evil.test\n\nafter-req";
    const resBody = "GET /smuggled-res HTTP/1.1\nHost: evil.test\n\nafter-res";
    const framedCapture = [
      "POST /proxy HTTP/1.1",
      "Host: app.example.test",
      `Content-Length: ${Buffer.byteLength(reqBody, "utf8")}`,
      "",
      reqBody,
      "HTTP/1.1 200 OK",
      `Content-Length: ${Buffer.byteLength(resBody, "utf8")}`,
      "",
      resBody,
    ].join("\n");

    expect(
      captureContainsStepExchange(framedCapture, {
        request: {
          method: "POST",
          url: "https://app.example.test/proxy",
          headers: [],
          body: reqBody,
        },
        response: {
          status: 200,
          headers: [],
          body: resBody,
        },
      }),
    ).toBe(true);

    // Request-line-shaped text inside framed bodies must not spawn a synthetic exchange.
    expect(
      captureContainsStepExchange(framedCapture, {
        request: {
          method: "GET",
          url: "https://evil.test/smuggled-res",
          headers: [],
        },
      }),
    ).toBe(false);

    // Chunked response body containing request-line-shaped text stays intact.
    const chunkedCapture = [
      "GET /stream HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 200 OK",
      "Transfer-Encoding: chunked",
      "",
      Buffer.byteLength(resBody, "utf8").toString(16),
      resBody,
      "0",
      "",
      "",
    ].join("\r\n");
    expect(
      captureContainsStepExchange(chunkedCapture, {
        request: {
          method: "GET",
          url: "https://app.example.test/stream",
          headers: [],
        },
        response: {
          status: 200,
          headers: [],
          body: resBody,
        },
      }),
    ).toBe(true);
  });

  it("decodes base64 HAR response bodies and rejects unconfirmed response version or reason", () => {
    const base64Har = JSON.stringify({
      log: {
        entries: [
          {
            request: {
              method: "GET",
              url: "https://app.example.test/ping",
              headers: [],
            },
            response: {
              httpVersion: "HTTP/1.1",
              status: 200,
              statusText: "OK",
              headers: [],
              content: { text: "b2s=", encoding: "base64" },
            },
          },
        ],
      },
    });
    expect(
      captureContainsStepExchange(base64Har, {
        request: {
          method: "GET",
          url: "https://app.example.test/ping",
          headers: [],
        },
        response: { status: 200, reason: "OK", headers: [], body: "ok" },
      }),
    ).toBe(true);
    expect(
      captureContainsStepExchange(base64Har, {
        request: {
          method: "GET",
          url: "https://app.example.test/ping",
          headers: [],
        },
        response: { status: 200, headers: [], body: "b2s=" },
      }),
    ).toBe(false);

    // Unknown encoding or binary base64 fails closed when step supplies a body.
    const binaryHar = JSON.stringify({
      log: {
        entries: [
          {
            request: {
              method: "GET",
              url: "https://app.example.test/bin",
              headers: [],
            },
            response: {
              httpVersion: "HTTP/1.1",
              status: 200,
              headers: [],
              content: { text: "YQBi", encoding: "base64" },
            },
          },
        ],
      },
    });
    expect(
      captureContainsStepExchange(binaryHar, {
        request: {
          method: "GET",
          url: "https://app.example.test/bin",
          headers: [],
        },
        response: { status: 200, headers: [], body: "a" },
      }),
    ).toBe(false);

    // JSON capture omitting version and reason cannot confirm explicitly claimed ones.
    const minimalJson = JSON.stringify({
      request: {
        method: "GET",
        url: "https://app.example.test/ping",
        headers: [],
      },
      response: { status: 200, headers: [], body: "ok" },
    });
    expect(
      captureContainsStepExchange(minimalJson, {
        request: {
          method: "GET",
          url: "https://app.example.test/ping",
          headers: [],
        },
        response: { status: 200, headers: [], body: "ok" },
      }),
    ).toBe(true);
    expect(
      captureContainsStepExchange(minimalJson, {
        request: {
          method: "GET",
          url: "https://app.example.test/ping",
          headers: [],
        },
        response: {
          http_version: "HTTP/1.0",
          status: 200,
          headers: [],
          body: "ok",
        },
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(minimalJson, {
        request: {
          method: "GET",
          url: "https://app.example.test/ping",
          headers: [],
        },
        response: { status: 200, reason: "OK", headers: [], body: "ok" },
      }),
    ).toBe(false);

    // Invalid UTF-8 bytes in base64 HAR content fail closed instead of decoding as U+FFFD.
    const invalidUtf8Har = JSON.stringify({
      log: {
        entries: [
          {
            request: {
              method: "GET",
              url: "https://app.example.test/bad-utf8",
              headers: [],
            },
            response: {
              httpVersion: "HTTP/1.1",
              status: 200,
              headers: [],
              content: { text: "//4=", encoding: "base64" },
            },
          },
        ],
      },
    });
    expect(
      captureContainsStepExchange(invalidUtf8Har, {
        request: {
          method: "GET",
          url: "https://app.example.test/bad-utf8",
          headers: [],
        },
        response: { status: 200, headers: [], body: "\uFFFD\uFFFD" },
      }),
    ).toBe(false);
  });

  it("handles truncated Content-Length, chunked requests, malformed chunked responses, and bodyless responses", () => {
    // 1. Truncated Content-Length fails closed while exact Content-Length matches.
    const truncatedRes = [
      "GET /short HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 200 OK",
      "Content-Length: 500",
      "",
      "short",
    ].join("\n");
    expect(
      captureContainsStepExchange(truncatedRes, {
        request: {
          method: "GET",
          url: "https://app.example.test/short",
          headers: [],
        },
        response: { status: 200, headers: [], body: "short" },
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(
        truncatedRes.replace("Content-Length: 500", "Content-Length: 5"),
        {
          request: {
            method: "GET",
            url: "https://app.example.test/short",
            headers: [],
          },
          response: { status: 200, headers: [], body: "short" },
        },
      ),
    ).toBe(true);

    const truncatedReq = [
      "POST /short HTTP/1.1",
      "Host: app.example.test",
      "Content-Length: 500",
      "",
      "short",
    ].join("\n");
    expect(
      captureContainsStepExchange(truncatedReq, {
        request: {
          method: "POST",
          url: "https://app.example.test/short",
          headers: [],
          body: "short",
        },
      }),
    ).toBe(false);

    // 2. Raw chunked request body is decoded before matching.
    const chunkedRequestCapture = [
      "POST /upload HTTP/1.1",
      "Host: app.example.test",
      "Transfer-Encoding: chunked",
      "",
      "5",
      "hello",
      "6",
      " world",
      "0",
      "",
      "HTTP/1.1 201 Created",
      "Content-Length: 2",
      "",
      "ok",
    ].join("\r\n");
    expect(
      captureContainsStepExchange(chunkedRequestCapture, {
        request: {
          method: "POST",
          url: "https://app.example.test/upload",
          headers: [],
          body: "hello world",
        },
        response: { status: 201, headers: [], body: "ok" },
      }),
    ).toBe(true);

    // 3. HEAD, 204, and 304 responses with Content-Length do not consume the following exchange.
    const bodylessThenNext = [
      "HEAD /check HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 200 OK",
      "Content-Length: 4096",
      "",
      "GET /empty HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 204 No Content",
      "Content-Length: 500",
      "",
      "GET /cached HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 304 Not Modified",
      "Content-Length: 500",
      "",
      "GET /after HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 200 OK",
      "Content-Length: 4",
      "",
      "done",
    ].join("\r\n");
    expect(
      captureContainsStepExchange(bodylessThenNext, {
        request: {
          method: "HEAD",
          url: "https://app.example.test/check",
          headers: [],
        },
        response: { status: 200, headers: [["Content-Length", "4096"]] },
      }),
    ).toBe(true);
    expect(
      captureContainsStepExchange(bodylessThenNext, {
        request: {
          method: "GET",
          url: "https://app.example.test/empty",
          headers: [],
        },
        response: { status: 204, headers: [] },
      }),
    ).toBe(true);
    expect(
      captureContainsStepExchange(bodylessThenNext, {
        request: {
          method: "GET",
          url: "https://app.example.test/cached",
          headers: [],
        },
        response: { status: 304, headers: [] },
      }),
    ).toBe(true);
    expect(
      captureContainsStepExchange(bodylessThenNext, {
        request: {
          method: "GET",
          url: "https://app.example.test/after",
          headers: [],
        },
        response: { status: 200, headers: [], body: "done" },
      }),
    ).toBe(true);

    // 4. Malformed chunked response neither verifies its undecoded body nor spawns a synthetic exchange.
    const malformedChunkedRes = [
      "GET /broken HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 200 OK",
      "Transfer-Encoding: chunked",
      "",
      "5",
      "hello",
      "not-hex",
      "GET /fake HTTP/1.1",
      "Host: evil.test",
      "",
    ].join("\r\n");
    expect(
      captureContainsStepExchange(malformedChunkedRes, {
        request: {
          method: "GET",
          url: "https://app.example.test/broken",
          headers: [],
        },
        response: { status: 200, headers: [], body: "hello" },
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(malformedChunkedRes, {
        request: {
          method: "GET",
          url: "https://evil.test/fake",
          headers: [],
        },
      }),
    ).toBe(false);
  });

  it("requires full request body match, distinct repeated headers, valid Content-Length, and final chunked empty line", () => {
    // Full request body match: substring, omitted body, and whitespace-only mismatch fail closed.
    const postCapture = [
      "POST /items HTTP/1.1",
      "Host: app.example.test",
      "X-Tag: a",
      "Content-Length: 27",
      "",
      '{"id":1,"role":"admin_val"}',
    ].join("\n");
    expect(
      captureContainsStepExchange(postCapture, {
        request: {
          method: "POST",
          url: "https://app.example.test/items",
          headers: [],
          body: '{"id":1',
        },
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(postCapture, {
        request: {
          method: "POST",
          url: "https://app.example.test/items",
          headers: [],
        },
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(postCapture, {
        request: {
          method: "POST",
          url: "https://app.example.test/items",
          headers: [],
          body: '{"id":1,"role":"<ROLE_VAL>"}',
        },
      }),
    ).toBe(true);

    // Distinct repeated headers: two supplied X-Tag: a headers require two captured entries.
    expect(
      captureContainsStepExchange(postCapture, {
        request: {
          method: "POST",
          url: "https://app.example.test/items",
          headers: [
            ["X-Tag", "a"],
            ["X-Tag", "a"],
          ],
          body: '{"id":1,"role":"admin_val"}',
        },
      }),
    ).toBe(false);
    expect(
      captureContainsStepExchange(
        postCapture.replace("X-Tag: a\n", "X-Tag: a\nX-Tag: a\n"),
        {
          request: {
            method: "POST",
            url: "https://app.example.test/items",
            headers: [
              ["X-Tag", "a"],
              ["X-Tag", "a"],
            ],
            body: '{"id":1,"role":"admin_val"}',
          },
        },
      ),
    ).toBe(true);

    // Invalid Content-Length fails closed instead of falling back to unframed parsing.
    const invalidCl = [
      "GET /bad-cl HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 200 OK",
      "Content-Length: abc",
      "",
      "ok",
    ].join("\n");
    expect(
      captureContainsStepExchange(invalidCl, {
        request: {
          method: "GET",
          url: "https://app.example.test/bad-cl",
          headers: [],
        },
        response: { status: 200, headers: [], body: "ok" },
      }),
    ).toBe(false);

    // Chunked body missing the terminating empty line after 0\r\n fails closed.
    const unterminatedChunked = [
      "GET /unterminated HTTP/1.1",
      "Host: app.example.test",
      "",
      "HTTP/1.1 200 OK",
      "Transfer-Encoding: chunked",
      "",
      "2",
      "ok",
      "0",
    ].join("\r\n");
    expect(
      captureContainsStepExchange(unterminatedChunked, {
        request: {
          method: "GET",
          url: "https://app.example.test/unterminated",
          headers: [],
        },
        response: { status: 200, headers: [], body: "ok" },
      }),
    ).toBe(false);
  });
});

describe("capture verification limits", () => {
  const exchange = (path: string, extraHeaders: string[] = []) =>
    [
      `GET ${path} HTTP/1.1`,
      "Host: app.example.test",
      ...extraHeaders,
      "",
      "HTTP/1.1 200 OK",
      "Content-Length: 2",
      "",
      "ok",
      "",
    ].join("\n");
  const step = (path: string) => ({
    request: {
      method: "GET",
      url: `https://app.example.test${path}`,
      headers: [] as [string, string][],
    },
    response: { status: 200, headers: [] as [string, string][], body: "ok" },
  });

  it("verifies captures at the exchange and header limits and fails closed past them", () => {
    // The step's exchange comes last, so a capture cut short at the limit
    // could not have found it.
    const filler = (count: number) =>
      Array.from({ length: count }, (_, i) => exchange(`/filler/${i}`));
    const atExchangeLimit = [
      ...filler(MAX_CAPTURE_EXCHANGES - 1),
      exchange("/target"),
    ].join("\n");
    expect(captureContainsStepExchange(atExchangeLimit, step("/target"))).toBe(
      true,
    );
    const pastExchangeLimit = [
      ...filler(MAX_CAPTURE_EXCHANGES),
      exchange("/target"),
    ].join("\n");
    expect(
      captureContainsStepExchange(pastExchangeLimit, step("/target")),
    ).toBe(false);

    const harEntries = (count: number) => ({
      log: {
        entries: Array.from({ length: count }, (_, i) => ({
          request: {
            method: "GET",
            url: `https://app.example.test/${i === count - 1 ? "target" : i}`,
            headers: [{ name: "Host", value: "app.example.test" }],
          },
          response: { status: 200, headers: [], content: { text: "ok" } },
        })),
      },
    });
    expect(
      captureContainsStepExchange(
        JSON.stringify(harEntries(MAX_CAPTURE_EXCHANGES)),
        step("/target"),
      ),
    ).toBe(true);
    expect(
      captureContainsStepExchange(
        JSON.stringify(harEntries(MAX_CAPTURE_EXCHANGES + 1)),
        step("/target"),
      ),
    ).toBe(false);

    // Host is the first header, so these bring a request to the limit or one past it.
    const headerLines = (count: number) =>
      Array.from({ length: count }, (_, i) => `X-Trace-${i}: ${i}`);
    expect(
      captureContainsStepExchange(
        exchange("/target", headerLines(MAX_CAPTURE_HEADERS_PER_MESSAGE - 1)),
        step("/target"),
      ),
    ).toBe(true);
    expect(
      captureContainsStepExchange(
        exchange("/target", headerLines(MAX_CAPTURE_HEADERS_PER_MESSAGE)),
        step("/target"),
      ),
    ).toBe(false);
  });

  it("reports a capture unverifiable, not unmatched, once the report's work budget is spent", () => {
    // Every captured request repeats the header name each expected header
    // asks for, so each expected header is compared against all of them.
    const repeated = Array.from(
      { length: MAX_CAPTURE_HEADERS_PER_MESSAGE - 1 },
      () => "X-Token: a",
    );
    const costly = Array.from({ length: 200 }, () =>
      exchange("/target", repeated),
    ).join("\n");
    const costlyStep = compileCaptureStep({
      request: {
        method: "GET",
        url: "https://app.example.test/target",
        // Each placeholder matches a captured value; the last header never does.
        headers: [
          ...Array.from(
            { length: 99 },
            () => ["X-Token", "<TOKEN>"] as [string, string],
          ),
          ["X-Token", "never"],
        ],
      },
    })!;

    const budget = createCaptureVerificationBudget(5_000_000);
    expect(
      matchCaptureStep(parseCapture(costly, budget), costlyStep, budget),
    ).toBe("unverifiable");
    expect(budget.remaining).toBeLessThan(0);

    // A later capture that holds the step cannot verify it once the budget is spent.
    const legitimate = exchange("/target");
    const legitimateStep = compileCaptureStep(step("/target"))!;
    expect(
      matchCaptureStep(
        parseCapture(legitimate, createCaptureVerificationBudget()),
        legitimateStep,
        budget,
      ),
    ).toBe("unverifiable");
    const fresh = createCaptureVerificationBudget();
    expect(
      matchCaptureStep(parseCapture(legitimate, fresh), legitimateStep, fresh),
    ).toBe("match");
  });
});

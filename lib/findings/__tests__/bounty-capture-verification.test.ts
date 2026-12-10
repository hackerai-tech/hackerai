/** @jest-environment node */
import { describe, expect, it } from "@jest/globals";
import {
  captureContainsStepExchange,
  resolveAllowedCapturePath,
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
  });
});

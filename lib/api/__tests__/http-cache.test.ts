/** @jest-environment node */
import { describe, expect, it } from "@jest/globals";
import {
  PRIVATE_REVALIDATE_CACHE_CONTROL,
  computeWeakETag,
  matchesIfNoneMatch,
  privateConditionalJsonResponse,
} from "../http-cache";

function requestWithIfNoneMatch(value?: string) {
  return {
    headers: new Headers(value ? { "if-none-match": value } : undefined),
  };
}

describe("lib/api/http-cache", () => {
  it("computes deterministic weak ETags that change when payload changes", () => {
    const first = computeWeakETag({ enabled: true, schedules: [{ id: "1" }] });
    const same = computeWeakETag({ enabled: true, schedules: [{ id: "1" }] });
    const different = computeWeakETag({
      enabled: true,
      schedules: [{ id: "2" }],
    });

    expect(first).toMatch(/^W\/"[A-Za-z0-9_-]{22}"$/);
    expect(same).toBe(first);
    expect(different).not.toBe(first);
  });

  it("evaluates If-None-Match using RFC 9110 weak comparison", () => {
    const etag = 'W/"abc123"';
    expect(matchesIfNoneMatch(etag, etag)).toBe(true);
    expect(matchesIfNoneMatch('"abc123"', etag)).toBe(true);
    expect(matchesIfNoneMatch('W/"other", W/"abc123"', etag)).toBe(true);
    expect(matchesIfNoneMatch("*", etag)).toBe(true);
    expect(matchesIfNoneMatch('W/"other"', etag)).toBe(false);
    expect(matchesIfNoneMatch(null, etag)).toBe(false);
    expect(matchesIfNoneMatch("", etag)).toBe(false);
    expect(matchesIfNoneMatch("not-a-quoted-tag", etag)).toBe(false);
  });

  it("returns 200 with private cache headers and ETag when If-None-Match is absent or mismatched", async () => {
    const payload = { enabled: true, items: [1, 2, 3] };
    const response = privateConditionalJsonResponse(
      requestWithIfNoneMatch('W/"stale"'),
      payload,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe(
      PRIVATE_REVALIDATE_CACHE_CONTROL,
    );
    expect(response.headers.get("Cache-Control")).not.toContain("public");
    expect(response.headers.get("Cache-Control")).not.toContain("s-maxage");
    expect(response.headers.get("Vary")).toBe("Cookie");
    expect(response.headers.get("ETag")).toBe(computeWeakETag(payload));
    await expect(response.json()).resolves.toEqual(payload);
  });

  it("returns 304 Not Modified with 0 body bytes when If-None-Match matches", async () => {
    const payload = { enabled: true, items: [1, 2, 3] };
    const etag = computeWeakETag(payload);
    const response = privateConditionalJsonResponse(
      requestWithIfNoneMatch(etag),
      payload,
    );

    expect(response.status).toBe(304);
    expect(response.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(response.headers.get("Vary")).toBe("Cookie");
    expect(response.headers.get("ETag")).toBe(etag);
    expect(await response.text()).toBe("");
  });
});

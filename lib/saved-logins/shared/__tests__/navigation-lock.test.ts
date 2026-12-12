import { describe, expect, it } from "@jest/globals";
import {
  ProtectedNavigationBlockedError,
  assertProtectedNavigationAllowed,
  buildProtectedOriginSet,
  isProtectedUrlAllowed,
  normalizeAllowedOrigin,
  stripUrlQueryAndFragment,
} from "../navigation-lock";

describe("protected session navigation lock", () => {
  it("normalizes exact http(s) origins and rejects invalid schemes, userinfo, or control chars", () => {
    expect(normalizeAllowedOrigin("https://App.Example.Test:443/login")).toBe(
      "https://app.example.test",
    );
    expect(normalizeAllowedOrigin("http://localhost:3000/dashboard")).toBe(
      "http://localhost:3000",
    );
    expect(normalizeAllowedOrigin("http://example.test:80/")).toBe(
      "http://example.test",
    );
    for (const bad of [
      "",
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
      "chrome://settings",
      "blob:https://app.example.test/123",
      "https://user:pass@app.example.test/",
      "https://app.example.test\n/evil",
      "ftp://app.example.test/",
    ]) {
      expect(normalizeAllowedOrigin(bad)).toBeNull();
    }
  });

  it("allows only login origins plus user-declared scope and blocks cross-origin navigation", () => {
    const allowed = buildProtectedOriginSet(
      ["https://app.example.test"],
      ["https://api.example.test:8443", "https://app.example.test/extra"],
    );
    expect(allowed).toEqual([
      "https://app.example.test",
      "https://api.example.test:8443",
    ]);

    expect(
      isProtectedUrlAllowed("https://app.example.test/account?tab=1", allowed),
    ).toBe(true);
    expect(
      isProtectedUrlAllowed("https://api.example.test:8443/v1/me", allowed),
    ).toBe(true);
    expect(
      isProtectedUrlAllowed("about:blank", allowed, { allowAboutBlank: true }),
    ).toBe(true);
    expect(isProtectedUrlAllowed("about:blank", allowed)).toBe(false);

    for (const blocked of [
      "https://evil.test/login",
      "https://app.example.test.evil.test/",
      "http://app.example.test/",
      "https://app.example.test:8443/",
      "https://api.example.test/",
      "https://app.example.test@evil.test/",
      "javascript:alert(1)",
      "file:///etc/passwd",
    ]) {
      expect(isProtectedUrlAllowed(blocked, allowed)).toBe(false);
      expect(() => assertProtectedNavigationAllowed(blocked, allowed)).toThrow(
        ProtectedNavigationBlockedError,
      );
    }
  });

  it("strips query strings and fragments from live page URLs", () => {
    expect(
      stripUrlQueryAndFragment(
        "https://app.example.test/login?token=secret-value#frag",
      ),
    ).toBe("https://app.example.test/login");
    expect(stripUrlQueryAndFragment("https://app.example.test")).toBe(
      "https://app.example.test/",
    );
    expect(stripUrlQueryAndFragment("javascript:alert(1)")).toBeNull();
  });
});

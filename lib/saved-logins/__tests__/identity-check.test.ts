import { describe, expect, it } from "@jest/globals";
import { classifySavedLoginCheck, savedLoginCheckUrl } from "../identity-check";

const TARGET = "https://app.example.test/account";

describe("saved login identity check", () => {
  it("targets the check path on the first origin", () => {
    expect(
      savedLoginCheckUrl(
        ["https://app.example.test", "https://api.example.test"],
        "/account?tab=1",
      ),
    ).toBe("https://app.example.test/account?tab=1");
    expect(savedLoginCheckUrl(["http://localhost:3000"], undefined)).toBe(
      "http://localhost:3000/",
    );
  });

  it("is verified only when the page stays and shows the marker", () => {
    expect(
      classifySavedLoginCheck({
        target: TARGET,
        finalUrl: "https://app.example.test/account/",
        markerFound: true,
      }),
    ).toBe("verified");
  });

  it("is logged out after a redirect off the check path", () => {
    for (const finalUrl of [
      "https://app.example.test/login?next=/account",
      "https://auth.example.test/account",
    ]) {
      expect(
        classifySavedLoginCheck({
          target: TARGET,
          finalUrl,
          markerFound: true,
        }),
      ).toBe("logged_out");
    }
  });

  it("is logged out when a set marker is missing, as with an IndexedDB session", () => {
    expect(
      classifySavedLoginCheck({
        target: TARGET,
        finalUrl: TARGET,
        markerFound: false,
      }),
    ).toBe("logged_out");
  });

  it("is unknown without a marker or when navigation failed", () => {
    expect(classifySavedLoginCheck({ target: TARGET, finalUrl: TARGET })).toBe(
      "unknown",
    );
    expect(classifySavedLoginCheck({ target: TARGET, markerFound: true })).toBe(
      "unknown",
    );
    expect(
      classifySavedLoginCheck({
        target: TARGET,
        finalUrl: "not a url",
        markerFound: true,
      }),
    ).toBe("unknown");
  });

  it("treats 403, 429 and 5xx check responses as unknown even when marker is missing or redirected", () => {
    for (const httpStatus of [403, 429, 500, 502, 503, 504]) {
      expect(
        classifySavedLoginCheck({
          target: TARGET,
          finalUrl: TARGET,
          markerFound: false,
          httpStatus,
        }),
      ).toBe("unknown");
      expect(
        classifySavedLoginCheck({
          target: TARGET,
          finalUrl: "https://app.example.test/waf-block",
          markerFound: false,
          httpStatus,
        }),
      ).toBe("unknown");
    }
    expect(
      classifySavedLoginCheck({
        target: TARGET,
        finalUrl: "https://app.example.test/login",
        markerFound: false,
        httpStatus: 200,
      }),
    ).toBe("logged_out");
    expect(
      classifySavedLoginCheck({
        target: TARGET,
        finalUrl: TARGET,
        markerFound: false,
        httpStatus: 401,
      }),
    ).toBe("logged_out");
  });
});

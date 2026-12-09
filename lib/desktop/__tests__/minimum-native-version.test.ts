import { describe, expect, it } from "@jest/globals";
import { isUnsupportedDesktopNativeVersion } from "../minimum-native-version";

describe("isUnsupportedDesktopNativeVersion", () => {
  it.each(["0.0.1", "0.0.60", "0.0.72", "0.0.81"])(
    "requires an update from published build %s",
    (version) => {
      expect(isUnsupportedDesktopNativeVersion(version)).toBe(true);
    },
  );

  it.each(["0.0.82", "0.0.100", "0.0.105", "0.1.0", "1.0.0"])(
    "accepts build %s",
    (version) => {
      expect(isUnsupportedDesktopNativeVersion(version)).toBe(false);
    },
  );

  it.each([
    undefined,
    null,
    81,
    "",
    "unknown",
    "0.0.0",
    "0.0.81-beta",
    "v0.0.81",
  ])("never blocks on a development or unreadable version: %p", (version) => {
    expect(isUnsupportedDesktopNativeVersion(version)).toBe(false);
  });
});

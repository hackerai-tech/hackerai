import { fingerprintE2BTarget } from "../e2b-target-fingerprint";

// The hash bytes are pinned where each consumer emits them; this covers the
// shared input boundary that decides whether any target is named at all.
it.each([
  ["a missing cluster", null, "sandbox"],
  ["a missing ID", "us", undefined],
  ["an empty ID", "us", ""],
  ["a leading hyphen", "us", "-sandbox"],
  ["a path or URL character", "us", "../sandbox"],
  ["an ID over 128 characters", "us", `a${"b".repeat(128)}`],
] as const)("names no target for %s", (_label, cluster, sandboxId) => {
  expect(fingerprintE2BTarget(cluster, sandboxId)).toBeNull();
});

it("accepts the longest ID and keeps clusters distinct", () => {
  const longest = `a${"b".repeat(127)}`;
  expect(fingerprintE2BTarget("us", longest)).toMatch(/^[a-f0-9]{64}$/);
  expect(fingerprintE2BTarget("us", "sandbox")).not.toBe(
    fingerprintE2BTarget("eu", "sandbox"),
  );
});

import { describe, expect, it } from "@jest/globals";
import { safeCountTokens } from "@/lib/token-utils";
import {
  buildNoteSearchMetadata,
  buildRecallExcerpt,
  extractTaskTargets,
  fitTextToTokens,
  noteContentRevision,
  getRecheckState,
  normalizeNoteTarget,
  parseObservedAt,
  taskMentionsLabel,
} from "../policy";

describe("normalizeNoteTarget", () => {
  it.each([
    ["Alpha.Example.", "alpha.example"],
    ["alpha.example:8443", "alpha.example:8443"],
    ["alpha.example:80", "alpha.example:80"],
    ["HTTPS://Alpha.Example:443/", "https://alpha.example"],
    ["http://10.0.0.5:8080", "http://10.0.0.5:8080"],
    ["[::1]:8080", "[::1]:8080"],
    ["label:  Acme   Q4 ", "label:acme q4"],
  ])("normalizes %s deterministically", (raw, expected) => {
    expect(normalizeNoteTarget(raw)).toEqual({ ok: true, target: expected });
  });

  it.each([
    "*.alpha.example",
    "alpha.example/api",
    "https://alpha.example/api/v2",
    "https://user:secret@alpha.example",
    "user@alpha.example",
    "ftp://alpha.example",
    "alpha.example:99999",
    "label:",
    "label:<script>",
  ])("rejects %s instead of broadening or storing it", (raw) => {
    expect(normalizeNoteTarget(raw).ok).toBe(false);
  });
});

describe("extractTaskTargets", () => {
  it("matches a mentioned host and its origins but never its parent domain", () => {
    const keys = extractTaskTargets("Retest api.alpha.example:8443 tomorrow");
    expect(keys).toEqual(
      expect.arrayContaining([
        "api.alpha.example",
        "api.alpha.example:8443",
        "https://api.alpha.example:8443",
      ]),
    );
    expect(keys).not.toContain("alpha.example");
  });

  it("keeps a URL's exact origin without adding the other scheme", () => {
    const keys = extractTaskTargets("see https://alpha.example/login?next=/");
    expect(keys).toContain("https://alpha.example");
    expect(keys).toContain("alpha.example");
    expect(keys).not.toContain("http://alpha.example");
  });

  it("ignores credentials embedded in URLs", () => {
    expect(extractTaskTargets("https://admin:pw@alpha.example/")).toEqual([]);
  });

  it.each([
    ["Retest https://[::1]:8080/login", "https://[::1]:8080"],
    ["Retest [::1]:8080 again", "[::1]:8080"],
    ["Retest [2001:DB8::1] now", "[2001:db8::1]"],
  ])("extracts the IPv6 target that normalization stores (%s)", (task, key) => {
    const saved = normalizeNoteTarget(key);
    expect(saved).toEqual({ ok: true, target: key });
    expect(extractTaskTargets(task)).toContain(key);
  });
});

describe("recall search helpers", () => {
  it("builds bounded metadata from title, tags and label words only", () => {
    expect(
      buildNoteSearchMetadata({
        title: "Invoice  IDOR",
        tags: ["auth", "export"],
        target: "label:zulu bank",
      }),
    ).toBe("zulu bank Invoice IDOR auth export");
    expect(
      buildNoteSearchMetadata({
        title: "Host",
        tags: [],
        target: "alpha.example",
      }),
    ).toBe("Host");
    expect(
      buildNoteSearchMetadata({
        title: "題".repeat(5_000),
        tags: Array.from({ length: 500 }, () => "t".repeat(500)),
      }).length,
    ).toBeLessThanOrEqual(1_024);
  });

  it("centers an excerpt on a whole-word match beyond the prefix", () => {
    const content = `${"filler ".repeat(300)}graphqlx then graphql here${" tail".repeat(300)}`;
    const excerpt = buildRecallExcerpt(content, ["graphql"], 1_200);
    expect(excerpt.truncated).toBe(true);
    expect(excerpt.text.length).toBeLessThanOrEqual(1_205);
    expect(excerpt.text.startsWith("filler")).toBe(true);
    expect(excerpt.text).toMatch(/\bgraphql here\b/);
    // A match inside the prefix keeps the plain leading excerpt.
    expect(
      buildRecallExcerpt(`graphql ${content}`, ["graphql"], 1_200),
    ).toEqual({ text: expect.not.stringContaining(" … "), truncated: true });
  });

  it("centers an excerpt on a whole Hindi word, not the start of a longer one", () => {
    const content = `${"filler ".repeat(300)}रिपोर्टें then रिपोर्ट here${" tail".repeat(300)}`;
    const { text } = buildRecallExcerpt(content, ["रिपोर्ट"], 1_200);
    expect(text).toContain("रिपोर्ट here");
    const long = `${"filler ".repeat(300)}रिपोर्टें${" tail".repeat(300)}`;
    expect(buildRecallExcerpt(long, ["रिपोर्ट"], 1_200).text).not.toContain(
      "रिपोर्टें",
    );
  });

  it("changes the content revision on a same-length edit", () => {
    expect(noteContentRevision("abcdefgh")).toBe(
      noteContentRevision("abcdefgh"),
    );
    expect(noteContentRevision("abcdefgh")).not.toBe(
      noteContentRevision("abcdefgH"),
    );
    expect(noteContentRevision("x")).toMatch(/^[0-9a-f]{16}$/);
  });
});

it("matches labels only as whole phrases from the user's task", () => {
  expect(
    taskMentionsLabel("Continue the ACME Q4 engagement", "label:acme q4"),
  ).toBe(true);
  expect(taskMentionsLabel("acme q40 notes", "label:acme q4")).toBe(false);
});

describe("observation and recheck state", () => {
  const now = Date.UTC(2026, 10, 13);

  it("rejects future observations and accepts real dates", () => {
    expect(parseObservedAt("2026-11-14", now).ok).toBe(false);
    expect(parseObservedAt("2026-11-03", now)).toEqual({
      ok: true,
      value: Date.UTC(2026, 10, 3),
    });
  });

  it.each([
    [{ category: "findings", target: "a.example" }, "observation_date_unknown"],
    [
      {
        category: "findings",
        target: "a.example",
        observed_at: now - 1,
        recheck_after: now,
      },
      "recheck_due",
    ],
    [
      {
        category: "findings",
        target: "a.example",
        observed_at: now - 1,
        recheck_after: now + 1,
      },
      undefined,
    ],
    [{ category: "findings", observed_at: now - 1 }, undefined],
    // Untargeted general notes are preferences, not observations.
    [{ category: "general" }, undefined],
  ])("%j -> %s", (note, expected) => {
    expect(getRecheckState(note, now)).toBe(expected);
  });
});

describe("fitTextToTokens", () => {
  it("caps exact tokens without splitting surrogate pairs", () => {
    const text = "🔐漏洞".repeat(500);
    const fitted = fitTextToTokens(text, 100, safeCountTokens);
    expect(fitted.truncated).toBe(true);
    expect(safeCountTokens(fitted.text)).toBeLessThanOrEqual(100);
    expect(fitted.text).toBe(text.slice(0, fitted.consumed));
    expect(fitted.text).not.toMatch(/[\uD800-\uDBFF]$/);
    // Within one code point of the budget, so pages are not needlessly small.
    expect(safeCountTokens(text.slice(0, fitted.consumed + 3))).toBeGreaterThan(
      100,
    );
  });
});

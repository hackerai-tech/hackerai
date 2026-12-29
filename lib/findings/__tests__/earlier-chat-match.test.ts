import { describe, expect, it } from "@jest/globals";
import { classifyEarlierChatMatch, findingSite } from "../earlier-chat-match";

describe("findingSite", () => {
  it.each([
    ["https://www.Example.test:8443/login?next=/a#top", "example.test"],
    ["example.test (production)", "example.test"],
    ["http://alice@example.test./", "example.test"],
    ["10.0.0.5:8080", "10.0.0.5"],
    ["http://[2001:db8::1]:80/", "[2001:db8::1]"],
    ["Billing  API repository", "billing api repository"],
  ])("reads %s as %s", (target, site) => {
    expect(findingSite(target)).toBe(site);
  });

  it("keeps subdomains apart", () => {
    expect(findingSite("api.example.test")).not.toBe(
      findingSite("app.example.test"),
    );
  });

  // Two chats testing localhost are usually testing two different apps.
  it.each(["http://localhost:3000/", "127.0.0.1:8080", "http://[::1]/"])(
    "does not identify %s",
    (target) => expect(findingSite(target)).toBeNull(),
  );
});

describe("classifyEarlierChatMatch", () => {
  const finding = { target: "https://example.test/a", cwe: "CWE-79" };

  it.each([
    [[{ target: "example.test", cwe: "CWE-79" }], true, "same_weakness"],
    [[{ target: "example.test", cwe: "CWE-89" }], true, "same_site"],
    [[{ target: "other.test", cwe: "CWE-79" }], true, "none"],
    [[], true, "none"],
    // Unread older findings could still match, so "none" would be a guess.
    [[{ target: "other.test", cwe: "CWE-79" }], false, "unknown"],
    [[{ target: "example.test", cwe: "CWE-89" }], false, "same_site"],
  ])("compares with %j (complete: %s) as %s", (others, complete, expected) => {
    expect(classifyEarlierChatMatch(finding, others, complete)).toBe(expected);
  });

  it("does not call two findings without a CWE the same weakness", () => {
    expect(
      classifyEarlierChatMatch(
        { target: "example.test" },
        [{ target: "example.test" }],
        true,
      ),
    ).toBe("same_site");
  });
});

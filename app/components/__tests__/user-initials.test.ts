import { getUserInitials } from "../user-initials";

describe("getUserInitials", () => {
  it("keeps an emoji first character whole", () => {
    expect(getUserInitials({ firstName: "🦊Fox", lastName: "Taro" })).toBe(
      "🦊T",
    );
  });

  it("keeps an astral CJK first character whole", () => {
    expect(getUserInitials({ firstName: "𠮷田" })).toBe("𠮷");
  });

  it("keeps an astral first character whole in the email fallback", () => {
    expect(getUserInitials({ email: "😀user@example.com" })).toBe("😀");
  });

  it("uppercases plain initials and falls back to U", () => {
    expect(getUserInitials({ firstName: "ada", lastName: "lovelace" })).toBe(
      "AL",
    );
    expect(getUserInitials({ email: "bob@example.com" })).toBe("B");
    expect(getUserInitials({})).toBe("U");
  });
});

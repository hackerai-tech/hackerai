import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import { HackingSuggestions } from "../HackingSuggestions";

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { firstName: "Ross" } }),
}));

describe("HackingSuggestions", () => {
  it("keeps the greeting stable across remounts for the same draft chatId", () => {
    const first = render(<HackingSuggestions chatId="draft-123" />);
    const initialGreeting = screen.getByRole("heading").textContent;
    expect(initialGreeting).toContain("Ross");
    first.unmount();

    render(<HackingSuggestions chatId="draft-123" />);
    expect(screen.getByRole("heading")).toHaveTextContent(initialGreeting!);
  });
});

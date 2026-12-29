import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import { TeamWelcomeDialog } from "../TeamDialogs";

it("sends a new team to the Members page by its real name", () => {
  render(<TeamWelcomeDialog open onOpenChange={jest.fn()} />);

  expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
    /Settings → Members\./,
  );
});

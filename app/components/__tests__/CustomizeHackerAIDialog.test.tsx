import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockSave = jest.fn(async (_args: unknown) => null);
let mockCustomization: Record<string, unknown> | null | undefined;

jest.mock("convex/react", () => ({
  useMutation: () => mockSave,
  useQuery: () => mockCustomization,
}));

const { CustomizeHackerAIDialog } = jest.requireActual<
  typeof import("../CustomizeHackerAIDialog")
>("../CustomizeHackerAIDialog");

const nickname = () => screen.getByLabelText("What should HackerAI call you?");
const occupation = () => screen.getByLabelText("What do you do?");
const additionalInfo = () =>
  screen.getByLabelText("Anything else HackerAI should know about you?");

describe("CustomizeHackerAIDialog", () => {
  beforeEach(() => {
    mockSave.mockClear();
    mockCustomization = {
      nickname: "Sam",
      occupation: "Pentester",
      additional_info: "Prefers short answers",
    };
  });

  it("removes saved details the user clears and keeps the rest", async () => {
    const user = userEvent.setup();
    const onOpenChange = jest.fn();
    render(<CustomizeHackerAIDialog open onOpenChange={onOpenChange} />);

    await user.clear(nickname());
    await user.clear(additionalInfo());
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(mockSave).toHaveBeenCalledWith({
      nickname: "",
      occupation: "Pentester",
      additional_info: "",
    });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("does not erase saved details when saving before they have loaded", async () => {
    const user = userEvent.setup();
    mockCustomization = undefined;
    render(<CustomizeHackerAIDialog open onOpenChange={jest.fn()} />);

    await user.type(occupation(), "Analyst");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(mockSave).toHaveBeenCalledWith({
      nickname: undefined,
      occupation: "Analyst",
      additional_info: undefined,
    });
  });
});

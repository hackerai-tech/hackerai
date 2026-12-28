import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { FindingAutoCheckSetting } from "../FindingAutoCheckSetting";

jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));
let mockEnabled = true;
jest.mock("@/app/hooks/useFindingChecks", () => ({
  useFindingChecksEnabled: () => mockEnabled,
}));
const save = jest.fn();
const useQuery = jest.fn();
jest.mock("convex/react", () => ({
  useQuery: (...args: unknown[]) => useQuery(...args),
  useMutation: () => save,
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockEnabled = true;
  useQuery.mockReturnValue({ enabled: true });
});

it("stays hidden, and reads nothing, while the rollout is off or unknown", () => {
  mockEnabled = false;
  const { container } = render(<FindingAutoCheckSetting />);
  expect(container).toBeEmptyDOMElement();
  expect(useQuery).toHaveBeenCalledWith(expect.anything(), "skip");
});

it.each([undefined, null])(
  "stays hidden while the saved choice is %s",
  (saved) => {
    useQuery.mockReturnValue(saved);
    const { container } = render(<FindingAutoCheckSetting />);
    expect(container).toBeEmptyDOMElement();
  },
);

it("explains the cost and what stays available, then saves the choice", async () => {
  let finish!: () => void;
  save.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
  const { rerender } = render(<FindingAutoCheckSetting />);
  const toggle = screen.getByRole("switch", {
    name: "Check new High and Critical findings automatically",
  });
  expect(toggle).toBeChecked();
  expect(toggle).toHaveAccessibleDescription(/account's credits/);
  expect(toggle).toHaveAccessibleDescription(
    /When this is off, you can still .*Check independently/,
  );
  fireEvent.click(toggle);
  expect(save).toHaveBeenCalledWith({ enabled: false });
  // The choice shows at once and is locked while it saves.
  expect(toggle).not.toBeChecked();
  expect(toggle).toBeDisabled();
  useQuery.mockReturnValue({ enabled: false });
  rerender(<FindingAutoCheckSetting />);
  finish();
  await waitFor(() => expect(toggle).toBeEnabled());
  expect(toggle).not.toBeChecked();
});

it("returns to the saved choice when saving fails", async () => {
  save.mockRejectedValue(new Error("offline"));
  render(<FindingAutoCheckSetting />);
  const toggle = screen.getByRole("switch");
  fireEvent.click(toggle);
  await waitFor(() => expect(toast.error).toHaveBeenCalled());
  expect(toggle).toBeChecked();
  expect(toggle).toBeEnabled();
});

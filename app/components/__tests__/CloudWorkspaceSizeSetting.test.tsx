import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { CloudWorkspaceSizeSetting } from "../CloudWorkspaceSizeSetting";

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
const capture = jest.fn();
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) => capture(...args),
}));
const save = jest.fn();
const useQuery = jest.fn();
jest.mock("convex/react", () => ({
  useQuery: (...args: unknown[]) => useQuery(...args),
  useMutation: () => save,
}));

beforeEach(() => {
  jest.clearAllMocks();
  HTMLElement.prototype.scrollIntoView = jest.fn();
  useQuery.mockReturnValue({ size: "standard" });
});

it.each([
  ["while the saved size loads", undefined],
  ["when signed out", null],
])("stays hidden %s", (_case, saved) => {
  useQuery.mockReturnValue(saved);
  const { container } = render(<CloudWorkspaceSizeSetting />);
  expect(container).toBeEmptyDOMElement();
  expect(capture).not.toHaveBeenCalled();
});

it("saves Performance and explains when it applies", async () => {
  let finish!: () => void;
  save.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
  render(<CloudWorkspaceSizeSetting />);
  const select = await screen.findByRole("combobox", {
    name: "Cloud workspace size",
  });
  expect(select).toHaveTextContent("Standard · 4 vCPU, 4 GB");
  expect(capture).toHaveBeenCalledWith("cloud_workspace_size_settings_viewed");
  fireEvent.keyDown(select, { key: "Enter" });
  fireEvent.click(
    await screen.findByRole("option", {
      name: "Performance · 4 vCPU, 8 GB",
    }),
  );
  expect(save).toHaveBeenCalledWith({ size: "performance" });
  // The choice is locked while it saves.
  expect(select).toBeDisabled();
  finish();
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
  expect(capture).toHaveBeenCalledWith("cloud_workspace_size_changed", {
    from_size: "standard",
    to_size: "performance",
  });
});

it("returns to the saved size when saving fails", async () => {
  save.mockRejectedValue(new Error("offline"));
  render(<CloudWorkspaceSizeSetting />);
  const select = await screen.findByRole("combobox", {
    name: "Cloud workspace size",
  });
  fireEvent.keyDown(select, { key: "Enter" });
  fireEvent.click(
    await screen.findByRole("option", { name: "Performance · 4 vCPU, 8 GB" }),
  );
  await waitFor(() => expect(toast.error).toHaveBeenCalled());
  await waitFor(() => expect(select).toBeEnabled());
  expect(select).toHaveTextContent("Standard · 4 vCPU, 4 GB");
  expect(capture).not.toHaveBeenCalledWith(
    "cloud_workspace_size_changed",
    expect.anything(),
  );
});

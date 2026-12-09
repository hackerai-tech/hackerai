import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { CloudWorkspaceSizeSetting } from "../CloudWorkspaceSizeSetting";

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
const capture = jest.fn();
const posthog = { capture };
jest.mock("posthog-js/react", () => ({ usePostHog: () => posthog }));
const save = jest.fn();
const useQuery = jest.fn();
jest.mock("convex/react", () => ({
  useQuery: (...args: unknown[]) => useQuery(...args),
  useMutation: () => save,
}));
const fetchMock = jest.fn();
const availability = (available: boolean) => ({
  ok: true,
  json: async () => ({ available }),
});

beforeEach(() => {
  jest.clearAllMocks();
  HTMLElement.prototype.scrollIntoView = jest.fn();
  global.fetch = fetchMock;
  useQuery.mockImplementation((_query, args) =>
    args === "skip" ? undefined : { size: "standard" },
  );
});

it("stays hidden and does not read the setting without the rollout", async () => {
  fetchMock.mockResolvedValue(availability(false));
  const { container } = render(<CloudWorkspaceSizeSetting />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(container).toBeEmptyDOMElement();
  expect(useQuery).not.toHaveBeenCalledWith(expect.anything(), {});
  expect(capture).not.toHaveBeenCalled();
});

it("saves Performance and explains when it applies", async () => {
  fetchMock.mockResolvedValue(availability(true));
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
  fetchMock.mockResolvedValue(availability(true));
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

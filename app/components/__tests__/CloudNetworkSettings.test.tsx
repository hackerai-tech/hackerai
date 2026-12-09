import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
} from "@testing-library/react";
import React from "react";
import { CloudNetworkSettings } from "../CloudNetworkSettings";
import { toast } from "sonner";
jest.mock("sonner", () => ({ toast: { success: jest.fn() } }));
const captureQueuedAuthenticatedEvent = jest.fn(() => true);
let permittedAnalyticsUserId: string | null = "user_1";
let identifiedAnalyticsUserId: string | null = "user_1";
const analyticsListeners = new Set<() => void>();
const notifyAnalyticsListeners = () => {
  analyticsListeners.forEach((listener) => listener());
};

jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: (
    ...args: Parameters<
      typeof import("@/lib/analytics/client").captureQueuedAuthenticatedEvent
    >
  ) => captureQueuedAuthenticatedEvent(...args),
  getPermittedAnalyticsUserId: () => permittedAnalyticsUserId,
  getIdentifiedAnalyticsUserId: () => identifiedAnalyticsUserId,
  subscribeAuthenticatedAnalytics: (listener: () => void) => {
    analyticsListeners.add(listener);
    return () => {
      analyticsListeners.delete(listener);
    };
  },
}));
const fetchMock = jest.fn();
const saved = {
  policy: { mode: "restricted", allow: ["api.example.test"] },
  revision: 2,
  status: "ready",
};
const response = (body: unknown, ok = true) => ({ ok, json: async () => body });
beforeEach(() => {
  jest.clearAllMocks();
  captureQueuedAuthenticatedEvent.mockReset();
  captureQueuedAuthenticatedEvent.mockReturnValue(true);
  permittedAnalyticsUserId = "user_1";
  identifiedAnalyticsUserId = "user_1";
  analyticsListeners.clear();
  fetchMock.mockReset();
  global.fetch = fetchMock;
  fetchMock.mockResolvedValue(response(saved));
});
afterEach(() => jest.useRealTimers());
it("captures cloud_network_settings_viewed via captureQueuedAuthenticatedEvent on mount", async () => {
  render(<CloudNetworkSettings />);
  await screen.findByLabelText("Allowed destinations");
  expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledTimes(1);
  expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "cloud_network_settings_viewed",
      dedupeKey: expect.any(String),
    }),
  );
});

it("retains the view event until analytics becomes permitted and captures once without leaking on unmount", async () => {
  permittedAnalyticsUserId = null;
  identifiedAnalyticsUserId = null;

  const first = render(<CloudNetworkSettings />);
  await screen.findByLabelText("Allowed destinations");
  expect(captureQueuedAuthenticatedEvent).not.toHaveBeenCalled();

  act(() => {
    permittedAnalyticsUserId = "user_1";
    notifyAnalyticsListeners();
  });

  expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledTimes(1);
  expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "cloud_network_settings_viewed",
      dedupeKey: expect.any(String),
    }),
  );

  // Subsequent readiness notifications (e.g. after PostHog identify completes) do not duplicate the view.
  act(() => {
    identifiedAnalyticsUserId = "user_1";
    notifyAnalyticsListeners();
  });
  expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledTimes(1);
  first.unmount();

  // Unmounting before analytics becomes permitted never emits a stale view.
  captureQueuedAuthenticatedEvent.mockClear();
  permittedAnalyticsUserId = null;
  identifiedAnalyticsUserId = null;
  const second = render(<CloudNetworkSettings />);
  await screen.findByLabelText("Allowed destinations");
  second.unmount();
  act(() => {
    permittedAnalyticsUserId = "user_1";
    notifyAnalyticsListeners();
  });
  expect(captureQueuedAuthenticatedEvent).not.toHaveBeenCalled();
});

it("uses a distinct view dedupe key per mount and keeps it stable across retries", async () => {
  captureQueuedAuthenticatedEvent.mockReturnValueOnce(false);
  const first = render(<CloudNetworkSettings />);
  await screen.findByLabelText("Allowed destinations");
  act(() => {
    identifiedAnalyticsUserId = "user_1:identified";
    notifyAnalyticsListeners();
  });
  expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledTimes(2);
  const [firstAttempt, retry] = captureQueuedAuthenticatedEvent.mock
    .calls as unknown as [{ dedupeKey: string }][];
  expect(retry[0].dedupeKey).toBe(firstAttempt[0].dedupeKey);
  first.unmount();

  // A fresh module instance (another page load or tab) must not reuse the
  // earlier key, which would collapse both views into one PostHog UUID.
  let FreshCloudNetworkSettings!: typeof CloudNetworkSettings;
  jest.isolateModules(() => {
    // Share the renderer's React so hooks work in the fresh module registry.
    jest.doMock("react", () => React);
    FreshCloudNetworkSettings = (
      require("../CloudNetworkSettings") as typeof import("../CloudNetworkSettings")
    ).CloudNetworkSettings;
  });
  render(<FreshCloudNetworkSettings />);
  await screen.findByLabelText("Allowed destinations");
  const calls = captureQueuedAuthenticatedEvent.mock.calls as unknown as [
    { dedupeKey: string },
  ][];
  expect(calls).toHaveLength(3);
  expect(calls[2][0].dedupeKey).not.toBe(firstAttempt[0].dedupeKey);
});

it("loads and edits the workspace allowlist and only reports applied after server verification", async () => {
  render(<CloudNetworkSettings />);
  const field = await screen.findByLabelText("Allowed destinations");
  expect(
    screen.queryByRole("button", { name: "Reload settings" }),
  ).not.toBeInTheDocument();
  fireEvent.change(field, {
    target: { value: "api.example.test\n*.another.test" },
  });
  let finishSave!: (value: ReturnType<typeof response>) => void;
  fetchMock.mockReturnValueOnce(
    new Promise((resolve) => {
      finishSave = resolve;
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
  expect(toast.success).not.toHaveBeenCalled();
  finishSave(response({ ...saved, revision: 3 }));
  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith("Network settings updated."),
  );
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
    expectedRevision: 2,
    policy: {
      mode: "restricted",
      allow: ["*.another.test", "api.example.test"],
    },
  });
});
it("retains a failed save message and requires a fresh revision before retry", async () => {
  render(<CloudNetworkSettings />);
  const field = await screen.findByLabelText("Allowed destinations");
  fireEvent.change(field, { target: { value: "changed.example.test" } });
  fetchMock.mockResolvedValueOnce(
    response({ error: "Update could not be verified" }, false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "could not be verified",
  );
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  fetchMock.mockResolvedValueOnce(
    response({ ...saved, revision: 3, status: "failed" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Reload settings" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled(),
  );
  expect(toast.success).not.toHaveBeenCalled();
});

it("shows readable network validation without submitting invalid input", async () => {
  render(<CloudNetworkSettings />);
  const field = await screen.findByLabelText("Allowed destinations");
  fireEvent.change(field, { target: { value: "bad host" } });
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Use a valid hostname",
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  expect(
    screen.queryByRole("button", { name: "Reload settings" }),
  ).not.toBeInTheDocument();
});

it("refreshes a running update and uses its completed revision on the next save", async () => {
  jest.useFakeTimers();
  fetchMock.mockResolvedValueOnce(response({ ...saved, status: "applying" }));
  render(<CloudNetworkSettings />);
  expect(await screen.findByLabelText("Allowed destinations")).toBeDisabled();
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Reload settings" }),
  ).not.toBeInTheDocument();
  fetchMock.mockResolvedValueOnce(response({ ...saved, revision: 3 }));
  await act(() => jest.advanceTimersByTimeAsync(3_000));
  expect(screen.getByLabelText("Allowed destinations")).toBeEnabled();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  const completedReads = fetchMock.mock.calls.length;
  await act(() => jest.advanceTimersByTimeAsync(6_000));
  expect(fetchMock).toHaveBeenCalledTimes(completedReads);
  fireEvent.change(screen.getByLabelText("Allowed destinations"), {
    target: { value: "changed.example.test" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
  expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body).expectedRevision).toBe(
    3,
  );
});

it("shows recovery after a failed status refresh and resumes polling after reload", async () => {
  jest.useFakeTimers();
  fetchMock.mockResolvedValueOnce(response({ ...saved, status: "applying" }));
  render(<CloudNetworkSettings />);
  await screen.findByLabelText("Allowed destinations");
  fetchMock.mockRejectedValueOnce(new Error("Disconnected"));
  await act(() => jest.advanceTimersByTimeAsync(3_000));
  expect(screen.getByRole("alert")).toHaveTextContent("Could not refresh");
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  fetchMock.mockResolvedValueOnce(response({ ...saved, status: "applying" }));
  fireEvent.click(screen.getByRole("button", { name: "Reload settings" }));
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent(
      "update is in progress",
    ),
  );
  await act(() => jest.advanceTimersByTimeAsync(3_000));
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Reload settings" }),
  ).not.toBeInTheDocument();
});

it("stops refreshing an abandoned update and offers a manual retry", async () => {
  jest.useFakeTimers();
  fetchMock.mockResolvedValue(response({ ...saved, status: "applying" }));
  render(<CloudNetworkSettings />);
  await screen.findByLabelText("Allowed destinations");
  await act(() => jest.advanceTimersByTimeAsync(120_000));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "taking longer than expected",
  );
  expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Reload settings" })).toBeEnabled();
  fireEvent.change(screen.getByLabelText("Allowed destinations"), {
    target: { value: "bad host" },
  });
  expect(
    screen.getAllByRole("alert").map((alert) => alert.textContent),
  ).toEqual([
    expect.stringContaining("taking longer than expected"),
    expect.stringContaining("Use a valid hostname"),
  ]);
  expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Allowed destinations"), {
    target: { value: "api.example.test" },
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "taking longer than expected",
  );
  expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  const completedReads = fetchMock.mock.calls.length;
  await act(() => jest.advanceTimersByTimeAsync(6_000));
  expect(fetchMock).toHaveBeenCalledTimes(completedReads);
});

it("requires reload after losing a save response before retrying", async () => {
  render(<CloudNetworkSettings />);
  const field = await screen.findByLabelText("Allowed destinations");
  fireEvent.change(field, { target: { value: "changed.example.test" } });
  fetchMock.mockRejectedValueOnce(new Error("Disconnected"));
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByRole("alert");
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  fetchMock.mockResolvedValueOnce(response({ ...saved, revision: 4 }));
  fireEvent.click(screen.getByRole("button", { name: "Reload settings" }));
  await waitFor(() =>
    expect(screen.getByLabelText("Allowed destinations")).toBeEnabled(),
  );
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  fireEvent.change(field, { target: { value: "changed.example.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
  expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body).expectedRevision).toBe(
    4,
  );
});

it("cancels a pending refresh when the settings panel closes", async () => {
  jest.useFakeTimers();
  fetchMock.mockResolvedValueOnce(response({ ...saved, status: "applying" }));
  const { unmount } = render(<CloudNetworkSettings />);
  await screen.findByLabelText("Allowed destinations");
  fetchMock.mockReturnValueOnce(new Promise(() => {}));
  await act(() => jest.advanceTimersByTimeAsync(3_000));
  const signal = fetchMock.mock.calls.at(-1)[1].signal;
  unmount();
  expect(signal.aborted).toBe(true);
  const completedReads = fetchMock.mock.calls.length;
  await act(() => jest.advanceTimersByTimeAsync(120_000));
  expect(fetchMock).toHaveBeenCalledTimes(completedReads);
});

it("hides Save changes until the effective policy changes and hides it on revert", async () => {
  fetchMock.mockResolvedValueOnce(
    response({
      ...saved,
      policy: {
        mode: "restricted",
        allow: ["api.example.test", "other.example.test"],
      },
    }),
  );
  render(<CloudNetworkSettings />);
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  const field = await screen.findByLabelText("Allowed destinations");
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  fireEvent.change(field, {
    target: {
      value: " OTHER.example.test  \napi.example.test\napi.example.test\n\n",
    },
  });
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  fireEvent.change(field, { target: { value: "new.example.test" } });
  expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
  fireEvent.change(field, {
    target: { value: "api.example.test\nother.example.test" },
  });
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("can retry an unchanged failed policy and hides Retry after success", async () => {
  fetchMock.mockResolvedValueOnce(response({ ...saved, status: "failed" }));
  render(<CloudNetworkSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
    policy: saved.policy,
    expectedRevision: 2,
  });
  expect(
    screen.queryByRole("button", { name: "Retry" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
});

it("disables saving an empty restricted policy and clears validation when corrected", async () => {
  render(<CloudNetworkSettings />);
  const field = await screen.findByLabelText("Allowed destinations");
  fireEvent.change(field, { target: { value: "   " } });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Add an allowed destination",
  );
  expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  fireEvent.change(field, { target: { value: "valid.example.test" } });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
});

it("requires Save changes for mode switches and hides it when the mode is reverted", async () => {
  HTMLElement.prototype.scrollIntoView = jest.fn();
  fetchMock.mockResolvedValueOnce(
    response({ ...saved, policy: { mode: "unrestricted", allow: [] } }),
  );
  render(<CloudNetworkSettings />);
  const select = screen.getByRole("combobox", { name: "Access" });
  await waitFor(() => expect(select).toBeEnabled());
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  fireEvent.keyDown(select, { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: "No internet" }));
  expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(select, { key: "Enter" });
  fireEvent.click(
    await screen.findByRole("option", { name: "Internet access", exact: true }),
  );
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
  fireEvent.keyDown(select, { key: "Enter" });
  fireEvent.click(
    await screen.findByRole("option", { name: "Allowed destinations only" }),
  );
  expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Allowed destinations"), {
    target: { value: "api.example.test" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
  expect(
    screen.queryByRole("button", { name: "Save changes" }),
  ).not.toBeInTheDocument();
});

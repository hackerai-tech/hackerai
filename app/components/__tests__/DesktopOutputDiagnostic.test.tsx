import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DesktopOutputDiagnostic } from "../DesktopOutputDiagnostic";

const mockGlobal = jest.fn();
const mockTauri = jest.fn();
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => mockGlobal(),
}));
jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: () => mockTauri(),
}));

const connection = {
  isDesktop: true,
  connectionId: "connected",
  environmentId: "here",
  osInfo: { platform: "win32" },
  capabilities: { files: true },
};
const state = {
  desktopBridgeStatus: "connected",
  desktopEnvironmentId: "here",
  localConnections: [connection],
};
const proof = {
  id: "b".repeat(24),
  notice:
    "[Full output (132000 chars) saved to: .hackerai/terminal_full_output/sample.txt]",
  sha256: "a".repeat(64),
  lines: 3000,
  bytes: 132000,
};
const originalFetch = global.fetch;
const request = jest.fn();
const response = (data: object, status = 200) => ({
  ok: status === 200,
  status,
  json: async () => data,
});
const bodies = () =>
  request.mock.calls.map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  mockGlobal.mockReturnValue(state);
  mockTauri.mockReturnValue(true);
  request.mockReset();
  global.fetch = request;
});
afterEach(() => {
  global.fetch = originalFetch;
});

it("stays hidden outside this connected Windows Desktop and when enrollment is absent", async () => {
  mockTauri.mockReturnValue(false);
  const { rerender, container } = render(<DesktopOutputDiagnostic />);
  mockTauri.mockReturnValue(true);
  for (const patch of [
    { desktopBridgeStatus: "connecting" },
    { desktopEnvironmentId: "other" },
    { localConnections: [connection, connection] },
    { localConnections: [{ ...connection, osInfo: { platform: "linux" } }] },
    { localConnections: [{ ...connection, capabilities: { files: false } }] },
  ]) {
    mockGlobal.mockReturnValue({ ...state, ...patch });
    rerender(<DesktopOutputDiagnostic />);
  }
  expect(request).not.toHaveBeenCalled();
  mockGlobal.mockReturnValue(state);
  request.mockResolvedValueOnce(response({}, 204));
  rerender(<DesktopOutputDiagnostic />);
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  expect(container).toBeEmptyDOMElement();
});

it("runs once, then requires a separate read after remount to claim verification", async () => {
  let complete!: (value: unknown) => void;
  request
    .mockResolvedValueOnce(response({ previous: null }))
    .mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    )
    .mockResolvedValueOnce(response({ previous: proof.id }))
    .mockResolvedValueOnce(response(proof));
  const { unmount } = render(<DesktopOutputDiagnostic />);
  const run = await screen.findByRole("button", { name: "Run check" });
  fireEvent.click(run);
  expect(run).toBeDisabled();
  fireEvent.click(run);
  expect(bodies()).toEqual([
    { action: "status", connectionId: "connected" },
    { action: "run", connectionId: "connected" },
  ]);
  complete(response(proof));
  expect(await screen.findByText("Saved and read back")).toBeVisible();
  expect(screen.getByText(proof.notice)).toBeVisible();
  expect(screen.getByText(proof.sha256)).toBeVisible();
  unmount();
  mockGlobal.mockReturnValue({
    ...state,
    localConnections: [{ ...connection, connectionId: "new" }],
  });
  render(<DesktopOutputDiagnostic />);
  expect(await screen.findByText("Previous run")).toBeVisible();
  expect(screen.queryByText("Verified")).not.toBeInTheDocument();
  expect(screen.queryByText(proof.sha256)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Verify saved file" }));
  expect(await screen.findByText("Verified")).toBeVisible();
  expect(bodies().slice(2)).toEqual([
    { connectionId: "new", action: "status" },
    { connectionId: "new", action: "verify", id: proof.id },
  ]);
});

it("clears a stale success on failed verification and recovers without rewriting", async () => {
  request
    .mockResolvedValueOnce(response({ previous: proof.id }))
    .mockResolvedValueOnce(response(proof))
    .mockResolvedValueOnce(response({ ...proof, id: "c".repeat(24) }))
    .mockResolvedValueOnce(response(proof));
  render(<DesktopOutputDiagnostic />);
  const verify = await screen.findByRole("button", {
    name: "Verify saved file",
  });
  fireEvent.click(verify);
  expect(await screen.findByText("Verified")).toBeVisible();
  fireEvent.click(verify);
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByText("Verified")).not.toBeInTheDocument();
  expect(screen.queryByText(proof.sha256)).not.toBeInTheDocument();
  fireEvent.click(verify);
  expect(await screen.findByText("Verified")).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(bodies().some((b) => b.action === "run")).toBe(false);
});

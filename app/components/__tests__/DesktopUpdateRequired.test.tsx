import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

type DownloadEvent =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

const mockInvoke = jest.fn<(command: string) => Promise<unknown>>();
const mockDownloadAndInstall =
  jest.fn<(onEvent: (event: DownloadEvent) => void) => Promise<void>>();
const mockCheck = jest.fn<() => Promise<unknown>>();
const mockRelaunch = jest.fn<() => Promise<void>>();
const mockOpenUrl = jest.fn<(url: string) => Promise<void>>();
const mockCapture = jest.fn();

jest.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string) => mockInvoke(command),
}));
jest.mock("@tauri-apps/plugin-updater", () => ({
  check: () => mockCheck(),
}));
jest.mock("@tauri-apps/plugin-process", () => ({
  relaunch: () => mockRelaunch(),
}));
jest.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (url: string) => mockOpenUrl(url),
}));
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
}));

const { DesktopUpdateRequired } =
  require("../DesktopUpdateRequired") as typeof import("../DesktopUpdateRequired");
const { DESKTOP_UPDATE_URL } =
  require("@/app/hooks/useTauri") as typeof import("@/app/hooks/useTauri");

function nativeVersion(version: unknown) {
  mockInvoke.mockImplementation(async (command) => {
    if (command === "plugin:app|version") return version;
    throw new Error(`unexpected ${command}`);
  });
}

const stages = () =>
  mockCapture.mock.calls.map(
    ([, properties]) => (properties as { stage: string }).stage,
  );

describe("DesktopUpdateRequired", () => {
  beforeEach(() => {
    window.__TAURI_INTERNALS__ = {};
    mockInvoke.mockReset();
    mockCheck.mockReset();
    mockDownloadAndInstall.mockReset();
    mockRelaunch.mockReset().mockResolvedValue(undefined);
    mockOpenUrl.mockReset().mockResolvedValue(undefined);
    mockCapture.mockReset();
    mockCheck.mockResolvedValue({
      downloadAndInstall: mockDownloadAndInstall,
    });
  });

  afterEach(() => {
    delete window.__TAURI_INTERNALS__;
  });

  it("stays out of the browser", async () => {
    delete window.__TAURI_INTERNALS__;
    render(<DesktopUpdateRequired />);
    await Promise.resolve();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it.each(["0.0.82", "0.0.105", "0.0.0"])(
    "leaves native build %s alone",
    async (version) => {
      nativeVersion(version);
      render(<DesktopUpdateRequired />);
      await waitFor(() => expect(mockInvoke).toHaveBeenCalled());
      await Promise.resolve();
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    },
  );

  it("never blocks when the version can't be read", async () => {
    mockInvoke.mockRejectedValue(new Error("not allowed"));
    render(<DesktopUpdateRequired />);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("blocks an old build and installs the update in place", async () => {
    nativeVersion("0.0.75");
    mockDownloadAndInstall.mockImplementation(async (onEvent) => {
      onEvent({ event: "Started", data: { contentLength: 200 } });
      onEvent({ event: "Progress", data: { chunkLength: 100 } });
      onEvent({ event: "Finished" });
    });
    render(<DesktopUpdateRequired />);

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("This version (0.0.75)");
    // With no cancel button, focus must still land inside the dialog.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Update and restart" }),
      ).toHaveFocus(),
    );
    // Escape must not dismiss the requirement.
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Update and restart" }));
    await waitFor(() => expect(mockRelaunch).toHaveBeenCalledTimes(1));
    expect(mockDownloadAndInstall).toHaveBeenCalledTimes(1);
    expect(stages()).toEqual(["shown", "install_started"]);
  });

  it("offers a retry and the installer when no update is found", async () => {
    nativeVersion("0.0.60");
    mockCheck.mockResolvedValueOnce(null);
    render(<DesktopUpdateRequired />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Update and restart" }),
    );

    expect(
      await screen.findByText(/The update didn't finish/),
    ).toBeInTheDocument();
    expect(mockRelaunch).not.toHaveBeenCalled();
    expect(stages()).toEqual(["shown", "install_started", "no_update_found"]);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(mockRelaunch).toHaveBeenCalledTimes(1));
  });

  it("reports a failed download without restarting", async () => {
    nativeVersion("0.0.81");
    mockDownloadAndInstall.mockRejectedValue(new Error("signature"));
    render(<DesktopUpdateRequired />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Update and restart" }),
    );

    expect(
      await screen.findByText(/The update didn't finish/),
    ).toBeInTheDocument();
    expect(mockRelaunch).not.toHaveBeenCalled();
    expect(stages()).toContain("install_failed");
  });

  it("keeps focus on the update button while it runs", async () => {
    nativeVersion("0.0.81");
    let finishDownload: () => void = () => undefined;
    mockDownloadAndInstall.mockImplementation(
      () => new Promise<void>((resolve) => (finishDownload = resolve)),
    );
    render(<DesktopUpdateRequired />);
    const button = await screen.findByRole("button", {
      name: "Update and restart",
    });
    await waitFor(() => expect(button).toHaveFocus());

    fireEvent.click(button);
    const busy = await screen.findByRole("button", { name: "Downloading…" });
    expect(busy).toHaveAttribute("aria-disabled", "true");
    expect(busy).toHaveFocus();
    fireEvent.click(busy);
    expect(mockCheck).toHaveBeenCalledTimes(1);

    finishDownload();
    await waitFor(() => expect(mockRelaunch).toHaveBeenCalledTimes(1));
  });

  it("asks for a manual restart when the update installed but relaunch failed", async () => {
    nativeVersion("0.0.81");
    mockDownloadAndInstall.mockResolvedValue(undefined);
    mockRelaunch.mockRejectedValue(new Error("restart"));
    render(<DesktopUpdateRequired />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Update and restart" }),
    );

    expect(
      await screen.findByText(/Quit HackerAI and open it again/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Update and restart|Try again/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Download installer" }),
    ).toHaveFocus();
    expect(stages()).toContain("restart_failed");
  });

  it("opens the installer download in the system browser", async () => {
    nativeVersion("0.0.81");
    render(<DesktopUpdateRequired />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Download installer" }),
    );
    await waitFor(() =>
      expect(mockOpenUrl).toHaveBeenCalledWith(DESKTOP_UPDATE_URL),
    );
    expect(stages()).toContain("manual_download");
  });

  it("shows the address instead of navigating the app when the browser won't open", async () => {
    nativeVersion("0.0.81");
    mockOpenUrl.mockRejectedValue(new Error("no browser"));
    const startingUrl = window.location.href;
    render(<DesktopUpdateRequired />);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Use HackerAI in your browser instead",
      }),
    );

    expect(
      await screen.findByText("https://hackerai.co", { exact: true }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Couldn't open your browser/)).toBeInTheDocument();
    expect(window.location.href).toBe(startingUrl);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });
});

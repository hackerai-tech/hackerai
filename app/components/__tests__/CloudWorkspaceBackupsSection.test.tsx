import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CloudWorkspaceBackupsSection } from "../CloudWorkspaceBackupsSection";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";

jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(() => true),
}));

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("../CloudWorkspaceRegionChoice", () => ({
  CloudWorkspaceRegionChoice: ({ manage }: { manage?: boolean }) => (
    <div data-testid="workspace-switcher-mock">
      Workspace switcher {manage ? "manage" : "error"}
    </div>
  ),
}));

const mockFetch = jest.fn();

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe("CloudWorkspaceBackupsSection", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  test("renders nothing when the backups rollout flag is disabled", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ enabled: false }));
    const { container } = render(<CloudWorkspaceBackupsSection />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(container.firstChild).toBeNull();
  });

  test("shows retention and capture disclosure before enabling automatic backups", async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse({
          enabled: true,
          writesPaused: false,
          config: { enabled: false, disclosureVersion: 1, updatedAtMs: 0 },
          currentWorkspaceRegion: "us-east-1",
          currentWorkspaceUnavailable: false,
          lastSuccessfulBackupAtMs: null,
          backups: [],
          restore: null,
          limits: { maxPerWorkspace: 3, retentionDays: 30 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          config: { enabled: true, disclosureVersion: 1, updatedAtMs: 123 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          enabled: true,
          writesPaused: false,
          config: { enabled: true, disclosureVersion: 1, updatedAtMs: 123 },
          currentWorkspaceRegion: "us-east-1",
          currentWorkspaceUnavailable: false,
          lastSuccessfulBackupAtMs: null,
          backups: [],
          restore: null,
          limits: { maxPerWorkspace: 3, retentionDays: 30 },
        }),
      );

    render(<CloudWorkspaceBackupsSection />);

    const enableBtn = await screen.findByRole("button", {
      name: "Enable backups",
    });
    fireEvent.click(enableBtn);

    expect(
      await screen.findByText(/Enable automatic Cloud workspace backups\?/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /RAM, running processes, and open terminal sessions are not captured/i,
      ),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Enable automatic backups" }),
    );

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        "/api/sandbox/backups",
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ enabled: true, disclosureAccepted: true }),
        }),
      ),
    );
  });

  test("confirms restore as a separate copy, tracks exposure, and offers explicit switch once verified", async () => {
    const now = Date.parse("2026-12-30T15:00:00.000Z");
    const backup = {
      backupId: "wsb_11111111111111111111111111111111",
      region: "us-east-1",
      utcDay: "2026-12-30",
      createdAtMs: now - 3_600_000,
      verifiedAtMs: now - 3_600_000,
      expiresAtMs: now + 30 * 86_400_000,
      sourceWorkspaceShortId: "a1b2c3",
      matchesCurrentWorkspace: true,
    };
    const restoreToken = "77777777-7777-4777-8777-777777777777";

    mockFetch
      .mockResolvedValueOnce(
        jsonResponse({
          enabled: true,
          writesPaused: false,
          config: { enabled: true, disclosureVersion: 1, updatedAtMs: now },
          currentWorkspaceRegion: "us-east-1",
          currentWorkspaceUnavailable: false,
          lastSuccessfulBackupAtMs: backup.verifiedAtMs,
          backups: [backup],
          restore: null,
          limits: { maxPerWorkspace: 3, retentionDays: 30 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          restore: {
            token: restoreToken,
            backupId: backup.backupId,
            region: "us-east-1",
            status: "verified",
            startedAtMs: now,
            updatedAtMs: now + 5000,
            restoredWorkspaceId: "sbx-restored-999999",
            restoredWorkspaceShortId: "999999",
            restoredAtMs: now + 5000,
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          enabled: true,
          writesPaused: false,
          config: { enabled: true, disclosureVersion: 1, updatedAtMs: now },
          currentWorkspaceRegion: "us-east-1",
          currentWorkspaceUnavailable: false,
          lastSuccessfulBackupAtMs: backup.verifiedAtMs,
          backups: [backup],
          restore: {
            token: restoreToken,
            backupId: backup.backupId,
            region: "us-east-1",
            status: "verified",
            startedAtMs: now,
            updatedAtMs: now + 5000,
            restoredWorkspaceId: "sbx-restored-999999",
            restoredWorkspaceShortId: "999999",
            restoredAtMs: now + 5000,
          },
          limits: { maxPerWorkspace: 3, retentionDays: 30 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          status: "selected",
          workspaceId: "sbx-restored-999999",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          enabled: true,
          writesPaused: false,
          config: { enabled: true, disclosureVersion: 1, updatedAtMs: now },
          currentWorkspaceRegion: "us-east-1",
          currentWorkspaceUnavailable: false,
          lastSuccessfulBackupAtMs: backup.verifiedAtMs,
          backups: [backup],
          restore: {
            token: restoreToken,
            backupId: backup.backupId,
            region: "us-east-1",
            status: "verified",
            startedAtMs: now,
            updatedAtMs: now + 8000,
            restoredWorkspaceId: "sbx-restored-999999",
            restoredWorkspaceShortId: "999999",
            restoredAtMs: now + 5000,
            switchedAtMs: now + 8000,
          },
          limits: { maxPerWorkspace: 3, retentionDays: 30 },
        }),
      );

    render(<CloudWorkspaceBackupsSection />);

    const restoreBtn = await screen.findByRole("button", {
      name: /Restore as a new workspace/i,
    });
    expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "cloud_workspace_backup_restore_exposed",
      }),
    );

    fireEvent.click(restoreBtn);
    expect(
      await screen.findByText(/RAM and running processes are not restored/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Your original workspace stays untouched and selectable/i,
      ),
    ).toBeInTheDocument();

    const dialogButtons = screen.getAllByRole("button", {
      name: /Restore as a new workspace/i,
    });
    fireEvent.click(dialogButtons[dialogButtons.length - 1]);

    const switchBtn = await screen.findByRole("button", {
      name: "Switch to restored workspace",
    });
    fireEvent.click(switchBtn);

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        "/api/sandbox/backups/switch",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ token: restoreToken }),
        }),
      ),
    );
  });

  test("keeps backup visible and shows holding copy notice when delete returns 409", async () => {
    const now = Date.parse("2026-12-30T15:00:00.000Z");
    const backup = {
      backupId: "wsb_11111111111111111111111111111111",
      region: "eu-central-1",
      utcDay: "2026-12-30",
      createdAtMs: now - 3_600_000,
      verifiedAtMs: now - 3_600_000,
      expiresAtMs: now + 30 * 86_400_000,
      sourceWorkspaceShortId: "a1b2c3",
      matchesCurrentWorkspace: true,
    };
    const heldErrorMessage =
      "This backup cannot be deleted while restored workspace copy xyz987 (Europe) still exists. Delete that copy first, then try again.";

    mockFetch
      .mockResolvedValueOnce(
        jsonResponse({
          enabled: true,
          writesPaused: false,
          config: { enabled: true, disclosureVersion: 1, updatedAtMs: now },
          currentWorkspaceRegion: "eu-central-1",
          currentWorkspaceUnavailable: false,
          lastSuccessfulBackupAtMs: backup.verifiedAtMs,
          backups: [backup],
          restore: null,
          limits: { maxPerWorkspace: 3, retentionDays: 30 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: heldErrorMessage,
            code: "backup_in_use",
            holdingWorkspaces: [{ shortId: "xyz987", region: "eu-central-1" }],
          },
          409,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          enabled: true,
          writesPaused: false,
          config: { enabled: true, disclosureVersion: 1, updatedAtMs: now },
          currentWorkspaceRegion: "eu-central-1",
          currentWorkspaceUnavailable: false,
          lastSuccessfulBackupAtMs: backup.verifiedAtMs,
          backups: [
            {
              ...backup,
              retainedByRestoredCopy: true,
              holdingWorkspaceShortIds: ["xyz987"],
            },
          ],
          restore: null,
          limits: { maxPerWorkspace: 3, retentionDays: 30 },
        }),
      );

    render(<CloudWorkspaceBackupsSection />);

    expect(
      await screen.findByText(/backups used by a restored workspace copy/i),
    ).toBeInTheDocument();

    const deleteTrigger = screen.getByRole("button", {
      name: /Delete backup from/i,
    });
    fireEvent.click(deleteTrigger);

    const confirmBtn = await screen.findByRole("button", { name: "Delete" });
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        `/api/sandbox/backups?backupId=${encodeURIComponent(backup.backupId)}`,
        { method: "DELETE" },
      ),
    );
    expect(await screen.findByTestId("cloud-backups-notice")).toHaveTextContent(
      /restored workspace copy xyz987 \(Europe\)/i,
    );
    expect(await screen.findByTestId("cloud-backups-list")).toBeInTheDocument();
    expect(
      screen.getByText(/used by restored copy xyz987/i),
    ).toBeInTheDocument();
  });

  test("allows retrying restore when a persisted restoring state is older than the stale threshold", async () => {
    const now = Date.now();
    const backup = {
      backupId: "wsb_22222222222222222222222222222222",
      region: "us-east-1",
      utcDay: "2026-12-30",
      createdAtMs: now - 3_600_000,
      verifiedAtMs: now - 3_600_000,
      expiresAtMs: now + 30 * 86_400_000,
      sourceWorkspaceShortId: "a1b2c3",
      matchesCurrentWorkspace: true,
    };

    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        enabled: true,
        writesPaused: false,
        config: { enabled: true, disclosureVersion: 1, updatedAtMs: now },
        currentWorkspaceRegion: "us-east-1",
        currentWorkspaceUnavailable: false,
        lastSuccessfulBackupAtMs: backup.verifiedAtMs,
        backups: [backup],
        restore: {
          token: "99999999-9999-4999-8999-999999999999",
          backupId: backup.backupId,
          region: "us-east-1",
          status: "restoring",
          startedAtMs: now - 10 * 60_000,
          updatedAtMs: now - 10 * 60_000,
        },
        limits: { maxPerWorkspace: 3, retentionDays: 30 },
      }),
    );

    render(<CloudWorkspaceBackupsSection />);

    const restoreBtn = await screen.findByRole("button", {
      name: /Restore as a new workspace/i,
    });
    expect(restoreBtn).toBeEnabled();
    expect(
      screen.getByText(/The previous restore did not finish/i),
    ).toBeInTheDocument();
  });
});

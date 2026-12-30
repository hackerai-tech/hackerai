import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useCloudTaskNetwork } from "@/app/hooks/useCloudTaskNetwork";
import { CloudTaskNetworkSelector } from "../CloudTaskNetworkSelector";
import { CloudTaskNetworkApprovalPrompt } from "../CloudTaskNetworkApprovalPrompt";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";

jest.mock("@/app/contexts/sidebar-selectors", () => ({
  useGlobalStateCoreCompat: jest.fn(),
}));

jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(),
}));

function Harness({
  chatId = "chat-ui-1",
  isGenerating = false,
  hasMessages = false,
}: {
  chatId?: string;
  isGenerating?: boolean;
  hasMessages?: boolean;
}) {
  const controller = useCloudTaskNetwork({
    chatId,
    chatMode: "agent",
    isGenerating,
    hasMessages,
  });
  return (
    <div>
      <CloudTaskNetworkApprovalPrompt controller={controller} />
      <CloudTaskNetworkSelector controller={controller} />
    </div>
  );
}

describe("CloudTaskNetworkSelector & CloudTaskNetworkApprovalPrompt (HAC-361)", () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = fetchMock as unknown as typeof fetch;
    (useGlobalStateCoreCompat as jest.Mock).mockReturnValue({
      subscription: "pro",
      sandboxPreference: "e2b",
    });
  });

  test("stays hidden for non-Cloud Desktop or free users", () => {
    (useGlobalStateCoreCompat as jest.Mock).mockReturnValue({
      subscription: "pro",
      sandboxPreference: "local",
    });
    const { container } = render(<Harness />);
    expect(container.textContent).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("shows effective scope, lets user pick Offline or Restricted destinations, and emits deduplicated exposure", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && url === "/api/agent/task-network") {
        const parsed = JSON.parse(String(init.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            taskKey: "tn_111111111111111111111111",
            policy: parsed.policy,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          enabled: true,
          workspacePolicy: { mode: "unrestricted", allowCount: 0 },
          allowedModes: [
            "workspace_default",
            "internet",
            "restricted",
            "offline",
            "ask_before_connecting",
          ],
          cappedByWorkspace: false,
          cappedByManagedEgress: false,
          limitationsCopy:
            "Hostnames filter HTTP (80) and TLS (443) via Host/SNI.",
          taskPolicy: {
            policy: { mode: "workspace_default", allow: [] },
            locked: false,
            verified: false,
            explicitSelection: false,
            approvedDestinations: [],
            deniedDestinations: [],
            taskKey: "tn_111111111111111111111111",
            helpfulnessSampled: false,
          },
          pendingApproval: null,
        }),
      };
    });

    render(<Harness />);
    const trigger = await screen.findByTestId("cloud-task-network-trigger");
    expect(trigger).toHaveTextContent(/Network: Internet/i);

    await waitFor(() => {
      expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledWith(
        expect.objectContaining({ event: "cloud_task_network_exposed" }),
      );
    });

    await user.click(trigger);
    expect(
      screen.getByTestId("cloud-task-network-scope-summary"),
    ).toHaveTextContent(/Shared workspace default/i);

    // Choose Offline mode.
    await user.click(screen.getByTestId("cloud-task-network-option-offline"));
    await waitFor(() => {
      expect(trigger).toHaveTextContent(/Isolated · Offline/i);
    });

    // Reopen and configure Restricted mode with a destination.
    await user.click(trigger);
    await user.click(
      screen.getByTestId("cloud-task-network-option-restricted"),
    );
    const input = screen.getByPlaceholderText("api.example.com");
    await user.type(input, "docs.example.com");
    await user.click(screen.getByTestId("cloud-task-network-apply-restricted"));

    await waitFor(() => {
      expect(trigger).toHaveTextContent(/Isolated · Restricted \(1\)/i);
    });
  });

  test("renders Ask before connecting approval prompt with destination and reason and submits explicit decision", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (
        url === "/api/agent/task-network/decision" &&
        init?.method === "POST"
      ) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            requestId: "req-ask-1",
            status: "approved",
            destination: "staging.example.com",
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          enabled: true,
          workspacePolicy: { mode: "unrestricted", allowCount: 0 },
          allowedModes: [
            "workspace_default",
            "internet",
            "restricted",
            "offline",
            "ask_before_connecting",
          ],
          cappedByWorkspace: false,
          cappedByManagedEgress: false,
          limitationsCopy:
            "Hostnames filter HTTP (80) and TLS (443) via Host/SNI.",
          taskPolicy: {
            policy: { mode: "ask_before_connecting", allow: [] },
            locked: true,
            verified: true,
            explicitSelection: true,
            approvedDestinations: [],
            deniedDestinations: [],
            taskKey: "tn_222222222222222222222222",
            helpfulnessSampled: false,
          },
          pendingApproval: {
            requestId: "req-ask-1",
            chatId: "chat-ui-ask",
            destination: "staging.example.com",
            destinationKind: "hostname",
            reason: "Fetch authorized OpenAPI specification",
            status: "pending",
            createdAtMs: Date.now() - 2_000,
            expiresAtMs: Date.now() + 300_000,
          },
        }),
      };
    });

    render(<Harness chatId="chat-ui-ask" isGenerating hasMessages />);

    expect(
      await screen.findByTestId("cloud-task-network-approval-prompt"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("cloud-task-network-approval-destination"),
    ).toHaveTextContent("staging.example.com");
    expect(
      screen.getByTestId("cloud-task-network-approval-reason"),
    ).toHaveTextContent("Fetch authorized OpenAPI specification");

    await user.click(screen.getByTestId("cloud-task-network-approve-button"));

    await waitFor(() => {
      expect(
        screen.queryByTestId("cloud-task-network-approval-prompt"),
      ).not.toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/agent/task-network/decision",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          chatId: "chat-ui-ask",
          requestId: "req-ask-1",
          decision: "approve",
        }),
      }),
    );
  });
});

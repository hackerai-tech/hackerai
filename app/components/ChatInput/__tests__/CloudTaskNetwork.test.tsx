import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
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
    const popover = screen.getByTestId("cloud-task-network-popover");
    expect(popover.className).toContain(
      "max-h-(--radix-popover-content-available-height)",
    );
    expect(popover.className).toContain(
      "max-w-(--radix-popover-content-available-width)",
    );
    expect(popover.className).toContain("overflow-y-auto");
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

  test("keeps approval polling recoverable after a transient HTTP 503 failure", async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      fetchMock.mockImplementation(async () => {
        calls += 1;
        if (calls === 2) {
          return {
            ok: false,
            status: 503,
            json: async () => ({ error: "unavailable" }),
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
              taskKey: "tn_503503503503503503503503",
              helpfulnessSampled: false,
            },
            pendingApproval:
              calls >= 3
                ? {
                    requestId: "req-recovered",
                    chatId: "chat-poll-503",
                    destination: "recovered.example.com",
                    destinationKind: "hostname",
                    reason: "Fetch after transient 503",
                    status: "pending",
                    createdAtMs: Date.now(),
                    expiresAtMs: Date.now() + 300_000,
                  }
                : null,
          }),
        };
      });

      render(<Harness chatId="chat-poll-503" isGenerating hasMessages />);

      // Initial load succeeds.
      await waitFor(() => {
        expect(
          screen.getByTestId("cloud-task-network-trigger"),
        ).toBeInTheDocument();
      });
      expect(calls).toBe(1);

      // First poll hits transient 503; polling must stay enabled with backoff (8s).
      await act(async () => {
        jest.advanceTimersByTime(4_000);
      });
      await waitFor(() => {
        expect(calls).toBe(2);
      });

      // Next poll runs after 8s backoff and recovers with the pending approval.
      await act(async () => {
        jest.advanceTimersByTime(8_000);
      });
      expect(
        await screen.findByTestId("cloud-task-network-approval-prompt"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("cloud-task-network-approval-destination"),
      ).toHaveTextContent("recovered.example.com");
      expect(calls).toBeGreaterThanOrEqual(3);
    } finally {
      jest.useRealTimers();
    }
  });

  test("re-enables approval buttons after a failed decision POST triggers refresh", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (
        url === "/api/agent/task-network/decision" &&
        init?.method === "POST"
      ) {
        return {
          ok: false,
          status: 503,
          json: async () => ({ error: "Temporary outage" }),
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
            taskKey: "tn_dddddddddddddddddddddddd",
            helpfulnessSampled: false,
          },
          pendingApproval: {
            requestId: "req-retry-1",
            chatId: "chat-retry-dec",
            destination: "retry.example.com",
            destinationKind: "hostname",
            reason: "Verify retryable decision button",
            status: "pending",
            createdAtMs: Date.now() - 1_000,
            expiresAtMs: Date.now() + 300_000,
          },
        }),
      };
    });

    render(<Harness chatId="chat-retry-dec" isGenerating hasMessages />);

    const approveBtn = await screen.findByTestId(
      "cloud-task-network-approve-button",
    );
    const denyBtn = screen.getByTestId("cloud-task-network-deny-button");
    await user.click(approveBtn);

    await waitFor(() => {
      expect(approveBtn).not.toBeDisabled();
      expect(denyBtn).not.toBeDisabled();
    });
  });

  test("retries transient HTTP 503 on initial load and surfaces pending approval once recovered", async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      fetchMock.mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          return {
            ok: false,
            status: 503,
            json: async () => ({ error: "unavailable" }),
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
              taskKey: "tn_503init503init503init50",
              helpfulnessSampled: false,
            },
            pendingApproval: {
              requestId: "req-init-recovered",
              chatId: "chat-init-503",
              destination: "init-recovered.example.com",
              destinationKind: "hostname",
              reason: "Recover initial load after 503",
              status: "pending",
              createdAtMs: Date.now(),
              expiresAtMs: Date.now() + 300_000,
            },
          }),
        };
      });

      render(<Harness chatId="chat-init-503" isGenerating hasMessages />);

      // Let the initial 503 fetch settle and commit transientLoadError state.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(calls).toBe(1);
      expect(
        screen.queryByTestId("cloud-task-network-trigger"),
      ).not.toBeInTheDocument();

      // Advance past initial 8s backoff retry -> recovers selector + pending prompt.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(8_000);
      });
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(
        screen.getByTestId("cloud-task-network-approval-prompt"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("cloud-task-network-approval-destination"),
      ).toHaveTextContent("init-recovered.example.com");
    } finally {
      jest.useRealTimers();
    }
  });

  test("retries transient 503 after switching from a loaded chat A to chat B", async () => {
    jest.useFakeTimers();
    try {
      let chatBCalls = 0;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes("chatId=chat-switch-b")) {
          chatBCalls += 1;
          if (chatBCalls === 1) {
            return {
              ok: false,
              status: 503,
              json: async () => ({ error: "unavailable" }),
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
                taskKey: "tn_bbbbbbbbbbbbbbbbbbbb2222",
                helpfulnessSampled: false,
              },
              pendingApproval: {
                requestId: "req-switch-b",
                chatId: "chat-switch-b",
                destination: "switch-b.example.com",
                destinationKind: "hostname",
                reason: "Recover chat B after switch 503",
                status: "pending",
                createdAtMs: Date.now(),
                expiresAtMs: Date.now() + 300_000,
              },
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
              policy: { mode: "offline", allow: [] },
              locked: true,
              verified: true,
              explicitSelection: true,
              approvedDestinations: [],
              deniedDestinations: [],
              taskKey: "tn_aaaaaaaaaaaaaaaaaaaa1111",
              helpfulnessSampled: false,
            },
            pendingApproval: null,
          }),
        };
      });

      const { rerender } = render(
        <Harness chatId="chat-switch-a" isGenerating={false} hasMessages />,
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(
        screen.getByTestId("cloud-task-network-trigger"),
      ).toHaveTextContent(/Isolated · Offline/i);

      // Switch to chat B whose first GET returns 503.
      rerender(<Harness chatId="chat-switch-b" isGenerating hasMessages />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(chatBCalls).toBe(1);

      // Backoff retry recovers chat B's Ask policy and pending approval.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(8_000);
      });
      expect(chatBCalls).toBeGreaterThanOrEqual(2);
      expect(
        screen.getByTestId("cloud-task-network-approval-destination"),
      ).toHaveTextContent("switch-b.example.com");
    } finally {
      jest.useRealTimers();
    }
  });

  test("ignores stale chat A responses after switching to chat B", async () => {
    let resolveChatA: ((value: unknown) => void) | undefined;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes("chatId=chat-a")) {
        return new Promise((resolve) => {
          resolveChatA = resolve;
        });
      }
      return Promise.resolve({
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
            taskKey: "tn_bbbbbbbbbbbbbbbbbbbbbbbb",
            helpfulnessSampled: false,
          },
          pendingApproval: {
            requestId: "req-chat-b",
            chatId: "chat-b",
            destination: "chat-b.example.com",
            destinationKind: "hostname",
            reason: "Chat B check",
            status: "pending",
            createdAtMs: Date.now(),
            expiresAtMs: Date.now() + 300_000,
          },
        }),
      });
    });

    const { rerender } = render(
      <Harness chatId="chat-a" isGenerating hasMessages />,
    );
    rerender(<Harness chatId="chat-b" isGenerating hasMessages />);

    expect(
      await screen.findByTestId("cloud-task-network-approval-destination"),
    ).toHaveTextContent("chat-b.example.com");

    // Resolve the older chat-a Offline response AFTER chat-b has loaded.
    resolveChatA?.({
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
          policy: { mode: "offline", allow: [] },
          locked: true,
          verified: true,
          explicitSelection: true,
          approvedDestinations: [],
          deniedDestinations: [],
          taskKey: "tn_aaaaaaaaaaaaaaaaaaaaaaaa",
          helpfulnessSampled: false,
        },
        pendingApproval: null,
      }),
    });

    await new Promise((r) => setTimeout(r, 25));
    expect(
      screen.getByTestId("cloud-task-network-approval-destination"),
    ).toHaveTextContent("chat-b.example.com");
    expect(screen.getByTestId("cloud-task-network-trigger")).toHaveTextContent(
      /Isolated · Ask/i,
    );
  });
});

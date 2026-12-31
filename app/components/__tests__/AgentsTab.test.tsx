import { render, screen } from "@testing-library/react";
import { AgentsTab } from "../AgentsTab";

let mockAgentSteeringEnabled = false;
let mockSubscription = "pro";
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    queueBehavior: "queue",
    setQueueBehavior: jest.fn(),
    agentSteeringEnabled: mockAgentSteeringEnabled,
    subscription: mockSubscription,
    sandboxPreference: "e2b",
    setSandboxPreference: jest.fn(),
  }),
}));
jest.mock("../CloudNetworkSettings", () => ({
  CloudNetworkSettings: () => null,
}));
jest.mock("../CloudSandboxHealth", () => ({
  CloudSandboxHealthSettings: () => null,
}));
jest.mock("../CloudWorkspaceSizeSetting", () => ({
  CloudWorkspaceSizeSetting: () => null,
}));
jest.mock("../FindingAutoCheckSetting", () => ({
  FindingAutoCheckSetting: () => <div>Automatic checks</div>,
}));
jest.mock("../SandboxSelector", () => ({ SandboxSelector: () => null }));
jest.mock("../AgentPermissionSelector", () => ({
  AgentPermissionSelector: () => null,
}));
jest.mock("../AgentInputNotificationSetting", () => ({
  AgentInputNotificationSetting: () => null,
}));
jest.mock("../KeepAwakeSetting", () => ({ KeepAwakeSetting: () => null }));
jest.mock("../DesktopManualResumeSetting", () => ({
  DesktopManualResumeSetting: () => null,
}));

it.each([
  {
    steering: false,
    name: "Queue Messages",
    description: /sending a message while Agent is streaming/,
  },
  {
    steering: true,
    name: "Follow-up Messages",
    description: /Steering adds your message before its next step/,
  },
])(
  "names the queue choice by its visible heading (steering: $steering)",
  ({ steering, name, description }) => {
    mockAgentSteeringEnabled = steering;
    render(<AgentsTab />);
    const select = screen.getByRole("combobox", { name });
    expect(select).toHaveAccessibleDescription(description);
    expect(select).toHaveTextContent("Queue after current message");
  },
);

it.each([
  ["pro", 1],
  ["free", 0],
])("offers automatic finding checks to %s users: %i", (subscription, count) => {
  mockSubscription = subscription;
  try {
    render(<AgentsTab />);
    expect(screen.queryAllByText("Automatic checks")).toHaveLength(count);
  } finally {
    mockSubscription = "pro";
  }
});

// Runs the real workspace guard against a fake store so the persisted-record
// validation, not a canned guard result, decides each refusal below.
import { Sandbox } from "@e2b/code-interpreter";
import { accessCloudWorkspaceFiles } from "../cloud-workspace-files";
import {
  workspaceRequest,
  type WorkspaceAccessProgress,
} from "../workspace-files";
import { CloudWorkspaceUnavailableError } from "@/lib/ai/tools/utils/cloud-workspace-guard";

jest.mock("@e2b/code-interpreter", () => ({
  Sandbox: { list: jest.fn(), getInfo: jest.fn(), connect: jest.fn() },
}));
jest.mock("e2b", () => ({ NotFoundError: class extends Error {} }));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(),
}));
const mockGet = jest.fn();
const mockEval = jest.fn();
jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => ({ get: mockGet, eval: mockEval }),
}));

const list = () => workspaceRequest.parse({ chatId: "chat", action: "list" });
const refusal = async (progress: WorkspaceAccessProgress) => {
  const error = await accessCloudWorkspaceFiles(
    "owner",
    "us-east-1",
    list(),
    progress,
  ).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(CloudWorkspaceUnavailableError);
  return error;
};
let warn: jest.SpyInstance;
beforeEach(() => {
  jest.resetAllMocks();
  warn = jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

it.each([
  [
    "recovery",
    {
      operatorId: "operator",
      sandboxId: "recovery-sandbox",
      region: "us-east-1",
      startedAt: "2026-12-01T00:00:00.000Z",
      previous: null,
    },
  ],
  ["provisioning", { step: "creating", region: "us-east-1" }],
  ["cleanup", {}],
  ["deleted", {}],
] as const)(
  "names the validated %s phase that refuses access before any provider or fence call",
  async (phase, fields) => {
    mockGet.mockResolvedValue({ version: 1, phase, token: "t", ...fields });
    const progress: WorkspaceAccessProgress = {};
    const error = await refusal(progress);
    expect(
      CloudWorkspaceUnavailableError.getCleanupClaimFailureReason(error),
    ).toBe("unknown");
    expect(progress).toEqual({ step: "lookup", recoveryWorkspacePhase: phase });
    expect(Sandbox.list).not.toHaveBeenCalled();
    expect(Sandbox.getInfo).not.toHaveBeenCalled();
    expect(Sandbox.connect).not.toHaveBeenCalled();
    expect(mockEval).not.toHaveBeenCalled();
    // The production signature: no separate guard warning on this path.
    expect(warn).not.toHaveBeenCalled();
  },
);

it("does not name a phase from a record that fails validation", async () => {
  mockGet.mockResolvedValue({ version: 1, phase: "cleanup" });
  const progress: WorkspaceAccessProgress = {};
  const error = await refusal(progress);
  expect(
    CloudWorkspaceUnavailableError.getCleanupClaimFailureReason(error),
  ).toBe("state_unavailable");
  expect(progress).toEqual({ step: "lookup" });
  expect(Sandbox.getInfo).not.toHaveBeenCalled();
});

it("does not name a phase when the availability fence refuses", async () => {
  mockGet.mockResolvedValue({
    version: 1,
    phase: "e2b",
    token: "t",
    sourceId: "source",
    destinationId: "sandbox",
    region: "us-east-1",
  });
  jest.mocked(Sandbox.getInfo).mockResolvedValue({
    sandboxId: "sandbox",
    state: "running",
    metadata: { userID: "owner", template: "terminal-agent-sandbox" },
  } as never);
  mockEval.mockResolvedValue(0);
  const progress: WorkspaceAccessProgress = {};
  const error = await refusal(progress);
  expect(
    CloudWorkspaceUnavailableError.getCleanupClaimFailureReason(error),
  ).toBe("unknown");
  expect(progress).toEqual({ step: "fence" });
  expect(Sandbox.connect).not.toHaveBeenCalled();
});

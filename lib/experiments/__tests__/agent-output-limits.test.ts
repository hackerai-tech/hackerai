jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
  phLogger: { event: jest.fn() },
}));

import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import {
  createRunToolOutputLimits,
  CURRENT_TOOL_OUTPUT_LIMITS,
  LARGER_TOOL_OUTPUT_LIMITS,
} from "../agent-output-limits";

const decide = jest.mocked(getPostHogBooleanFlagDecisionForUser);
const event = jest.mocked(phLogger.event);
const create = () =>
  createRunToolOutputLimits({
    userId: "user-1",
    chatId: "chat-1",
    triggerRunId: "run-1",
    subscription: "pro",
  });

beforeEach(() => jest.clearAllMocks());

it.each([
  [true, LARGER_TOOL_OUTPUT_LIMITS, "larger"],
  [false, CURRENT_TOOL_OUTPUT_LIMITS, "current"],
])(
  "assignment %s fixes the run's limits and counts each surface once",
  async (assigned, limits, variant) => {
    decide.mockResolvedValueOnce(assigned).mockResolvedValue(!assigned);
    const run = create();

    // A flag change during the run must not change its later tool calls.
    expect(await run.resolve()).toEqual(limits);
    expect(await run.resolve()).toEqual(limits);
    run.recordLargeOutput("terminal");
    run.recordLargeOutput("terminal");
    run.recordLargeOutput("file_read");

    expect(event.mock.calls.map(([, fields]) => fields)).toEqual([
      expect.objectContaining({ surface: "terminal", variant }),
      expect.objectContaining({ surface: "file_read", variant }),
    ]);
  },
);

it.each([
  ["unavailable", () => decide.mockResolvedValue(null)],
  ["failing", () => decide.mockRejectedValue(new Error("down"))],
])(
  "a %s decision keeps current limits and is not counted",
  async (_l, arrange) => {
    arrange();
    const run = create();

    expect(await run.resolve()).toEqual(CURRENT_TOOL_OUTPUT_LIMITS);
    run.recordLargeOutput("terminal");
    expect(event).not.toHaveBeenCalled();
  },
);

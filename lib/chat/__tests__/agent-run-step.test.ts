import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { createAgentRunStepReporter, getAgentRunStep } from "../agent-run-step";

describe("getAgentRunStep", () => {
  it("prefers the model's own note over the generic label", () => {
    expect(
      getAgentRunStep("run_terminal_cmd", {
        command: "dig example.test",
        brief: " Checking DNS for 3 hosts. ",
      }),
    ).toBe("Checking DNS for 3 hosts");
    expect(getAgentRunStep("run_terminal_cmd", { command: "id" })).toBe(
      "Running a command",
    );
    expect(getAgentRunStep("web_search", { brief: "  " })).toBe(
      "Searching the web",
    );
  });

  it("keeps the current step for calls that do not start new work", () => {
    expect(getAgentRunStep("todo_write", { todos: [] })).toBeUndefined();
    expect(
      getAgentRunStep("interact_terminal_session", { action: "wait" }),
    ).toBeUndefined();
  });
});

describe("createAgentRunStepReporter", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const setup = () => {
    const controller = new AbortController();
    const sent: Array<string | undefined> = [];
    const outcomes: Array<"recorded" | "stale" | Error> = [];
    const onError = jest.fn();
    const reporter = createAgentRunStepReporter({
      send: async (step) => {
        sent.push(step);
        const outcome = outcomes.shift() ?? "recorded";
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
      signal: controller.signal,
      onError,
      minIntervalMs: 5_000,
    });
    return { controller, sent, outcomes, onError, reporter };
  };

  it("sends only the newest step when several start close together", async () => {
    const { reporter, sent } = setup();
    reporter.report("one");
    await jest.advanceTimersByTimeAsync(0);
    reporter.report("two");
    reporter.report("three");
    await jest.advanceTimersByTimeAsync(4_999);
    expect(sent).toEqual(["one"]);
    await jest.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(["one", "three"]);
    reporter.report("three");
    await jest.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual(["one", "three"]);
  });

  it("retries a report the chat was not ready for", async () => {
    const { reporter, sent, outcomes } = setup();
    outcomes.push("stale");
    reporter.start();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([undefined, undefined]);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(2);
  });

  it("gives up on a step that keeps failing and resumes with the next one", async () => {
    const { reporter, sent, outcomes, onError } = setup();
    outcomes.push(new Error("a"), new Error("b"), new Error("c"));
    reporter.report("one");
    await jest.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual(["one", "one", "one"]);
    expect(onError).toHaveBeenCalledTimes(3);
    reporter.report("two");
    await jest.advanceTimersByTimeAsync(0);
    expect(sent.at(-1)).toBe("two");
  });

  it.each(["stop", "abort"] as const)(
    "sends nothing after %s",
    async (ending) => {
      const { controller, reporter, sent } = setup();
      reporter.report("one");
      await jest.advanceTimersByTimeAsync(0);
      reporter.report("two");
      if (ending === "stop") reporter.stop();
      else controller.abort();
      reporter.report("three");
      await jest.advanceTimersByTimeAsync(60_000);
      expect(sent).toEqual(["one"]);
    },
  );
});

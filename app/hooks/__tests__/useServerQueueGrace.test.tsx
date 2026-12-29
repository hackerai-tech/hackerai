import { act, renderHook } from "@testing-library/react";
import type { QueuedMessage } from "@/types/chat";
import { useServerQueueGrace } from "../useServerQueueGrace";

type Props = Parameters<typeof useServerQueueGrace>[0];

const stored: QueuedMessage = {
  id: "queued-1",
  text: "next",
  timestamp: 1,
  onServer: true,
};
const idle: Props = {
  chatId: "chat-1",
  enabled: true,
  head: stored,
  turnActive: false,
  lastRequest: null,
  activeRunId: undefined,
  activeRunHasApprovalSession: false,
  finishReason: "stop",
  continuesByItself: false,
};
const agentRequest = () => ({ chatId: "chat-1", mode: "agent" });
const running = (approvals: boolean, id = "run-1"): Partial<Props> => ({
  turnActive: true,
  activeRunId: id,
  activeRunHasApprovalSession: approvals,
  finishReason: undefined,
});

/** Shows each step in turn, then the chat once it is idle. */
const afterTurns = (steps: Partial<Props>[], end: Partial<Props> = {}) => {
  const hook = renderHook((props: Props) => useServerQueueGrace(props), {
    initialProps: { ...idle, ...steps[0] },
  });
  for (const step of steps.slice(1)) hook.rerender({ ...idle, ...step });
  hook.rerender({ ...idle, lastRequest: steps.at(-1)?.lastRequest, ...end });
  return hook;
};

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const expectServerGrace = (hook: { result: { current: boolean } }) => {
  expect(hook.result.current).toBe(true);
  act(() => jest.advanceTimersByTime(9_900));
  expect(hook.result.current).toBe(true);
  act(() => jest.advanceTimersByTime(200));
  expect(hook.result.current).toBe(false);
};

it("sends at once after a run that needed this browser's approvals", () => {
  expect(afterTurns([running(true)]).result.current).toBe(false);
});

it("sends at once after an Ask response", () => {
  const lastRequest = { chatId: "chat-1", mode: "ask" };
  expect(afterTurns([{ turnActive: true, lastRequest }]).result.current).toBe(
    false,
  );
});

it("gives the server 10 seconds after a run it can follow", () => {
  expectServerGrace(afterTurns([running(false)]));
});

it.each<[string, Partial<Props>[], Partial<Props>]>([
  [
    "the Agent continues by itself",
    [running(true)],
    { continuesByItself: true },
  ],
  [
    "an approval run did not end normally",
    [running(true)],
    { finishReason: "length" },
  ],
  [
    "a later run needed no approvals",
    [running(true), {}, running(false, "run-2")],
    {},
  ],
  [
    "another device's run followed an Ask response",
    [
      { turnActive: true, lastRequest: { chatId: "chat-1", mode: "ask" } },
      {},
      running(false),
    ],
    {},
  ],
  [
    "the page never saw the run it just sent",
    [running(true), {}, { turnActive: true, lastRequest: agentRequest() }],
    {},
  ],
  [
    "the approval run was in another chat",
    [{ ...running(true), chatId: "chat-2" }],
    {},
  ],
])("still waits for the server when %s", (_case, steps, end) => {
  expectServerGrace(afterTurns(steps, end));
});

it("does not wait again for a message stored long after the run", () => {
  const hook = afterTurns([running(false)], { head: undefined });
  act(() => jest.advanceTimersByTime(60_000));
  hook.rerender(idle);
  act(() => jest.advanceTimersByTime(0));
  expect(hook.result.current).toBe(false);
});

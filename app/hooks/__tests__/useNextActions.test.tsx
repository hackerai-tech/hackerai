import { act, renderHook } from "@testing-library/react";
import { useNextActions } from "../useNextActions";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";

jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(() => true),
}));
const batch = {
  batchId: "batch",
  messageId: "answer",
  mode: "ask",
  suggestions: ["Explain the missing evidence.", "Summarize the uncertainty."],
};
const generationCalls = () =>
  jest.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST");
const response = () => ({ ok: true, status: 200, json: async () => batch });
const conflict = (reason?: string) =>
  ({
    ok: false,
    status: 409,
    headers: { get: () => reason ?? null },
  }) as unknown as Response;
const deletions = () =>
  jest.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "DELETE");
const settledEvents = () =>
  jest
    .mocked(captureQueuedAuthenticatedEvent)
    .mock.calls.map(([event]) => event)
    .filter((event) => event.event === "contextual_next_actions_settled");
let input = "";
let attachments = false;
const setInput = jest.fn((value: string) => {
  input = value;
});
const base = () => ({
  userId: "u",
  chatId: "chat",
  chatMode: "ask" as "ask" | "agent",
  completedTurn: { chatId: "chat", messageId: "answer" },
  interruptedTurn: null as { chatId: string } | null,
  latestMessageId: "answer",
  status: "ready",
  blocked: false,
  suspended: false,
  input,
  getInput: () => input,
  setInput,
  hasAttachments: () => attachments,
});
async function settle() {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(500);
  });
}
beforeEach(() => {
  jest.useFakeTimers();
  sessionStorage.clear();
  input = "";
  attachments = false;
  jest.clearAllMocks();
  global.fetch = jest.fn().mockResolvedValue(response());
});
afterEach(() => jest.useRealTimers());

test("readiness records scheduled-to-result time once and remains separate from exposure", async () => {
  let resolve!: (value: ReturnType<typeof response>) => void;
  jest.mocked(fetch).mockReturnValue(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const { result } = renderHook(() => useNextActions(base()));
  await settle();
  await act(async () => {
    await jest.advanceTimersByTimeAsync(1200);
    resolve(response());
  });
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties).toEqual({
    definition_version: 1,
    timing_version: 1,
    delivery_version: 1,
    http_attempts: 1,
    retry_count: 0,
    http_status: 200,
    attempt_id: expect.any(String),
    chat_id: "chat",
    message_id: "answer",
    mode: "ask",
    presentation: "inline_composer",
    request_kind: "generate",
    outcome: "ready",
    elapsed_ms: 1700,
    typed_before_settle: false,
    draft_nonempty_at_settle: false,
    page_visible: true,
    batch_id: "batch",
    suggestion_count: 2,
  });
  expect(result.current.batch).toEqual(batch);
  await act(async () => jest.advanceTimersByTimeAsync(20_000));
  expect(settledEvents()).toHaveLength(1);
});

test.each([false, true])(
  "readiness remembers typing even after clearing=%s and never writes the draft",
  async (cleared) => {
    let resolve!: (value: ReturnType<typeof response>) => void;
    jest.mocked(fetch).mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const { result, rerender } = renderHook((props) => useNextActions(props), {
      initialProps: base(),
    });
    await settle();
    // The textarea callback observes even type+erase inside one React batch.
    act(() => {
      input = "Independent draft";
      result.current.recordTyping();
      if (cleared) input = "";
    });
    rerender(base());
    await act(async () => resolve(response()));
    expect(settledEvents()[0].properties).toMatchObject({
      outcome: "ready",
      typed_before_settle: true,
      draft_nonempty_at_settle: !cleared,
    });
    expect(setInput).not.toHaveBeenCalled();
    expect(JSON.stringify(settledEvents())).not.toMatch(
      /Independent draft|missing evidence/,
    );
    if (!cleared) {
      expect(result.current.batch).toBeNull();
      input = "";
      rerender(base());
    }
    expect(result.current.batch).toEqual(batch);
    expect(settledEvents()).toHaveLength(1);
  },
);

test("restoration has its own request kind and never claims a new generation", async () => {
  renderHook(() =>
    useNextActions({
      ...base(),
      completedTurn: null,
      latestMessageIsAssistant: true,
    }),
  );
  await settle();
  expect(settledEvents()[0].properties).toMatchObject({
    request_kind: "restore",
    outcome: "ready",
  });
});

test("an attachment during a sent retry settles the same source hidden, then restores it", async () => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce({ ok: false, status: 409 } as Response);
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  // Attachment state can change before React commits the next render.
  attachments = true;
  await act(async () => jest.advanceTimersByTimeAsync(1000));
  expect(generationCalls()).toHaveLength(2);
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties).toMatchObject({
    outcome: "ready",
    http_attempts: 2,
  });
  act(() => {
    expect(result.current.accept(0, "keyboard")).toBe(false);
  });
  rerender({ ...base(), suspended: true });
  expect(result.current.batch).toBeNull();
  attachments = false;
  rerender({ ...base(), suspended: false });
  expect(result.current.batch).toEqual(batch);
  expect(setInput).not.toHaveBeenCalled();
  await act(async () => jest.advanceTimersByTimeAsync(20_000));
  expect(generationCalls()).toHaveLength(2);
  expect(deletions()).toHaveLength(0);
});

test("temporary suspension hides the same batch without consumption and blocks hidden acceptance", async () => {
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  expect(result.current.batch).toEqual(batch);
  const exposedEvents = () =>
    jest
      .mocked(captureQueuedAuthenticatedEvent)
      .mock.calls.filter(
        ([event]) => event.event === "contextual_next_actions_exposed",
      );
  rerender({ ...base(), suspended: true });
  expect(result.current.batch).toBeNull();
  act(() => {
    result.current.exposed();
    expect(result.current.accept(0, "keyboard")).toBe(false);
  });
  expect(exposedEvents()).toHaveLength(0);
  await act(async () => jest.advanceTimersByTimeAsync(20_000));
  rerender({ ...base(), suspended: false });
  expect(result.current.batch).toEqual(batch);
  expect(generationCalls()).toHaveLength(1);
  expect(deletions()).toHaveLength(0);
  expect(setInput).not.toHaveBeenCalled();
  act(() => {
    expect(result.current.accept(0, "keyboard")).toBe(true);
  });
  expect(input).toBe(batch.suggestions[0]);
});

test("suspension before the first send defers it and later sends exactly one request", async () => {
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  // Suspended while the delayed request is scheduled but not yet sent.
  rerender({ ...base(), suspended: true });
  await settle();
  await act(async () => jest.advanceTimersByTimeAsync(20_000));
  expect(fetch).not.toHaveBeenCalled();
  expect(settledEvents()).toHaveLength(0);
  rerender({ ...base(), suspended: false });
  await settle();
  expect(generationCalls()).toHaveLength(1);
  expect(result.current.batch).toEqual(batch);
  rerender({ ...base(), suspended: true });
  rerender({ ...base(), suspended: false });
  await settle();
  expect(generationCalls()).toHaveLength(1);
  expect(deletions()).toHaveLength(0);
});

test("a sent request settles hidden during suspension and appears when it clears", async () => {
  let resolve!: (value: Response) => void;
  jest
    .mocked(fetch)
    .mockReturnValueOnce(new Promise<Response>((done) => (resolve = done)));
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  expect(generationCalls()).toHaveLength(1);
  rerender({ ...base(), suspended: true });
  await act(async () => {
    resolve(response() as unknown as Response);
  });
  expect(result.current.batch).toBeNull();
  expect(settledEvents()[0].properties).toMatchObject({ outcome: "ready" });
  rerender({ ...base(), suspended: false });
  expect(result.current.batch).toEqual(batch);
  expect(generationCalls()).toHaveLength(1);
  expect(deletions()).toHaveLength(0);
});

test("dismissal stays dismissed across suspension, while hard blockers still revoke", async () => {
  const dismissed = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  act(() => dismissed.result.current.dismiss());
  dismissed.rerender({ ...base(), suspended: true });
  dismissed.rerender({ ...base(), suspended: false });
  await settle();
  expect(dismissed.result.current.batch).toBeNull();
  expect(generationCalls()).toHaveLength(1);
  expect(deletions()).toHaveLength(1);
  dismissed.unmount();
  sessionStorage.clear();
  const revoked = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  expect(revoked.result.current.batch).toEqual(batch);
  revoked.rerender({ ...base(), blocked: true });
  revoked.rerender({ ...base(), blocked: false });
  await settle();
  expect(revoked.result.current.batch).toBeNull();
  expect(generationCalls()).toHaveLength(2);
  expect(deletions()).toHaveLength(2);
});

test.each(["empty", "failed", "timeout"])(
  "reports %s independently of a ready batch",
  async (outcome) => {
    if (outcome === "empty")
      jest.mocked(fetch).mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ suggestions: [] }),
      } as Response);
    if (outcome === "failed")
      jest
        .mocked(fetch)
        .mockRejectedValue(new Error("synthetic network failure"));
    if (outcome === "timeout")
      jest.mocked(fetch).mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useNextActions(base()));
    await settle();
    if (outcome === "timeout")
      await act(async () => jest.advanceTimersByTimeAsync(18_000));
    expect(settledEvents()).toHaveLength(1);
    expect(settledEvents()[0].properties).toMatchObject({
      request_kind: "generate",
      outcome,
    });
    expect(settledEvents()[0].properties).not.toHaveProperty("batch_id");
    if (outcome !== "empty")
      expect(settledEvents()[0].properties).toMatchObject({
        failure_phase: outcome === "timeout" ? "deadline" : "network",
        http_attempts: 1,
        retry_count: 0,
      });
    expect(result.current.batch).toBeNull();
  },
);

test("navigation reports the source attempt without inspecting the destination draft", async () => {
  jest.mocked(fetch).mockReturnValue(new Promise(() => {}));
  const { rerender } = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  input = "Destination draft";
  rerender({ ...base(), chatId: "other", latestMessageId: "other-answer" });
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties).toMatchObject({
    chat_id: "chat",
    message_id: "answer",
    outcome: "aborted",
    typed_before_settle: false,
  });
  expect(settledEvents()[0].properties).not.toHaveProperty(
    "draft_nonempty_at_settle",
  );
});

test("a telemetry enqueue failure cannot suppress a valid suggestion", async () => {
  jest.mocked(captureQueuedAuthenticatedEvent).mockImplementationOnce(() => {
    throw new Error("telemetry unavailable");
  });
  const { result } = renderHook(() => useNextActions(base()));
  await settle();
  expect(result.current.batch).toEqual(batch);
  expect(setInput).not.toHaveBeenCalled();
});

test("acceptance creates an editable draft; exposure, submission and finish are separate and content-free", async () => {
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  expect(result.current.batch?.suggestions).toHaveLength(2);
  expect(
    jest
      .mocked(captureQueuedAuthenticatedEvent)
      .mock.calls.map(([event]) => event.event),
  ).toEqual(["contextual_next_actions_settled"]);
  act(() => result.current.exposed());
  act(() => {
    expect(result.current.accept(0, "keyboard")).toBe(true);
  });
  expect(input).toBe(batch.suggestions[0]);
  expect(generationCalls()).toHaveLength(1); // Acceptance never invokes chat/Agent.
  expect(result.current.batch).toBeNull();
  input += " In plain language.";
  rerender({ ...base(), input, chatMode: "agent" });
  expect(input).toBe(`${batch.suggestions[0]} In plain language.`);
  let finish!: (submitted: boolean) => void;
  act(() => {
    finish = result.current.prepareSubmission();
    finish(false);
  });
  expect(
    jest
      .mocked(captureQueuedAuthenticatedEvent)
      .mock.calls.map(([event]) => event.event),
  ).not.toContain("contextual_next_actions_submitted");
  act(() => {
    finish = result.current.prepareSubmission();
    input = "";
    finish(true);
  });
  rerender({
    ...base(),
    input: "",
    completedTurn: { chatId: "chat", messageId: "followup" },
    latestMessageId: "followup",
  });
  const events = jest
    .mocked(captureQueuedAuthenticatedEvent)
    .mock.calls.map(([event]) => event);
  expect(events.map((event) => event.event)).toEqual(
    expect.arrayContaining([
      "contextual_next_actions_exposed",
      "contextual_next_actions_accepted",
      "contextual_next_actions_submitted",
      "contextual_next_actions_followup_finished",
    ]),
  );
  expect(
    events.find((event) => event.event.endsWith("_submitted"))?.properties
      ?.edited,
  ).toBe(true);
  expect(JSON.stringify(events)).not.toContain(batch.suggestions[0]);
});

test.each(["typing", "attachment", "navigation", "new turn", "error"])(
  "late response cannot revive suggestions after %s",
  async (change) => {
    let resolve!: (value: ReturnType<typeof response>) => void;
    jest.mocked(fetch).mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const { result, rerender } = renderHook((props) => useNextActions(props), {
      initialProps: base(),
    });
    await settle();
    if (change === "typing") {
      input = "my draft";
    }
    if (change === "attachment") attachments = true;
    rerender({
      ...base(),
      ...(change === "navigation" ? { chatId: "other" } : {}),
      ...(change === "new turn"
        ? { status: "submitted", latestMessageId: "new-user" }
        : {}),
      ...(change === "error" ? { status: "error" } : {}),
      blocked: attachments,
    });
    await act(async () => {
      resolve(response());
    });
    expect(result.current.batch).toBeNull();
    expect(setInput).not.toHaveBeenCalled();
  },
);

test("dismissal survives remount, and existing drafts/attachments prevent generation and acceptance", async () => {
  const first = renderHook(() => useNextActions(base()));
  await settle();
  act(() => first.result.current.dismiss());
  first.unmount();
  const second = renderHook(() => useNextActions(base()));
  await settle();
  expect(second.result.current.batch).toBeNull();
  expect(generationCalls()).toHaveLength(1);
  second.unmount();
  sessionStorage.clear();
  input = "saved draft";
  const third = renderHook(() => useNextActions(base()));
  await settle();
  expect(generationCalls()).toHaveLength(1);
  third.unmount();
  sessionStorage.clear();
  input = "";
  const fourth = renderHook(() => useNextActions(base()));
  await settle();
  const deletionsBefore = deletions().length;
  attachments = true; // synchronous race before React rerenders
  act(() => {
    expect(fourth.result.current.accept(0, "pointer")).toBe(false);
  });
  expect(setInput).not.toHaveBeenCalled();
  // The refused acceptance keeps the batch for when the attachment is removed.
  expect(deletions()).toHaveLength(deletionsBefore);
  attachments = false;
  fourth.rerender();
  expect(fourth.result.current.batch).toEqual(batch);
  expect(generationCalls()).toHaveLength(2);
});

test("persistence lag retries are bounded and failures stay silent", async () => {
  jest.mocked(fetch).mockResolvedValue({ ok: false, status: 409 } as Response);
  const { result } = renderHook(() => useNextActions(base()));
  await act(async () => {
    await jest.advanceTimersByTimeAsync(20_000);
  });
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(result.current.batch).toBeNull();
  expect(setInput).not.toHaveBeenCalled();
});

test("exhausted completion conflicts are counted as one failed delivery, not four model calls", async () => {
  jest.mocked(fetch).mockResolvedValue({
    ok: false,
    status: 409,
    headers: { get: () => "source_active" },
  } as unknown as Response);
  const { result } = renderHook(() => useNextActions(base()));
  await act(async () => jest.advanceTimersByTimeAsync(4_000));
  expect(generationCalls()).toHaveLength(4);
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties).toMatchObject({
    outcome: "failed",
    request_kind: "generate",
    elapsed_ms: 3500,
    delivery_version: 1,
    http_attempts: 4,
    retry_count: 3,
    http_status: 409,
    server_reason: "source_active",
    failure_phase: "http",
  });
  expect(result.current.batch).toBeNull();
  expect(setInput).not.toHaveBeenCalled();
});

test.each(["source_canceled", "source_not_successful", "source_waiting"])(
  "a %s conflict cannot clear by waiting, so delivery ends after one attempt",
  async (reason) => {
    jest.mocked(fetch).mockResolvedValue(conflict(reason));
    const { result } = renderHook(() => useNextActions(base()));
    await act(async () => jest.advanceTimersByTimeAsync(20_000));
    expect(generationCalls()).toHaveLength(1);
    expect(settledEvents()).toHaveLength(1);
    expect(settledEvents()[0].properties).toMatchObject({
      outcome: "failed",
      elapsed_ms: 500,
      http_attempts: 1,
      retry_count: 0,
      http_status: 409,
      server_reason: reason,
      failure_phase: "http",
    });
    expect(result.current.batch).toBeNull();
    expect(setInput).not.toHaveBeenCalled();
    expect(
      jest
        .mocked(fetch)
        .mock.calls.every(([url]) => url === "/api/chat/next-actions"),
    ).toBe(true);
  },
);

test.each([
  ["an active source", "source_active"],
  // Agent can mark the chat complete before its final answer is saved.
  ["a not-yet-persisted answer", "source_stale"],
  ["a legacy response without a reason", undefined],
  ["an unrecognized reason", "source_future"],
])(
  "a conflict from %s keeps bounded retries and can recover to a real response",
  async (_label, reason) => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(conflict(reason))
      .mockResolvedValueOnce(conflict(reason));
    const { result } = renderHook(() => useNextActions(base()));
    await act(async () => jest.advanceTimersByTimeAsync(2_500));
    expect(generationCalls()).toHaveLength(3);
    expect(settledEvents()).toHaveLength(1);
    expect(settledEvents()[0].properties).toMatchObject({
      outcome: "ready",
      http_attempts: 3,
      retry_count: 2,
      http_status: 200,
    });
    expect(settledEvents()[0].properties).not.toHaveProperty("server_reason");
    expect(result.current.batch).toEqual(batch);
    expect(setInput).not.toHaveBeenCalled();
  },
);

test("a retried stale source still rejects a batch for a different answer", async () => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(conflict("source_stale"))
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ...batch, messageId: "older-answer" }),
    } as Response);
  const { result } = renderHook(() => useNextActions(base()));
  await act(async () => jest.advanceTimersByTimeAsync(20_000));
  expect(generationCalls()).toHaveLength(2);
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties).toMatchObject({
    outcome: "aborted",
    http_attempts: 2,
  });
  expect(result.current.batch).toBeNull();
  expect(setInput).not.toHaveBeenCalled();
});

test("a stale source that never persists stops after the bounded retries", async () => {
  jest.mocked(fetch).mockResolvedValue(conflict("source_stale"));
  const { result } = renderHook(() => useNextActions(base()));
  await act(async () => jest.advanceTimersByTimeAsync(20_000));
  expect(generationCalls()).toHaveLength(4);
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties).toMatchObject({
    outcome: "failed",
    http_attempts: 4,
    retry_count: 3,
    server_reason: "source_stale",
  });
  expect(result.current.batch).toBeNull();
  expect(setInput).not.toHaveBeenCalled();
});

test.each([400, 500])(
  "HTTP %s has the same coarse failed outcome",
  async (status) => {
    jest.mocked(fetch).mockResolvedValue({ ok: false, status } as Response);
    renderHook(() => useNextActions(base()));
    await settle();
    expect(generationCalls()).toHaveLength(1);
    expect(settledEvents()).toHaveLength(1);
    expect(settledEvents()[0].properties.outcome).toBe("failed");
    expect(settledEvents()[0].properties).toMatchObject({
      http_status: status,
      failure_phase: "http",
      http_attempts: 1,
      retry_count: 0,
    });
    expect(setInput).not.toHaveBeenCalled();
  },
);

test("a delivered literal null abstention settles empty without a ghost suggestion", async () => {
  jest.mocked(fetch).mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ ...batch, suggestions: [" null "] }),
  } as Response);
  const { result } = renderHook(() => useNextActions(base()));
  await settle();
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties.outcome).toBe("empty");
  expect(result.current.batch).toBeNull();
  expect(setInput).not.toHaveBeenCalled();
});

test.each(["json", "schema"])(
  "invalid %s is indistinguishable from transport failure in existing telemetry",
  async (kind) => {
    jest.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        if (kind === "json") throw new SyntaxError("synthetic invalid JSON");
        return { suggestions: [123] };
      },
    } as Response);
    const { result } = renderHook(() => useNextActions(base()));
    await settle();
    expect(settledEvents()).toHaveLength(1);
    expect(settledEvents()[0].properties.outcome).toBe("failed");
    expect(settledEvents()[0].properties).toMatchObject({
      http_status: 200,
      failure_phase: kind === "json" ? "decode" : "schema",
    });
    expect(result.current.batch).toBeNull();
    expect(setInput).not.toHaveBeenCalled();
  },
);

test("a completion conflict which clears can deliver once without writing or sending the draft", async () => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce({ ok: false, status: 409 } as Response);
  const { result } = renderHook(() => useNextActions(base()));
  await act(async () => jest.advanceTimersByTimeAsync(1500));
  expect(generationCalls()).toHaveLength(2);
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties.outcome).toBe("ready");
  expect(result.current.batch).toEqual(batch);
  expect(setInput).not.toHaveBeenCalled();
});

test("a failed retry does not attribute a previous HTTP response to the new network failure", async () => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce({
      ok: false,
      status: 409,
      headers: { get: () => "source_active" },
    } as unknown as Response)
    .mockRejectedValueOnce(new Error("private network diagnostics"));
  renderHook(() => useNextActions(base()));
  await act(async () => jest.advanceTimersByTimeAsync(1500));
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties).toMatchObject({
    outcome: "failed",
    http_attempts: 2,
    retry_count: 1,
    failure_phase: "network",
  });
  expect(settledEvents()[0].properties).not.toHaveProperty("http_status");
  expect(settledEvents()[0].properties).not.toHaveProperty("server_reason");
  expect(JSON.stringify(settledEvents())).not.toContain(
    "private network diagnostics",
  );
});

test.each(["private arbitrary header content", "throws", "restore_miss"])(
  "optional diagnostic header %s cannot suppress a valid response or leak content",
  async (reason) => {
    jest.mocked(fetch).mockResolvedValue({
      ...response(),
      headers: {
        get: () => {
          if (reason === "throws") throw new Error("private metadata failure");
          return reason;
        },
      },
    } as unknown as Response);
    const { result } = renderHook(() => useNextActions(base()));
    await settle();
    expect(result.current.batch).toEqual(batch);
    expect(settledEvents()[0].properties.outcome).toBe("ready");
    if (reason === "restore_miss")
      expect(settledEvents()[0].properties.server_reason).toBe(reason);
    else
      expect(settledEvents()[0].properties).not.toHaveProperty("server_reason");
    expect(JSON.stringify(settledEvents())).not.toMatch(
      /private arbitrary|private metadata/,
    );
  },
);

test("an aborted accepted follow-up cannot be credited to a later regenerate", async () => {
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  act(() => {
    result.current.accept(0, "keyboard");
    const finish = result.current.prepareSubmission();
    input = "";
    finish(true);
  });
  rerender({
    ...base(),
    interruptedTurn: { chatId: "chat" },
  });
  rerender({
    ...base(),
    completedTurn: { chatId: "chat", messageId: "regenerated" },
    latestMessageId: "regenerated",
  });
  expect(
    jest
      .mocked(captureQueuedAuthenticatedEvent)
      .mock.calls.map(([e]) => e.event),
  ).not.toContain("contextual_next_actions_followup_finished");
});

test.each(["pending", "visible"])(
  "losing large-screen eligibility revokes a %s suggestion without reviving it",
  async (phase) => {
    let resolve!: (value: ReturnType<typeof response>) => void;
    jest.mocked(fetch).mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const { result, rerender } = renderHook((props) => useNextActions(props), {
      initialProps: base(),
    });
    await settle();
    const signal = jest.mocked(fetch).mock.calls[0][1]?.signal;
    if (phase === "visible") {
      await act(async () => resolve(response()));
      expect(result.current.batch).not.toBeNull();
    }
    rerender({ ...base(), blocked: true });
    expect(signal?.aborted).toBe(true);
    if (phase === "pending") await act(async () => resolve(response()));
    expect(result.current.batch).toBeNull();
    act(() => {
      result.current.exposed();
      expect(result.current.accept(0, "keyboard")).toBe(false);
    });
    expect(setInput).not.toHaveBeenCalled();
    expect(
      jest
        .mocked(captureQueuedAuthenticatedEvent)
        .mock.calls.map(([event]) => event.event),
    ).toEqual(["contextual_next_actions_settled"]);
    rerender(base());
    await settle();
    expect(generationCalls()).toHaveLength(1);
    expect(result.current.batch).toBeNull();
  },
);

test.each(["pending", "visible"])(
  "switching mode discards a %s prediction and does not revive it",
  async (phase) => {
    let resolve!: (value: ReturnType<typeof response>) => void;
    jest.mocked(fetch).mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const { result, rerender } = renderHook((props) => useNextActions(props), {
      initialProps: base(),
    });
    await settle();
    const signal = jest.mocked(fetch).mock.calls[0][1]?.signal;
    if (phase === "visible") await act(async () => resolve(response()));
    rerender({ ...base(), chatMode: "agent" });
    expect(signal?.aborted).toBe(true);
    if (phase === "pending") await act(async () => resolve(response()));
    expect(result.current.batch).toBeNull();
    act(() => {
      result.current.exposed();
      expect(result.current.accept(0, "keyboard")).toBe(false);
    });
    expect(setInput).not.toHaveBeenCalled();
    expect(
      jest
        .mocked(captureQueuedAuthenticatedEvent)
        .mock.calls.map(([event]) => event.event),
    ).toEqual(["contextual_next_actions_settled"]);
    rerender(base());
    await settle();
    expect(generationCalls()).toHaveLength(1);
    expect(result.current.batch).toBeNull();
  },
);

test("a mismatched server mode stays silent", async () => {
  const { result } = renderHook(() =>
    useNextActions({ ...base(), chatMode: "agent" }),
  );
  await settle();
  expect(result.current.batch).toBeNull();
  act(() => expect(result.current.accept(0, "keyboard")).toBe(false));
  expect(setInput).not.toHaveBeenCalled();
});

test("returning to a chat restores the saved batch without requiring an in-memory completion", async () => {
  const first = renderHook(() => useNextActions(base()));
  await settle();
  expect(first.result.current.batch?.batchId).toBe("batch");
  first.unmount();
  expect(
    jest
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "DELETE"),
  ).toHaveLength(0);
  const restored = renderHook(() =>
    useNextActions({
      ...base(),
      completedTurn: null,
      latestMessageIsAssistant: true,
    }),
  );
  await settle();
  expect(restored.result.current.batch).toEqual(batch);
  expect(JSON.parse(String(generationCalls().at(-1)?.[1]?.body))).toEqual({
    chatId: "chat",
    messageId: "answer",
    restoreOnly: true,
  });
  expect(setInput).not.toHaveBeenCalled();
});

test("switching chats keeps each saved suggestion private to its source and can restore on return", async () => {
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: {
      ...base(),
      latestMessageIsAssistant: true,
      completedTurn: null,
    },
  });
  await settle();
  expect(result.current.batch).toEqual(batch);
  jest.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ suggestions: [] }),
  } as Response);
  rerender({
    ...base(),
    chatId: "other",
    latestMessageId: "other-answer",
    latestMessageIsAssistant: true,
    completedTurn: null,
  });
  expect(result.current.batch).toBeNull();
  await settle();
  rerender({ ...base(), latestMessageIsAssistant: true, completedTurn: null });
  await settle();
  expect(result.current.batch).toEqual(batch);
  expect(
    jest
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "DELETE"),
  ).toHaveLength(0);
});

test("dismissal is persisted separately from generation and no saved content is sent", async () => {
  const { result } = renderHook(() => useNextActions(base()));
  await settle();
  act(() => result.current.dismiss());
  const deletion = jest
    .mocked(fetch)
    .mock.calls.find(([, init]) => init?.method === "DELETE");
  expect(JSON.parse(String(deletion?.[1]?.body))).toEqual({
    chatId: "chat",
    messageId: "answer",
  });
  expect(deletion?.[1]?.keepalive).toBe(true);
  expect(JSON.stringify(deletion)).not.toContain(batch.suggestions[0]);
});

test("an ineligible screen does not fetch or consume a saved suggestion, which restores once capable", async () => {
  const reloaded = {
    ...base(),
    completedTurn: null,
    latestMessageIsAssistant: true,
  };
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: { ...reloaded, suspended: true },
  });
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  rerender(reloaded);
  await settle();
  expect(generationCalls()).toHaveLength(1);
  expect(JSON.parse(String(generationCalls()[0][1]?.body)).restoreOnly).toBe(
    true,
  );
  expect(result.current.batch).toEqual(batch);
  rerender({ ...reloaded, suspended: true });
  expect(result.current.batch).toBeNull();
  rerender(reloaded);
  expect(result.current.batch).toEqual(batch);
  expect(generationCalls()).toHaveLength(1);
  expect(deletions()).toHaveLength(0);
});

test("navigating to a chat with a different mode does not consume its saved batch", async () => {
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: {
      ...base(),
      latestMessageIsAssistant: true,
      completedTurn: null,
    },
  });
  await settle();
  jest.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({
      ...batch,
      batchId: "agent-batch",
      mode: "agent",
      messageId: "agent-answer",
    }),
  } as Response);
  rerender({
    ...base(),
    chatId: "agent-chat",
    chatMode: "agent",
    latestMessageId: "agent-answer",
    latestMessageIsAssistant: true,
    completedTurn: null,
  });
  await settle();
  expect(result.current.batch?.batchId).toBe("agent-batch");
  expect(
    jest
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "DELETE"),
  ).toHaveLength(0);
});

test("saved mode initialization does not consume a batch while Ask resolves to Agent", async () => {
  const initial = {
    ...base(),
    completedTurn: null,
    latestMessageIsAssistant: true,
    modeReady: false,
  };
  jest.mocked(fetch).mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ ...batch, mode: "agent" }),
  } as Response);
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: initial,
  });
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  rerender({ ...initial, chatMode: "agent", modeReady: true });
  await settle();
  expect(result.current.batch?.mode).toBe("agent");
  expect(
    jest
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "DELETE"),
  ).toHaveLength(0);
  expect(JSON.parse(String(generationCalls()[0][1]?.body)).restoreOnly).toBe(
    true,
  );
  rerender({ ...initial, chatMode: "ask", modeReady: true });
  expect(result.current.batch).toBeNull();
  expect(
    jest
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "DELETE"),
  ).toHaveLength(1);
});

test("destination messages arriving before its saved mode do not consume the destination batch", async () => {
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: {
      ...base(),
      completedTurn: null,
      latestMessageIsAssistant: true,
      modeReady: true,
    },
  });
  await settle();
  const target = {
    ...base(),
    chatId: "target",
    latestMessageId: "target-answer",
    completedTurn: null,
    latestMessageIsAssistant: true,
    modeReady: false,
  };
  rerender(target);
  await settle();
  expect(generationCalls()).toHaveLength(1);
  jest.mocked(fetch).mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      ...batch,
      mode: "agent",
      messageId: "target-answer",
    }),
  } as Response);
  rerender({ ...target, chatMode: "agent", modeReady: true });
  await settle();
  expect(result.current.batch?.messageId).toBe("target-answer");
  expect(
    jest
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "DELETE"),
  ).toHaveLength(0);
});

test("clearing ordinary typing restores the same batch without another request or consumption", async () => {
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  input = "A different draft";
  rerender(base());
  expect(result.current.batch).toBeNull();
  await act(async () => jest.advanceTimersByTimeAsync(20_000));
  input = "";
  rerender(base());
  await settle();
  expect(result.current.batch).toEqual(batch);
  expect(generationCalls()).toHaveLength(1);
  expect(
    jest
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "DELETE"),
  ).toHaveLength(0);
  expect(setInput).not.toHaveBeenCalled();
});

test("an in-flight prediction stays hidden while typing and appears only after the draft is cleared", async () => {
  let resolve!: (value: ReturnType<typeof response>) => void;
  jest.mocked(fetch).mockReturnValue(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  const signal = generationCalls()[0][1]?.signal;
  input = "Keep my work";
  rerender(base());
  await act(async () => resolve(response()));
  expect(signal?.aborted).toBe(false);
  expect(result.current.batch).toBeNull();
  expect(input).toBe("Keep my work");
  expect(setInput).not.toHaveBeenCalled();
  input = "";
  rerender(base());
  expect(result.current.batch).toEqual(batch);
  expect(generationCalls()).toHaveLength(1);
});

// The following props mirror chat.tsx/ChatInput: a pending queue blocks the
// composer, completion supplies the assistant ID, and stop clears completion.
test("queueing through the composer submit path during streaming keeps the parent eligible after removal", async () => {
  // ChatInput calls prepareSubmission before onSubmit even when the message is
  // only queued behind the active turn; that must not consume the parent.
  const streaming = {
    ...base(),
    status: "streaming",
    completedTurn: null,
    latestMessageIsAssistant: true,
  };
  const { result, rerender, unmount } = renderHook(
    (props) => useNextActions(props),
    { initialProps: streaming },
  );
  input = "Queued follow-up";
  rerender({ ...streaming, input });
  act(() => {
    const finish = result.current.prepareSubmission();
    input = "";
    finish(true);
  });
  rerender({ ...streaming, input, suspended: true });
  await settle();
  // The queued message is removed before it starts.
  rerender({ ...streaming, input });
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  rerender({ ...base(), latestMessageIsAssistant: true });
  await settle();
  expect(generationCalls()).toHaveLength(1);
  expect(result.current.batch).toEqual(batch);
  expect(deletions()).toHaveLength(0);
  unmount();
  const reloaded = renderHook(() =>
    useNextActions({
      ...base(),
      completedTurn: null,
      latestMessageIsAssistant: true,
    }),
  );
  await settle();
  expect(reloaded.result.current.batch).toEqual(batch);
  expect(
    JSON.parse(String(generationCalls().at(-1)?.[1]?.body)).restoreOnly,
  ).toBe(true);
  expect(deletions()).toHaveLength(0);
});

test("a queued message removed before execution leaves the completing answer eligible through persistence lag", async () => {
  const streaming = {
    ...base(),
    status: "streaming",
    completedTurn: null,
    latestMessageIsAssistant: true,
    suspended: true,
  };
  jest.mocked(fetch).mockResolvedValueOnce(conflict("source_active"));
  const { result, rerender, unmount } = renderHook(
    (props) => useNextActions(props),
    { initialProps: streaming },
  );
  await settle();
  rerender({ ...streaming, suspended: false });
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  rerender({ ...base(), latestMessageIsAssistant: true });
  await act(async () => jest.advanceTimersByTimeAsync(1_500));
  expect(
    generationCalls().map(([, init]) => JSON.parse(String(init?.body))),
  ).toEqual([
    { chatId: "chat", messageId: "answer", restoreOnly: false },
    { chatId: "chat", messageId: "answer", restoreOnly: false },
  ]);
  expect(result.current.batch).toEqual(batch);
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties).toMatchObject({
    outcome: "ready",
    http_attempts: 2,
  });
  expect(deletions()).toHaveLength(0);
  expect(setInput).not.toHaveBeenCalled();
  // Reload restores the completed parent's batch without a new generation.
  unmount();
  const reloaded = renderHook(() =>
    useNextActions({
      ...base(),
      completedTurn: null,
      latestMessageIsAssistant: true,
    }),
  );
  await settle();
  expect(reloaded.result.current.batch).toEqual(batch);
  expect(
    JSON.parse(String(generationCalls().at(-1)?.[1]?.body)).restoreOnly,
  ).toBe(true);
  expect(deletions()).toHaveLength(0);
});

test("removing a queued message after the turn finished offers that answer, while an executed queue never revives it", async () => {
  const finished = {
    ...base(),
    latestMessageIsAssistant: true,
    suspended: true,
  };
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: finished,
  });
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  rerender({ ...finished, suspended: false });
  await settle();
  expect(result.current.batch).toEqual(batch);
  expect(generationCalls()).toHaveLength(1);
  // A later queued send starts a newer turn; the old answer's batch must not
  // reappear for it, even if a stale source response arrives.
  rerender({
    ...base(),
    status: "submitted",
    completedTurn: null,
    latestMessageId: "queued-user",
    latestMessageIsAssistant: false,
  });
  expect(result.current.batch).toBeNull();
  rerender({
    ...base(),
    completedTurn: { chatId: "chat", messageId: "followup" },
    latestMessageId: "followup",
    latestMessageIsAssistant: true,
  });
  await settle();
  expect(generationCalls()).toHaveLength(2);
  expect(result.current.batch).toBeNull();
  expect(setInput).not.toHaveBeenCalled();
});

test("a stopped turn whose queued message is removed restores once and cannot revive a hint", async () => {
  jest.mocked(fetch).mockResolvedValue(conflict("source_canceled"));
  const stopped = {
    ...base(),
    completedTurn: null,
    interruptedTurn: { chatId: "chat" },
    latestMessageIsAssistant: true,
    suspended: true,
  };
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: stopped,
  });
  await settle();
  rerender({ ...stopped, suspended: false });
  await act(async () => jest.advanceTimersByTimeAsync(20_000));
  expect(generationCalls()).toHaveLength(1);
  expect(JSON.parse(String(generationCalls()[0][1]?.body)).restoreOnly).toBe(
    true,
  );
  expect(settledEvents()).toHaveLength(1);
  expect(settledEvents()[0].properties).toMatchObject({
    request_kind: "restore",
    outcome: "failed",
    http_attempts: 1,
    server_reason: "source_canceled",
  });
  expect(result.current.batch).toBeNull();
  expect(setInput).not.toHaveBeenCalled();
});

test("reload restores only the current source and never after dismissal or a newer turn", async () => {
  const reloaded = {
    ...base(),
    completedTurn: null,
    latestMessageIsAssistant: true,
  };
  const first = renderHook(() => useNextActions(base()));
  await settle();
  first.unmount();
  const restored = renderHook(() => useNextActions(reloaded));
  await settle();
  expect(restored.result.current.batch).toEqual(batch);
  restored.unmount();
  // A newer user turn is latest: there is no assistant source to restore.
  const newerUser = renderHook(() =>
    useNextActions({
      ...reloaded,
      latestMessageId: "newer-user",
      latestMessageIsAssistant: false,
    }),
  );
  await settle();
  expect(generationCalls()).toHaveLength(2);
  expect(newerUser.result.current.batch).toBeNull();
  newerUser.unmount();
  // A newer assistant answer cannot display the older source's batch.
  const newerAnswer = renderHook(() =>
    useNextActions({ ...reloaded, latestMessageId: "newer-answer" }),
  );
  await settle();
  expect(generationCalls()).toHaveLength(3);
  expect(newerAnswer.result.current.batch).toBeNull();
  newerAnswer.unmount();
  const again = renderHook(() => useNextActions(reloaded));
  await settle();
  expect(again.result.current.batch).toEqual(batch);
  act(() => again.result.current.dismiss());
  again.unmount();
  const afterDismissal = renderHook(() => useNextActions(reloaded));
  await settle();
  expect(generationCalls()).toHaveLength(4);
  expect(afterDismissal.result.current.batch).toBeNull();
  expect(deletions()).toHaveLength(1);
  expect(setInput).not.toHaveBeenCalled();
});

test("clearing a restored draft can start the first prediction without disturbing the draft", async () => {
  input = "Saved unfinished draft";
  const { result, rerender } = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  input = "";
  rerender(base());
  await settle();
  expect(result.current.batch).toEqual(batch);
  expect(setInput).not.toHaveBeenCalled();
});

test("skips redundant DELETE after definitive empty POST, before unsent debounce, and on restore_miss submit", async () => {
  // 1. Definitive empty POST (`prediction_empty`) marks turn consumed -> no DELETE on submit/block
  jest.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: { get: () => "prediction_empty" },
    json: async () => ({ suggestions: [] }),
  } as unknown as Response);
  const first = renderHook((props) => useNextActions(props), {
    initialProps: base(),
  });
  await settle();
  act(() => {
    first.result.current.prepareSubmission()(true);
  });
  expect(deletions()).toHaveLength(0);
  first.unmount();

  // 2. Submitting during the 500ms debounce of a fresh turn skips DELETE (POST never sent)
  jest.clearAllMocks();
  sessionStorage.clear();
  const second = renderHook((props) => useNextActions(props), {
    initialProps: {
      ...base(),
      latestMessageId: "answer-2",
      completedTurn: { chatId: "chat", messageId: "answer-2" },
    },
  });
  act(() => {
    second.result.current.prepareSubmission()(true);
  });
  await settle();
  expect(generationCalls()).toHaveLength(0);
  expect(deletions()).toHaveLength(0);
  second.unmount();

  // 3. `restore_miss` followed by `prepareSubmission` skips DELETE
  jest.clearAllMocks();
  sessionStorage.clear();
  jest.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: { get: () => "restore_miss" },
    json: async () => ({ suggestions: [] }),
  } as unknown as Response);
  const third = renderHook((props) => useNextActions(props), {
    initialProps: {
      ...base(),
      completedTurn: null,
      latestMessageId: "answer-3",
      latestMessageIsAssistant: true,
    },
  });
  await settle();
  act(() => {
    third.result.current.prepareSubmission()(true);
  });
  expect(deletions()).toHaveLength(0);
  third.unmount();
});

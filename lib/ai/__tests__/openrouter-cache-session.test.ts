import { createOpenRouterCacheSessionId } from "@/lib/ai/openrouter-cache-session";

describe("createOpenRouterCacheSessionId", () => {
  const input = {
    chatId: "chat-secret-123",
    mode: "agent",
    requestedModelSlug: "deepseek/deepseek-v4.1-flash-1017",
  };

  it("is stable, opaque, and within OpenRouter's length limit", () => {
    const first = createOpenRouterCacheSessionId(input);
    const second = createOpenRouterCacheSessionId(input);

    expect(first).toBe(second);
    expect(first).toMatch(/^hackerai-cache-v1-[A-Za-z0-9_-]{43}$/);
    expect(first).not.toContain(input.chatId);
    expect(first.length).toBeLessThanOrEqual(256);
  });

  it("changes when the chat, mode, or model route changes", () => {
    const baseline = createOpenRouterCacheSessionId(input);

    expect(
      createOpenRouterCacheSessionId({ ...input, chatId: "another-chat" }),
    ).not.toBe(baseline);
    expect(createOpenRouterCacheSessionId({ ...input, mode: "ask" })).not.toBe(
      baseline,
    );
    expect(
      createOpenRouterCacheSessionId({
        ...input,
        requestedModelSlug: "deepseek/deepseek-v4-flash-0731",
      }),
    ).not.toBe(baseline);
  });

  it("isolates receipt destinations without changing affinity between steps", () => {
    const production = { ...input, receiptEnvironment: "production" as const };
    const id = createOpenRouterCacheSessionId(production);
    expect(id).toMatch(/^hackerai-production-agent-v1-[A-Za-z0-9_-]{43}$/);
    expect(createOpenRouterCacheSessionId({ ...production })).toBe(id);
    expect(
      createOpenRouterCacheSessionId({
        ...input,
        receiptEnvironment: "preview",
      }),
    ).toMatch(/^hackerai-preview-agent-v1-/);
    expect(createOpenRouterCacheSessionId({ ...production, mode: "ask" })).toBe(
      createOpenRouterCacheSessionId({ ...input, mode: "ask" }),
    );
    expect(
      createOpenRouterCacheSessionId({ ...production, recoveryKey: "retry" }),
    ).not.toBe(id);
  });

  // Within each environment, only a recovery request
  // leaves the provider its session is pinned to.
  it("starts a separate session only for a recovery key", () => {
    const baseline = createOpenRouterCacheSessionId(input);
    expect(
      createOpenRouterCacheSessionId({ ...input, recoveryKey: undefined }),
    ).toBe(baseline);
    const recovery = createOpenRouterCacheSessionId({
      ...input,
      recoveryKey: "run:provider-skip",
    });
    expect(recovery).not.toBe(baseline);
    expect(recovery).toMatch(/^hackerai-cache-v1-[A-Za-z0-9_-]{43}$/);
  });
});

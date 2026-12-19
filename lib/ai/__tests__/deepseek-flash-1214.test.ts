/** @jest-environment node */
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/lib/posthog/server", () => ({
  getPostHogFeatureFlagVariantForUser: jest.fn(),
  phLogger: { event: jest.fn() },
}));

import { createOpenRouterPatchFetch } from "../providers";
import {
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} from "@/lib/posthog/server";

const baseline = "deepseek/deepseek-v4.1-flash-1017";
const canonical = "deepseek/deepseek-v4.1-flash-20261017";
const next = "deepseek/deepseek-v4.1-flash-1214";
const glm = "z-ai/glm-5.3-flash";
const pro = "deepseek/deepseek-v4-pro-0813";
const endpoint = "https://openrouter.ai/api/v1/chat/completions";

async function dispatch(body: Record<string, unknown>) {
  const send = jest.fn(
    async (_url: unknown, _init?: RequestInit) => new Response("{}"),
  );
  await createOpenRouterPatchFetch(send)(endpoint, {
    body: JSON.stringify(body),
  });
  expect(send).toHaveBeenCalledTimes(1);
  return JSON.parse(String(send.mock.calls[0][1]?.body));
}

beforeEach(() => jest.clearAllMocks());

afterEach(() => {
  // The route is unconditional: no flag evaluation, exposure or outcome.
  expect(getPostHogFeatureFlagVariantForUser).not.toHaveBeenCalled();
  expect(phLogger.event).not.toHaveBeenCalled();
});

it("sends 1214 first, then 1017, before other eligible fallbacks", async () => {
  const body = {
    user: "primary",
    model: baseline,
    models: [glm, pro, "z-ai/glm-5.3"],
    reasoning: { effort: "max" },
    provider: { require_parameters: true },
    messages: [{ role: "user", content: "private" }],
  };
  expect(await dispatch(body)).toEqual({
    ...body,
    model: next,
    models: [baseline, glm, pro],
    provider: { require_parameters: true, zdr: true },
  });
});

it("routes anonymous utility calls without adding an identity", async () => {
  const sent = await dispatch({ model: baseline });
  expect(sent).toEqual({
    model: next,
    models: [baseline],
    provider: { zdr: true },
  });
  expect(sent).not.toHaveProperty("user");
});

it("treats the canonical 1017 ID as the same logical route", async () => {
  expect(await dispatch({ model: canonical, models: [glm] })).toMatchObject({
    model: next,
    models: [baseline, glm],
  });
  expect(await dispatch({ model: glm, models: [canonical] })).toMatchObject({
    model: glm,
    models: [next, baseline],
  });
});

it("keeps an already expanded Flash request stable without repeating the primary", async () => {
  const expanded = await dispatch({ model: baseline, models: [glm, pro] });
  expect(await dispatch(expanded)).toEqual(expanded);
});

it.each([
  [
    [baseline, pro, "z-ai/glm-5.3"],
    [next, baseline, pro],
  ],
  [
    [pro, "z-ai/glm-5.3", baseline],
    [pro, next, baseline],
  ],
])(
  "keeps Flash at its fallback position within three slots: %j",
  async (models, expected) => {
    expect(await dispatch({ model: glm, models })).toEqual({
      model: glm,
      models: expected,
      provider: { zdr: true },
    });
  },
);

it("propagates the actual primary to the runner even when 1017 served the response", async () => {
  const send = jest.fn(async () => Response.json({ model: baseline }));
  const response = await createOpenRouterPatchFetch(send)(endpoint, {
    body: JSON.stringify({ model: baseline }),
  });
  expect(response.headers.get("x-hackerai-flash-primary")).toBe(next);
  expect(await response.json()).toEqual({ model: baseline });
});

it("does not route unrelated models or re-add a filtered Flash route", async () => {
  const body = {
    user: "unrelated",
    model: glm,
    models: [pro],
    provider: { zdr: true },
  };
  expect(await dispatch(body)).toEqual(body);

  const send = jest.fn(async () => Response.json({ model: glm }));
  const response = await createOpenRouterPatchFetch(send)(endpoint, {
    body: JSON.stringify(body),
  });
  expect(response.headers.get("x-hackerai-flash-primary")).toBeNull();
});

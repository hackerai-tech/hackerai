/** @jest-environment node */
import type { NextRequest } from "next/server";
import { NextRequest as RealNextRequest } from "next/server";
import { getUserID } from "@/lib/auth/get-user-id";
import { GET } from "../route";

jest.mock("@/lib/auth/get-user-id", () => ({ getUserID: jest.fn() }));

// The real PostHog client over a fake network: whether an unanswered lookup
// can be told from a switched-off flag depends on what the SDK does with each.
const key = "desktop-workflow-shortcuts-v1";
const postHog = jest.fn();
const answers = (flags: object, extra: object = {}) =>
  postHog.mockResolvedValue({
    status: 200,
    text: async () => "",
    json: async () => ({ flags, errorsWhileComputingFlags: false, ...extra }),
  });
const flag = (value: boolean | string | null, extra: object = {}) => ({
  [key]: { key, value, reason: { code: "test" }, metadata: {}, ...extra },
});

const originalFetch = global.fetch;
const originalKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
beforeEach(() => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = "test-project-key";
  postHog.mockReset();
  global.fetch = postHog;
  jest.mocked(getUserID).mockReset().mockResolvedValue("owner");
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  else process.env.NEXT_PUBLIC_POSTHOG_KEY = originalKey;
});

const request = new RealNextRequest(
  "https://example.invalid/api/desktop/workflow?userId=other",
) as NextRequest;
const body = async (from = request) => (await GET(from)).json();

it("assigns only the authenticated owner without tracking exposure, and never caches the decision", async () => {
  answers(flag(true));
  const response = await GET(request);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ enabled: true, status: "on" });
  // One lookup and no `$feature_flag_called` capture.
  expect(postHog).toHaveBeenCalledTimes(1);
  const [url, options] = postHog.mock.calls[0];
  expect(url).toContain("/flags/");
  expect(JSON.parse(options.body)).toMatchObject({
    distinct_id: "owner",
    flag_keys_to_evaluate: [key],
  });
});

it.each([
  ["a user outside the rollout", flag(false)],
  ["an unexpected variant", flag("control")],
])("confirms off for %s", async (_name, flags) => {
  answers(flags);
  expect(await body()).toEqual({ enabled: false, status: "off" });
});

it.each([
  // PostHog omits a switched-off or deleted flag from a healthy answer.
  ["a switched-off flag", {}, {}],
  ["an exhausted flag quota", {}, { quotaLimited: ["feature_flags"] }],
  ["a flag PostHog failed to evaluate", flag(null, { failed: true }), {}],
])("disables without confirming off for %s", async (_name, flags, extra) => {
  answers(flags, extra);
  expect(await body()).toEqual({ enabled: false, status: "unconfirmed" });
});

it.each([
  [
    "an HTTP error",
    async () => ({ status: 500, text: async () => "", json: async () => ({}) }),
  ],
  [
    "a network failure",
    async () => {
      throw new TypeError("fetch failed");
    },
  ],
  [
    "a timeout",
    (_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  ],
])("reports %s from PostHog as no answer", async (_name, network) => {
  postHog.mockImplementation(network);
  expect(await body()).toEqual({ enabled: false, status: "error" });
  expect(postHog).toHaveBeenCalled();
});

it("reports an unreadable session as no answer without asking PostHog", async () => {
  jest.mocked(getUserID).mockRejectedValueOnce(new Error("signed out"));
  expect(await body()).toEqual({ enabled: false, status: "error" });
  expect(postHog).not.toHaveBeenCalled();
});

it("disables without asking PostHog when an eligible request has declined analytics", async () => {
  const declined = new RealNextRequest(request.url, {
    headers: {
      cookie: "hackerai_analytics_consent=declined",
      "x-vercel-ip-country": "DE",
    },
  }) as NextRequest;
  expect(await body(declined)).toEqual({
    enabled: false,
    status: "unconfirmed",
  });
  expect(postHog).not.toHaveBeenCalled();
});

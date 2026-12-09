const mockCaptureException = jest.fn();
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: () => ({ captureException: mockCaptureException }),
}));

import { gunzipSync } from "node:zlib";
import { onRequestError } from "@/instrumentation";
import { flushPostHogLogs } from "@/lib/posthog/logs";

function readOtlpBody(options: RequestInit | undefined): string {
  const headers = (options?.headers ?? {}) as Record<string, string>;
  if (headers["Content-Encoding"] === "gzip") {
    return gunzipSync(options?.body as Uint8Array).toString("utf8");
  }
  return String(options?.body);
}

describe("request error diagnostic exports", () => {
  const originalFetch = global.fetch;
  const request = {
    path: "/auth/callback?code=SYNTHETIC_CODE&%74oken=SYNTHETIC_TOKEN#SYNTHETIC_FRAGMENT",
    method: "GET",
    headers: {},
  };
  const context = {
    routePath: "/auth/callback",
    routeType: "route" as const,
    routerKind: "App Router" as const,
    revalidateReason: undefined,
  };
  const endedSession = () =>
    new Error("invalid_grant: session has already ended");

  beforeEach(() => {
    jest.clearAllMocks();
    jest.replaceProperty(process, "env", {
      ...process.env,
      POSTHOG_PROJECT_TOKEN: "synthetic-project-token",
      NEXT_PUBLIC_POSTHOG_KEY: "",
      POSTHOG_LOG_HOST: "http://127.0.0.1:9",
    });
    global.fetch = jest.fn().mockResolvedValue({ ok: true });
  });

  afterEach(async () => {
    await flushPostHogLogs();
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("omits query credentials from actual log exports and exception properties", async () => {
    onRequestError(new Error("request failed"), request, context);
    onRequestError(endedSession(), request, context);
    await flushPostHogLogs();

    const fetchMock = jest.mocked(global.fetch);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:9/i/v1/logs");
    const body = readOtlpBody(options);
    expect(body).not.toContain("SYNTHETIC_");
    const records = JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords;
    expect(
      records.map((record: { severityText: string }) => record.severityText),
    ).toEqual(["ERROR", "WARN"]);
    for (const record of records) {
      expect(record.attributes).toEqual(
        expect.arrayContaining([
          { key: "path", value: { stringValue: "/auth/callback" } },
          { key: "method", value: { stringValue: "GET" } },
        ]),
      );
    }
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException.mock.calls[0][2].path).toBe("/auth/callback");
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain(
      "SYNTHETIC_",
    );
  });

  it("omits query credentials from expected-auth console fallback", () => {
    process.env.POSTHOG_PROJECT_TOKEN = "";
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    onRequestError(endedSession(), request, context);
    expect(warn).toHaveBeenCalledWith(
      "auth_session_refresh_ended",
      expect.objectContaining({
        path: "/auth/callback",
        method: "GET",
      }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SYNTHETIC_");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("exports root request correlation through the actual log sender and a content-free native receipt", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    onRequestError(
      Object.assign(new TypeError("root failed"), { digest: "1234567890" }),
      {
        path: "/?code=SYNTHETIC_CODE#SYNTHETIC_FRAGMENT",
        method: "GET",
        headers: {
          "x-vercel-id": "iad1::fixture-1794075870712-0123456789ab",
          cookie: "SYNTHETIC_COOKIE",
          authorization: "Bearer SYNTHETIC_TOKEN",
        },
      },
      {
        routePath: "/(chat)/page",
        routeType: "render",
        routerKind: "App Router",
        renderSource: "react-server-components",
        revalidateReason: undefined,
      },
    );
    await flushPostHogLogs();
    const body = readOtlpBody(jest.mocked(global.fetch).mock.calls[0][1]);
    expect(body).not.toContain("SYNTHETIC_");
    const records = JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords;
    expect(records).toHaveLength(1);
    expect(records[0].attributes).toEqual(
      expect.arrayContaining([
        {
          key: "root_request_error_diagnostic_version",
          value: { doubleValue: 1 },
        },
        {
          key: "vercel_request_id",
          value: { stringValue: "iad1::fixture-1794075870712-0123456789ab" },
        },
        {
          key: "root_render_source",
          value: { stringValue: "react-server-components" },
        },
        { key: "root_error_kind", value: { stringValue: "TypeError" } },
        { key: "error_digest", value: { stringValue: "1234567890" } },
      ]),
    );
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException.mock.calls[0][2]).toMatchObject({
      vercel_request_id: "iad1::fixture-1794075870712-0123456789ab",
      root_request_error_diagnostic_version: 1,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toMatch(/SYNTHETIC_|root failed/);
  });
  it.each(["GET", "POST"])(
    "exports shared-chat %s correlation without the share identifier through native and buffered logs",
    async (method) => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      onRequestError(
        Object.assign(new Error("shared page failed"), {
          digest: "1234567890",
          name: method === "POST" ? "TokenRefreshError" : "Error",
        }),
        {
          path: "/share/SYNTHETIC_SHARE_ID?code=SYNTHETIC_CODE#SYNTHETIC_FRAGMENT",
          method,
          headers: {
            "x-vercel-id": "iad1::fixture-1794075870712-0123456789ab",
            cookie: "SYNTHETIC_COOKIE",
          },
        },
        {
          routePath: "/share/[shareId]/page",
          routeType: method === "POST" ? "action" : "render",
          routerKind: "App Router",
          renderSource: "react-server-components",
          revalidateReason: undefined,
        },
      );
      await flushPostHogLogs();
      const body = readOtlpBody(jest.mocked(global.fetch).mock.calls[0][1]);
      expect(body).not.toContain("SYNTHETIC_");
      const records = JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords;
      expect(records).toHaveLength(1);
      expect(records[0].attributes).toEqual(
        expect.arrayContaining([
          { key: "path", value: { stringValue: "/share/[shareId]" } },
          {
            key: "root_request_error_diagnostic_version",
            value: { doubleValue: 1 },
          },
          { key: "error_digest", value: { stringValue: "1234567890" } },
          { key: "method", value: { stringValue: method } },
          {
            key: "root_error_kind",
            value: {
              stringValue: method === "POST" ? "TokenRefreshError" : "Error",
            },
          },
        ]),
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({
        path: "/share/[shareId]",
        method,
        root_request_error_diagnostic_version: 1,
      });
      expect(String(warn.mock.calls[0][0])).not.toContain("SYNTHETIC_");
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException.mock.calls[0][2].path).toBe(
        "/share/[shareId]",
      );
    },
  );

  it.each([
    [
      "/c/SYNTHETIC_CHAT_ID/",
      "/c/[id]",
      "action",
      "App Router",
      "/(chat)/c/[id]/page",
      "POST",
    ],
    [
      "/c/SYNTHETIC_CHAT_ID",
      "/c/[id]",
      "proxy",
      "Pages Router",
      "/proxy",
      "POST",
    ],
    ["/", "/", "render", "App Router", "/(chat)/page", "POST"],
    [
      "/api/agent/status",
      "/api/agent/status",
      "route",
      "App Router",
      "/api/agent/status/route",
      "POST",
    ],
    [
      "/desktop-login",
      "/desktop-login",
      "route",
      "App Router",
      "/desktop-login/route",
      "GET",
    ],
    [
      "/desktop-login",
      "/desktop-login",
      "proxy",
      "Pages Router",
      "/proxy",
      "GET",
    ],
  ] as const)(
    "exports %s correlation as %s once without request contents (%s)",
    async (path, safePath, routeType, routerKind, routePath, method) => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const error = Object.assign(new TypeError("core request failed"), {
        digest: "1234567890",
        cause: Object.assign(new Error("store failed"), {
          code: "ECONNRESET",
          status: 503,
        }),
      });
      onRequestError(
        error,
        {
          path: `${path}?chatId=SYNTHETIC_CHAT_ID&code=SYNTHETIC_CODE#SYNTHETIC_FRAGMENT`,
          method,
          headers: {
            "x-vercel-id": "iad1::fixture-1794426146963-b68e429d9b2f",
            cookie: "SYNTHETIC_COOKIE",
            authorization: "Bearer SYNTHETIC_TOKEN",
          },
        },
        { routePath, routeType, routerKind, revalidateReason: undefined },
      );
      await flushPostHogLogs();

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const body = readOtlpBody(jest.mocked(global.fetch).mock.calls[0][1]);
      expect(body).not.toContain("SYNTHETIC_");
      const records = JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords;
      expect(records).toHaveLength(1);
      expect(records[0].attributes).toEqual(
        expect.arrayContaining([
          { key: "path", value: { stringValue: safePath } },
          { key: "method", value: { stringValue: method } },
          { key: "route_type", value: { stringValue: routeType } },
          {
            key: "root_request_error_diagnostic_version",
            value: { doubleValue: 1 },
          },
          { key: "root_error_kind", value: { stringValue: "TypeError" } },
          { key: "root_cause_code", value: { stringValue: "ECONNRESET" } },
          {
            key: "vercel_request_id",
            value: { stringValue: "iad1::fixture-1794426146963-b68e429d9b2f" },
          },
          { key: "error_digest", value: { stringValue: "1234567890" } },
          // The established export keeps its redacted original error fields.
          {
            key: "error_message",
            value: { stringValue: "core request failed" },
          },
        ]),
      );

      expect(warn).toHaveBeenCalledTimes(1);
      const receiptLine = String(warn.mock.calls[0][0]);
      expect(receiptLine).not.toMatch(
        /SYNTHETIC_|core request failed|store failed/,
      );
      expect(JSON.parse(receiptLine)).toMatchObject({
        event: "root_request_error_context",
        path: safePath,
        method,
        route_type: routeType,
        root_request_error_diagnostic_version: 1,
        root_error_kind: "TypeError",
        root_cause_code: "ECONNRESET",
        vercel_request_id: "iad1::fixture-1794426146963-b68e429d9b2f",
        error_digest: "1234567890",
      });

      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      const [exception, , properties] = mockCaptureException.mock.calls[0];
      expect(exception).toBeInstanceOf(Error);
      expect(exception.message).toBe("core request failed");
      expect(properties).toMatchObject({
        path: safePath,
        root_request_error_diagnostic_version: 1,
      });
      expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain(
        "SYNTHETIC_",
      );
    },
  );

  it("exports desktop authorization POST correlation once through the actual log sender and native receipt", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const result = onRequestError(
      Object.assign(new TypeError("redeem failed"), {
        digest: "1234567890",
        cause: Object.assign(new Error("store failed"), {
          code: "ECONNRESET",
          status: 503,
        }),
      }),
      {
        path: "/api/desktop/authorized-operation?id=SYNTHETIC_OPERATION#SYNTHETIC_FRAGMENT",
        method: "POST",
        headers: {
          "x-vercel-id": "iad1::fixture-1794424380724-0123456789ab",
          cookie: "SYNTHETIC_COOKIE",
          authorization: "Bearer SYNTHETIC_TOKEN",
        },
      },
      {
        routePath: "/api/desktop/authorized-operation/route",
        routeType: "route",
        routerKind: "App Router",
        revalidateReason: undefined,
      },
    );
    // The hook stays synchronous and leaves delivery to the existing buffer.
    expect(result).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
    await flushPostHogLogs();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const body = readOtlpBody(jest.mocked(global.fetch).mock.calls[0][1]);
    expect(body).not.toContain("SYNTHETIC_");
    const records = JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords;
    expect(records).toHaveLength(1);
    expect(records[0].attributes).toEqual(
      expect.arrayContaining([
        {
          key: "path",
          value: { stringValue: "/api/desktop/authorized-operation" },
        },
        { key: "method", value: { stringValue: "POST" } },
        { key: "route_type", value: { stringValue: "route" } },
        {
          key: "root_request_error_diagnostic_version",
          value: { doubleValue: 1 },
        },
        { key: "root_error_kind", value: { stringValue: "TypeError" } },
        { key: "root_cause_kind", value: { stringValue: "Error" } },
        { key: "root_cause_status", value: { doubleValue: 503 } },
        { key: "root_cause_code", value: { stringValue: "ECONNRESET" } },
        { key: "root_render_source", value: { stringValue: "unknown" } },
        {
          key: "vercel_request_id",
          value: { stringValue: "iad1::fixture-1794424380724-0123456789ab" },
        },
        { key: "error_digest", value: { stringValue: "1234567890" } },
      ]),
    );

    expect(warn).toHaveBeenCalledTimes(1);
    const receiptLine = String(warn.mock.calls[0][0]);
    expect(receiptLine).not.toMatch(/SYNTHETIC_|redeem failed|store failed/);
    const receipt = JSON.parse(receiptLine);
    const correlation = (fields: Record<string, unknown>) =>
      Object.fromEntries(
        [
          "path",
          "method",
          "root_request_error_diagnostic_version",
          "root_error_kind",
          "root_error_status",
          "root_error_status_shape",
          "root_error_code",
          "root_cause_kind",
          "root_cause_status",
          "root_cause_status_shape",
          "root_cause_code",
          "root_render_source",
          "vercel_request_id",
          "error_digest",
        ].map((key) => [key, fields[key]]),
      );
    expect(correlation(receipt)).toEqual({
      path: "/api/desktop/authorized-operation",
      method: "POST",
      root_request_error_diagnostic_version: 1,
      root_error_kind: "TypeError",
      root_error_status: null,
      root_error_status_shape: "absent",
      root_error_code: "none",
      root_cause_kind: "Error",
      root_cause_status: 503,
      root_cause_status_shape: "integer",
      root_cause_code: "ECONNRESET",
      root_render_source: "unknown",
      vercel_request_id: "iad1::fixture-1794424380724-0123456789ab",
      error_digest: "1234567890",
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(correlation(mockCaptureException.mock.calls[0][2])).toEqual(
      correlation(receipt),
    );
  });
});

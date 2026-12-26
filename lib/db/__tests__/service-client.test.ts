import { webcrypto } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { makeFunctionReference } from "convex/server";
import {
  createServiceConvexClient,
  createServiceFetch,
} from "../service-client";
import { verifyServiceArgs } from "../service-proof";
import {
  serviceTransportObserverKey,
  serviceTransportRuntime,
} from "../service-transport-observation";
import { registerServiceTransportObserver } from "../service-transport-observation.node";

const mockEmitPostHogLog = jest.fn();
jest.mock("../../posthog/logs", () => ({
  emitPostHogLog: (...args: unknown[]) => mockEmitPostHogLog(...args),
}));
jest.mock("convex/browser", () =>
  jest.requireActual("../../../node_modules/convex/dist/cjs/browser/index.js"),
);
const { Response: FetchResponse } = jest.requireActual(
  "next/dist/compiled/@edge-runtime/primitives/fetch",
);
Object.defineProperty(globalThis, "Response", {
  value: FetchResponse,
  configurable: true,
});
Object.defineProperty(globalThis, "crypto", {
  value: webcrypto,
  configurable: true,
});
const secret = "synthetic-credential-for-client-tests";
const deployment = "https://fixture.convex.cloud";
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

it.each(["query", "mutation", "action"] as const)(
  "redacts %s SDK serialization failures before transport",
  async (type) => {
    const transport = jest.fn();
    globalThis.fetch = transport;
    const client = createServiceConvexClient(deployment);
    const reference = makeFunctionReference<typeof type>("fixture:accept");
    let message = "";
    try {
      await client[type](reference as never, {
        serviceKey: secret,
        parts: [undefined],
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("undefined");
    expect(message).not.toContain(secret);
    expect(transport).not.toHaveBeenCalled();
  },
);

it.each(["query", "mutation", "action"] as const)(
  "signs real SDK %s wire arguments without changing results",
  async (type) => {
    let wire: Record<string, unknown> | undefined;
    globalThis.fetch = jest.fn(async (_input, init) => {
      wire = JSON.parse(String(init?.body)).args[0];
      return new Response(
        JSON.stringify({
          status: "success",
          value: { accepted: true },
          logLines: [],
        }),
      );
    });
    const client = createServiceConvexClient(deployment);
    const reference = makeFunctionReference<typeof type>("fixture:accept");
    await expect(
      client[type](reference as never, { serviceKey: secret, id: "control" }),
    ).resolves.toEqual({ accepted: true });
    expect(JSON.stringify(wire)).not.toContain(secret);
    expect(
      await verifyServiceArgs(
        { deployment, name: "fixture:accept", type },
        wire!,
        secret,
      ),
    ).toBe(true);
  },
);

it("preserves transient Cloudflare classification while removing credentials", async () => {
  globalThis.fetch = jest.fn(
    async () =>
      new Response(`<html>Cloudflare 520 upstream error ${secret}</html>`, {
        status: 520,
      }),
  );
  const client = createServiceConvexClient(deployment);
  const reference = makeFunctionReference<"query">("fixture:accept");
  const failure = await client
    .query(reference, { serviceKey: secret })
    .catch((error: Error) => error);
  expect(failure.message).toContain("Cloudflare 520");
  expect(failure.message).not.toContain(secret);
});

it("scrubs native validation diagnostics and SDK log lines before returning them", async () => {
  const transport = jest.fn(
    async () =>
      new Response(
        JSON.stringify({
          status: "error",
          errorMessage: `ArgumentValidationError serviceKey: "${secret}"`,
          logLines: [`key ${secret}`],
        }),
      ),
  );
  const wrapped = createServiceFetch(deployment, transport);
  const response = await wrapped(`${deployment}/api/mutation`, {
    method: "POST",
    body: JSON.stringify({
      path: "fixture:accept",
      format: "convex_encoded_json",
      args: [{ serviceKey: secret }],
    }),
  });
  const text = await response.text();
  expect(text).toContain("ArgumentValidationError");
  expect(text).not.toContain(secret);
});

describe("bounded RPC failure diagnostics", () => {
  let warning: jest.SpyInstance;
  const diagnostics = (event = "convex_service_rpc_failed") =>
    warning.mock.calls.flatMap(([line]) => {
      try {
        const value = JSON.parse(String(line));
        return value.event === event ? [value] : [];
      } catch {
        return [];
      }
    });
  const request = (path = "fixture:accept", serviceKey = secret) => ({
    method: "POST",
    headers: { authorization: "PRIVATE_HEADER" },
    body: JSON.stringify({
      path,
      format: "convex_encoded_json",
      args: [{ serviceKey, target: "PRIVATE_TARGET" }],
    }),
  });
  beforeEach(() => {
    warning = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    "9abc1234def56789-IAD",
    "PRIVATE_HEADER",
    "9abc1234def56789-IAD, another",
    "a".repeat(200),
  ])("retains only a validated CF-Ray on an HTTP failure (%s)", async (ray) => {
    const response = await createServiceFetch(
      deployment,
      jest.fn().mockResolvedValue(
        new Response(`Cloudflare 520 ${secret}`, {
          status: 520,
          headers: {
            "cf-ray": ray,
            "set-cookie": "PRIVATE_COOKIE",
            authorization: "PRIVATE_HEADER",
          },
        }),
      ),
    )(`${deployment}/api/query`, request());
    expect(response.status).toBe(520);
    expect(await response.text()).not.toContain(secret);
    expect(diagnostics()).toHaveLength(1);
    if (ray === "9abc1234def56789-IAD")
      expect(diagnostics()[0].cf_ray).toBe(ray);
    else expect(diagnostics()[0]).not.toHaveProperty("cf_ray");
    expect(JSON.stringify(diagnostics())).not.toMatch(
      /PRIVATE|synthetic-credential/,
    );
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("keeps the response Ray when its body resets and allows only known syscall labels", async () => {
    const failure = new TypeError("PRIVATE_ERROR", {
      cause: Object.assign(new Error("PRIVATE_CAUSE"), {
        code: "ECONNRESET",
        syscall: "read",
        address: "PRIVATE_ADDRESS",
      }),
    });
    const response = new Response("unused", {
      headers: { "cf-ray": "9abc1234def56789-ORD" },
    });
    jest.spyOn(response, "text").mockRejectedValue(failure);
    await expect(
      createServiceFetch(deployment, jest.fn().mockResolvedValue(response))(
        `${deployment}/api/query`,
        request(),
      ),
    ).rejects.toBe(failure);
    expect(diagnostics()).toEqual([
      expect.objectContaining({
        cf_ray: "9abc1234def56789-ORD",
        transport_syscall: "read",
        stage: "response_body",
      }),
    ]);
    expect(JSON.stringify(diagnostics())).not.toContain("PRIVATE");
  });

  it.each([
    [
      "localSandbox:listConnectionsForBackend",
      "string stop",
      "matched_non_error",
    ],
    [
      "localSandbox:resolveEnvironmentPreferenceForBackend",
      "error stop",
      "matched_error",
    ],
    [
      "localSandbox:listConnectionsForBackend",
      "same message race",
      "different",
    ],
    ["localSandbox:listConnectionsForBackend", "no stop", "active"],
    ["fixture:accept", "error stop", undefined],
  ] as const)(
    "compares the local lookup rejection before SDK wrapping (%s, %s)",
    async (path, scenario, expected) => {
      const controller = new AbortController();
      const reason =
        scenario === "string stop" ? "PRIVATE_STOP" : new Error("PRIVATE_STOP");
      const failure =
        scenario === "same message race" ? new Error("PRIVATE_STOP") : reason;
      globalThis.fetch = jest.fn(async () => {
        if (scenario !== "no stop") controller.abort(reason);
        throw failure;
      });
      const client = createServiceConvexClient(deployment, {
        signal: controller.signal,
      });
      const lookup = client.query(makeFunctionReference<"query">(path), {
        serviceKey: secret,
      });
      if (typeof failure === "string") {
        await expect(lookup).rejects.toThrow("PRIVATE_STOP");
      } else {
        await expect(lookup).rejects.toBe(failure);
      }
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(diagnostics()).toHaveLength(1);
      expect(diagnostics()[0].local_lookup_transport_abort_v1).toBe(expected);
      expect(JSON.stringify(diagnostics())).not.toMatch(
        /PRIVATE|synthetic-credential/,
      );
    },
  );

  it("attributes a real SDK failure while preserving signed arguments and redacted errors", async () => {
    let wire: Record<string, unknown> | undefined;
    globalThis.fetch = jest.fn(async (_input, init) => {
      wire = JSON.parse(String(init?.body)).args[0];
      return new Response(`Cloudflare 524 ${secret}`, { status: 524 });
    });
    const client = createServiceConvexClient(deployment);
    const failure = await client
      .query(makeFunctionReference<"query">("fixture:accept"), {
        serviceKey: secret,
        target: "PRIVATE_TARGET",
      })
      .catch((error: Error) => error);
    expect(failure.message).toContain("Cloudflare 524");
    expect(failure.message).not.toContain(secret);
    expect(
      await verifyServiceArgs(
        { deployment, name: "fixture:accept", type: "query" },
        wire!,
        secret,
      ),
    ).toBe(true);
    expect(diagnostics()).toEqual([
      expect.objectContaining({
        function_name: "fixture:accept",
        status_code: 524,
        reason: "http_5xx",
      }),
    ]);
    expect(JSON.stringify(diagnostics())).not.toMatch(
      /PRIVATE|synthetic-credential/,
    );
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([`${"a".repeat(129)}:accept`, `fixture:${secret}`])(
    "omits oversized or credential-bearing function labels",
    async (path) => {
      const failure = Object.assign(new Error("PRIVATE_ERROR"), {
        code: "PRIVATE_CODE",
      });
      await expect(
        createServiceFetch(deployment, jest.fn().mockRejectedValue(failure))(
          `${deployment}/api/query`,
          request(path),
        ),
      ).rejects.toBe(failure);
      expect(diagnostics()).toHaveLength(1);
      expect(diagnostics()[0]).not.toHaveProperty("function_name");
      expect(diagnostics()[0]).not.toHaveProperty("transport_code");
      expect(JSON.stringify(diagnostics())).not.toMatch(
        /PRIVATE|synthetic-credential/,
      );
    },
  );

  it.each(["query", "query_at_ts", "mutation", "action"])(
    "identifies one failed %s RPC without logging credentials or content",
    async (kind) => {
      const transport = jest.fn(
        async () =>
          new Response(`PRIVATE_BODY Cloudflare 524 ${secret}`, {
            status: 524,
          }),
      );
      const response = await createServiceFetch(deployment, transport)(
        `${deployment}/api/${kind}`,
        request(),
      );
      expect(response.status).toBe(524);
      expect(await response.text()).toBe(
        "PRIVATE_BODY Cloudflare 524 [Redacted]",
      );
      expect(transport).toHaveBeenCalledTimes(1);
      expect(diagnostics()).toEqual([
        expect.objectContaining({
          rpc_kind: kind === "query_at_ts" ? "query" : kind,
          function_name: "fixture:accept",
          stage: "request",
          reason: "http_5xx",
          status_code: 524,
          transport_elapsed_ms: expect.any(Number),
        }),
      ]);
      const logged = JSON.stringify(diagnostics());
      for (const canary of [
        secret,
        "PRIVATE_TARGET",
        "PRIVATE_HEADER",
        "PRIVATE_BODY",
        deployment,
      ]) {
        expect(logged).not.toContain(canary);
      }
    },
  );

  it("preserves the exact transport rejection and omits an unsafe function label", async () => {
    const failure = new TypeError("PRIVATE_ERROR", {
      cause: Object.assign(new Error("PRIVATE_CAUSE"), { code: "ECONNRESET" }),
    });
    const transport = jest.fn().mockRejectedValue(failure);
    await expect(
      createServiceFetch(deployment, transport)(
        `${deployment}/api/query`,
        request("PRIVATE FUNCTION URL?secret"),
      ),
    ).rejects.toBe(failure);
    expect(diagnostics()).toEqual([
      expect.objectContaining({
        reason: "transport_error",
        stage: "request",
        transport_code: "ECONNRESET",
      }),
    ]);
    expect(diagnostics()[0]).not.toHaveProperty("function_name");
    expect(JSON.stringify(diagnostics())).not.toMatch(
      /PRIVATE|synthetic-credential/,
    );
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("identifies body-read failure and preserves the original error", async () => {
    const failure = Object.assign(new Error("PRIVATE_BODY_FAILURE"), {
      code: "UND_ERR_BODY_TIMEOUT",
    });
    const response = new Response("unused");
    jest.spyOn(response, "text").mockRejectedValue(failure);
    await expect(
      createServiceFetch(deployment, jest.fn().mockResolvedValue(response))(
        `${deployment}/api/action`,
        request(),
      ),
    ).rejects.toBe(failure);
    expect(diagnostics()).toEqual([
      expect.objectContaining({
        stage: "response_body",
        reason: "transport_error",
        transport_code: "UND_ERR_BODY_TIMEOUT",
      }),
    ]);
    expect(JSON.stringify(diagnostics())).not.toContain("PRIVATE_BODY_FAILURE");
  });

  it("attempts diagnostics once and preserves a 5xx body failure even if logging throws", async () => {
    const failure = new Error("original response failure");
    const response = new Response("unused", { status: 503 });
    jest.spyOn(response, "text").mockRejectedValue(failure);
    warning.mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    await expect(
      createServiceFetch(deployment, jest.fn().mockResolvedValue(response))(
        `${deployment}/api/query`,
        request(),
      ),
    ).rejects.toBe(failure);
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it.each([200, 400, 403, 429])(
    "leaves HTTP%s quiet and unchanged",
    async (status) => {
      const response = await createServiceFetch(
        deployment,
        jest.fn().mockResolvedValue(new Response('{"value":"ok"}', { status })),
      )(`${deployment}/api/query`, request());
      expect(response.status).toBe(status);
      expect(await response.text()).toBe('{"value":"ok"}');
      expect(warning).not.toHaveBeenCalled();
    },
  );

  describe("Cloudflare DNS error on a signed query", () => {
    const production = "https://convex.haiusercontent.com";
    const path = "localSandbox:listConnectionsForBackend";
    const html =
      "<html><title>DNS resolution error | convex.haiusercontent.com | Cloudflare</title><h1>Error 1001</h1>PRIVATE_BODY</html>";
    const observe = async ({
      origin = production,
      endpoint = "query",
      init = request(path),
      status = 409,
      failSink = false,
    }: {
      origin?: string;
      endpoint?: string;
      init?: RequestInit;
      status?: number;
      failSink?: boolean;
    } = {}) => {
      const info = jest.spyOn(console, "info").mockImplementation(() => {
        if (failSink) throw new Error("PRIVATE_LOGGER");
      });
      const page = new Response(html, {
        status,
        headers: { "content-type": "text/html" },
      });
      const transport = jest.fn().mockResolvedValue(page);
      const response = await createServiceFetch(origin, transport)(
        origin + "/api/" + endpoint,
        init,
      );
      expect(transport).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(status);
      expect(await response.text()).toBe(html);
      expect(JSON.stringify([warning.mock.calls, info.mock.calls])).not.toMatch(
        /PRIVATE|synthetic-credential/,
      );
      return info.mock.calls.map(([line]) => JSON.parse(line));
    };

    it.each([false, true])(
      "identifies only the read and preserves the page (sink fails %s)",
      async (failSink) => {
        expect(await observe({ failSink })).toStrictEqual([
          {
            event: "convex_service_query_dns_error",
            diagnostic_version: 1,
            function_name: path,
          },
        ]);
      },
    );
    it.each([
      ["other origin", { origin: deployment }],
      ["timestamped read", { endpoint: "query_at_ts" }],
      ["mutation", { endpoint: "mutation" }],
      ["unknown path", { init: request(path + "V2") }],
      [
        "unsigned",
        {
          init: {
            method: "POST",
            body: JSON.stringify({
              format: "convex_encoded_json",
              path,
              args: [{}],
            }),
          },
        },
      ],
      ["non-POST", { init: { ...request(path), method: "PUT" } }],
      ["another status", { status: 403 }],
      ["aborted", { init: { ...request(path), signal: AbortSignal.abort() } }],
      [
        "Browser read with its own failure receipt",
        { init: request("browserHandoffs:getForBackend") },
      ],
    ] as const)("leaves %s out", async (_, options) => {
      expect(await observe(options)).toEqual([]);
    });
  });

  describe("HTTP 520 query observation", () => {
    const production = "https://convex.haiusercontent.com";
    const path = "findingReports:list";
    const observe = async ({
      origin = production,
      endpoint = "query",
      init = request(path),
      status = 520,
      retryAfter,
      unreadable = false,
      loggerFails = false,
    }: {
      origin?: string;
      endpoint?: string;
      init?: RequestInit;
      status?: number;
      retryAfter?: string;
      unreadable?: boolean;
      loggerFails?: boolean;
    } = {}) => {
      const info = jest.spyOn(console, "info").mockImplementation(() => {
        if (loggerFails) throw new Error("PRIVATE_LOGGER");
      });
      const page = new Response("PRIVATE_BODY", { status });
      if (retryAfter !== undefined) page.headers.set("Retry-After", retryAfter);
      if (unreadable)
        jest.spyOn(page.headers, "has").mockImplementation(() => {
          throw new Error("PRIVATE_HEADER");
        });
      const transport = jest.fn().mockResolvedValue(page);
      const response = await createServiceFetch(origin, transport)(
        origin + "/api/" + endpoint,
        init,
      );
      expect(transport).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(status);
      expect(await response.text()).toBe("PRIVATE_BODY");
      expect(diagnostics()).toHaveLength(1);
      expect(JSON.stringify([warning.mock.calls, info.mock.calls])).not.toMatch(
        /PRIVATE|synthetic-credential/,
      );
      return info.mock.calls.map(([line]) => JSON.parse(line));
    };
    it.each([undefined, "", "PRIVATE_GUIDANCE"])(
      "keeps only Retry-After presence for schedules (%p)",
      async (retryAfter) => {
        expect(await observe({ retryAfter })).toStrictEqual([
          {
            event: "convex_service_query_520_observed",
            diagnostic_version: 1,
            function_name: path,
            retry_after: retryAfter !== undefined,
          },
        ]);
      },
    );
    it.each([
      ["other deployment", { origin: deployment }],
      ["mutation", { endpoint: "mutation" }],
      ["timestamped query", { endpoint: "query_at_ts" }],
      ["other function", { init: request(path + "V2") }],
      [
        "unsigned",
        {
          init: {
            method: "POST",
            body: JSON.stringify({
              format: "convex_encoded_json",
              path,
              args: [{}],
            }),
          },
        },
      ],
      ["wrong method", { init: { ...request(path), method: "PUT" } }],
      ["different status", { status: 502 }],
      [
        "aborted request",
        { init: { ...request(path), signal: AbortSignal.abort() } },
      ],
      ["unreadable header", { unreadable: true }],
    ] as const)("omits the observation for %s", async (_, options) => {
      expect(await observe(options)).toEqual([]);
    });
    it("preserves the 520 when the diagnostic sink fails", async () => {
      expect(await observe({ loggerFails: true })).toHaveLength(1);
    });
  });

  describe("observed Schedules read HTTP 500", () => {
    const accessPath = "userSuspensions:getActiveChatAccessBlockByUser";
    const listPath = "findingReports:list";
    const internalError = `{"code":"InternalServerError","message":"Your request couldn't be completed. Try again later."}`;
    const both = {
      "retry-after": "PRIVATE_RETRY_AFTER",
      "cf-mitigated": "PRIVATE_MITIGATION",
    };
    /** One real wrapped RPC; asserts the unchanged outcome and first receipt. */
    const observe = async ({
      endpoint = "query",
      init = request(listPath),
      status = 500,
      headers = {},
      body = internalError,
      observed = true,
      unreadable = false,
      loggerFails = false,
    }: {
      endpoint?: string;
      init?: RequestInit;
      status?: number;
      headers?: Record<string, string>;
      body?: string;
      observed?: boolean;
      unreadable?: boolean;
      loggerFails?: boolean;
    } = {}) => {
      const info = jest.spyOn(console, "info").mockImplementation(() => {
        if (loggerFails) throw new Error("PRIVATE_LOGGER");
      });
      const upstream = new Response(body, { status, headers });
      const readBody = jest.spyOn(upstream, "text");
      if (unreadable)
        jest.spyOn(upstream.headers, "has").mockImplementation((name) => {
          if (name === "cf-mitigated") throw new Error("PRIVATE_HEADER");
          return false;
        });
      const transport = jest.fn().mockResolvedValue(upstream);
      const response = await createServiceFetch(
        deployment,
        transport,
        undefined,
        undefined,
        observed ? () => undefined : undefined,
      )(`${deployment}/api/${endpoint}`, init);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(readBody).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(status);
      expect(await response.text()).toBe(body);
      expect(diagnostics()).toHaveLength(1);
      expect(JSON.stringify([warning.mock.calls, info.mock.calls])).not.toMatch(
        /PRIVATE|synthetic-credential/,
      );
      return info.mock.calls.map(([line]) => JSON.parse(line));
    };
    const observation = {
      event: "convex_service_query_500_observed",
      diagnostic_version: 1,
      function_name: listPath,
      response_kind: "convex_internal_error",
      retry_after: false,
      cf_mitigated: false,
    };

    it.each([accessPath, listPath])(
      "records the exact internal reply on %s without retrying",
      async (path) => {
        expect(await observe({ init: request(path) })).toStrictEqual([
          { ...observation, function_name: path },
        ]);
      },
    );

    it.each([
      [{ "retry-after": "" }, true, false],
      [{ "cf-mitigated": "" }, false, true],
      [both, true, true],
    ])(
      "keeps only guidance and mitigation presence (%j)",
      async (headers, retryAfter, mitigated) => {
        expect(await observe({ headers })).toStrictEqual([
          { ...observation, retry_after: retryAfter, cf_mitigated: mitigated },
        ]);
      },
    );

    it.each([
      ["another body", "PRIVATE_BODY"],
      ["an empty body", ""],
      [
        "a richer JSON body",
        `{"code":"InternalServerError","message":"Your request couldn't be completed. Try again later.","detail":"PRIVATE_DETAIL"}`,
      ],
      ["surrounding text", `${internalError}\nPRIVATE_SUFFIX`],
    ])("classifies %s only as other", async (_label, body) => {
      expect(await observe({ body })).toStrictEqual([
        { ...observation, response_kind: "other" },
      ]);
    });

    it("omits both presence fields when either header is unreadable", async () => {
      const {
        retry_after: _retryAfter,
        cf_mitigated: _mitigated,
        ...rest
      } = observation;
      expect(await observe({ unreadable: true })).toStrictEqual([rest]);
    });

    it("preserves the 500 when the diagnostic sink fails", async () => {
      expect(await observe({ loggerFails: true })).toHaveLength(1);
    });

    it.each([
      ["a read without an observer", { observed: false }],
      ["another function", { init: request("findingReports:readRun") }],
      [
        "the other suspension read",
        { init: request("userSuspensions:getActiveByUser") },
      ],
      ["a mutation", { endpoint: "mutation" }],
      ["a timestamped query", { endpoint: "query_at_ts" }],
      ["a non-POST query", { init: { ...request(listPath), method: "PUT" } }],
      ["another status", { status: 503 }],
      [
        "an unsigned query",
        {
          init: {
            method: "POST",
            body: JSON.stringify({
              format: "convex_encoded_json",
              path: listPath,
              args: [{}],
            }),
          },
        },
      ],
    ])("omits the observation for %s", async (_label, options) => {
      expect(await observe(options)).toEqual([]);
    });

    it("keeps the failure receipt and error when the body is unreadable", async () => {
      const info = jest.spyOn(console, "info").mockImplementation(() => {});
      const failure = new TypeError("terminated");
      const upstream = new Response(internalError, { status: 500 });
      jest.spyOn(upstream, "text").mockRejectedValue(failure);
      const transport = jest.fn().mockResolvedValue(upstream);
      await expect(
        createServiceFetch(
          deployment,
          transport,
          undefined,
          undefined,
          () => undefined,
        )(`${deployment}/api/query`, request(listPath)),
      ).rejects.toBe(failure);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(diagnostics()).toMatchObject([
        { reason: "http_5xx", status_code: 500, function_name: listPath },
      ]);
      expect(info).not.toHaveBeenCalled();
    });
  });

  describe("signed query HTTP 503 edge header presence", () => {
    const keys = ["query_503_retry_after_v1", "query_503_cf_mitigated_v1"];
    const both = {
      "retry-after": "PRIVATE_RETRY_AFTER",
      "cf-mitigated": "PRIVATE_MITIGATION",
    };
    let info: jest.SpyInstance;
    let error: jest.SpyInstance;
    beforeEach(() => {
      info = jest.spyOn(console, "info").mockImplementation(() => undefined);
      error = jest.spyOn(console, "error").mockImplementation(() => undefined);
      mockEmitPostHogLog.mockReset();
    });
    /** One real wrapped RPC; asserts the unchanged outcome and single receipt. */
    const receiptFor = async (
      headers: Record<string, string>,
      { status = 503, endpoint = "query", init = request() } = {},
      prepare?: (upstream: Response) => void,
    ) => {
      const upstream = new Response("PRIVATE_BODY unavailable", {
        status,
        headers,
      });
      prepare?.(upstream);
      const transport = jest.fn().mockResolvedValue(upstream);
      const response = await createServiceFetch(deployment, transport)(
        `${deployment}/api/${endpoint}`,
        init,
      );
      expect(transport).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(status);
      expect(await response.text()).toBe("PRIVATE_BODY unavailable");
      expect(warning).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(mockEmitPostHogLog).not.toHaveBeenCalled();
      expect(JSON.stringify(warning.mock.calls)).not.toMatch(
        /PRIVATE|synthetic-credential/,
      );
      const [receipt] = diagnostics();
      expect(receipt).toMatchObject({
        stage: "request",
        reason: "http_5xx",
        status_code: status,
      });
      return receipt;
    };

    it.each([
      [{}, false, false],
      [{ "retry-after": "" }, true, false],
      [{ "cf-mitigated": "" }, false, true],
      [both, true, true],
    ])(
      "adds only header presence to a signed POST query 503 receipt (%j)",
      async (headers, retryAfter, mitigated) => {
        const receipt = await receiptFor(headers);
        expect(receipt).toMatchObject({
          rpc_kind: "query",
          function_name: "fixture:accept",
        });
        expect(receipt.query_503_retry_after_v1).toBe(retryAfter);
        expect(receipt.query_503_cf_mitigated_v1).toBe(mitigated);
      },
    );

    const unsigned = {
      ...request(),
      body: JSON.stringify({
        path: "fixture:accept",
        format: "convex_encoded_json",
        args: [{ target: "PRIVATE_TARGET" }],
      }),
    };
    it.each([
      ["HTTP 500 query", { status: 500 }],
      ["HTTP 502 query", { status: 502 }],
      ["HTTP 504 query", { status: 504 }],
      ["HTTP 520 query", { status: 520 }],
      ["mutation", { endpoint: "mutation" }],
      ["action", { endpoint: "action" }],
      ["query_at_ts", { endpoint: "query_at_ts" }],
      ["unsigned query", { init: unsigned }],
      ["non-POST query", { init: { ...request(), method: "PUT" } }],
    ])("omits header presence from a %s receipt", async (_label, options) => {
      const receipt = await receiptFor(both, options);
      for (const key of keys) expect(receipt).not.toHaveProperty(key);
    });

    it("omits both fields and keeps the original outcome when header access throws", async () => {
      const receipt = await receiptFor(both, {}, (upstream) => {
        Object.defineProperty(upstream, "headers", {
          value: new Proxy(upstream.headers, {
            get: () => {
              throw new Error("PRIVATE_HEADER_ACCESS");
            },
          }),
        });
      });
      for (const key of keys) expect(receipt).not.toHaveProperty(key);
      expect(receipt).not.toHaveProperty("cf_ray");
    });
  });

  describe("browser handoff safety-read rejections", () => {
    const safetyReads = [
      "browserHandoffs:getForBackend",
      "browserHandoffs:getExitNotesForBackend",
    ];
    const ray = "9abc1234def56789-IAD";
    const applicationError = (body: Record<string, unknown>, status = 200) =>
      new Response(JSON.stringify({ status: "error", logLines: [], ...body }), {
        status,
        headers: { "cf-ray": ray },
      });
    /** Reject response, argument and credential canaries in every warning attempt. */
    const expectPrivate = () => {
      const logged = JSON.stringify(warning.mock.calls);
      for (const canary of [secret, "PRIVATE", deployment])
        expect(logged).not.toContain(canary);
    };
    const readThroughSdk = (name: string) =>
      createServiceConvexClient(deployment)
        .query(makeFunctionReference<"query">(name), {
          serviceKey: secret,
          target: "PRIVATE_TARGET",
        })
        .catch((error: Error) => error);

    it.each(
      safetyReads.flatMap((name) =>
        [400, 403, 429].map((status) => [name, status] as const),
      ),
    )(
      "reports one real SDK %s HTTP%s rejection and preserves its error",
      async (name, status) => {
        globalThis.fetch = jest.fn(
          async () =>
            new Response(`PRIVATE_BODY ${secret} rejected`, {
              status,
              headers: { "cf-ray": ray, "set-cookie": "PRIVATE_COOKIE" },
            }),
        );
        const failure = await readThroughSdk(name);
        expect(failure).toBeInstanceOf(Error);
        expect(failure.name).toBe("Error");
        expect(failure.message).toBe("PRIVATE_BODY [Redacted] rejected");
        expect(diagnostics()).toEqual([
          {
            event: "convex_service_rpc_failed",
            browser_handoff_read_diagnostic_version: 1,
            client_instance_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
            rpc_kind: "query",
            function_name: name,
            stage: "request",
            reason: "http_4xx",
            transport_observation: "unavailable",
            cf_ray: ray,
            status_code: status,
            transport_elapsed_ms: expect.any(Number),
          },
        ]);
        expectPrivate();
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      },
    );

    it.each(safetyReads)(
      "records bounded edge evidence for a real SDK %s HTTP502 rejection",
      async (name) => {
        globalThis.fetch = jest.fn(
          async () =>
            new Response(`PRIVATE_BODY ${secret} unavailable`, {
              status: 502,
              headers: {
                "cf-ray": ray,
                "content-type": "text/html; charset=UTF-8",
                "set-cookie": "PRIVATE_COOKIE",
              },
            }),
        );
        const failure = await readThroughSdk(name);
        expect(failure).toBeInstanceOf(Error);
        expect(failure.name).toBe("Error");
        expect(failure.message).toBe("PRIVATE_BODY [Redacted] unavailable");
        expect(diagnostics()).toEqual([
          {
            event: "convex_service_rpc_failed",
            browser_handoff_read_diagnostic_version: 1,
            browser_handoff_502_response_type_v1: "html",
            browser_handoff_502_retry_after_v1: false,
            browser_handoff_502_cf_mitigated_v1: false,
            client_instance_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
            rpc_kind: "query",
            function_name: name,
            stage: "request",
            reason: "http_5xx",
            transport_observation: "unavailable",
            cf_ray: ray,
            status_code: 502,
            transport_elapsed_ms: expect.any(Number),
          },
        ]);
        expectPrivate();
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      },
    );

    it.each(
      safetyReads.flatMap((name) => [
        [
          name,
          "generic",
          {
            errorMessage: `[Request ID: 0123456789abcdef] Server Error PRIVATE_MESSAGE ${secret}`,
          },
          {
            name: "Error",
            message:
              "[Request ID: 0123456789abcdef] Server Error PRIVATE_MESSAGE [Redacted]",
          },
          { backend_request_id: "0123456789abcdef", error_data_present: false },
        ] as const,
        [
          name,
          "ConvexError",
          {
            errorMessage: `PRIVATE_MESSAGE ${secret}`,
            errorData: { reason: "PRIVATE_DATA", serviceKey: secret },
          },
          {
            name: "ConvexError",
            message: "PRIVATE_MESSAGE [Redacted]",
            data: { reason: "PRIVATE_DATA", serviceKey: "[Redacted]" },
          },
          { error_data_present: true },
        ] as const,
      ]),
    )(
      "reports a real SDK %s HTTP200 %s application error once",
      async (name, _kind, body, thrown, fields) => {
        globalThis.fetch = jest.fn(async () => applicationError(body));
        const failure = await readThroughSdk(name);
        expect(failure).toMatchObject(thrown);
        if (thrown.name === "Error") expect(failure).not.toHaveProperty("data");
        expect(diagnostics()).toEqual([
          {
            event: "convex_service_rpc_failed",
            browser_handoff_read_diagnostic_version: 1,
            client_instance_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
            rpc_kind: "query",
            function_name: name,
            stage: "response_body",
            reason: "application_error",
            transport_observation: "unavailable",
            cf_ray: ray,
            status_code: 200,
            transport_elapsed_ms: expect.any(Number),
            ...fields,
          },
        ]);
        expectPrivate();
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      },
    );

    it.each(safetyReads)(
      "keeps a successful real SDK %s read quiet and unchanged",
      async (name) => {
        globalThis.fetch = jest.fn(
          async () =>
            new Response(
              JSON.stringify({
                status: "success",
                value: { state: "PRIVATE_STATE", notes: [] },
                logLines: [],
              }),
            ),
        );
        await expect(readThroughSdk(name)).resolves.toEqual({
          state: "PRIVATE_STATE",
          notes: [],
        });
        expect(warning).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["[Request ID: 0123456789abcdef] Server Error", "0123456789abcdef"],
      [
        `[Request ID: fedcba9876543210]${"PRIVATE".repeat(5000)}`,
        "fedcba9876543210",
      ],
      ["[Request ID: 0123456789ABCDEF] Server Error", undefined],
      ["[Request ID: 0123456789abcde] Server Error", undefined],
      ["[Request ID: 0123456789abcdef0] Server Error", undefined],
      [" [Request ID: 0123456789abcdef] Server Error", undefined],
      ["[request id: 0123456789abcdef] Server Error", undefined],
      ["[Request ID: 0123456789abcdef\n] PRIVATE", undefined],
      ["[Request ID: PRIVATE_LABEL_01] Server Error", undefined],
      ["PRIVATE_MESSAGE [Request ID: 0123456789abcdef]", undefined],
      [`${"x".repeat(300)}[Request ID: 0123456789abcdef]`, undefined],
      [{ requestId: "0123456789abcdef", detail: "PRIVATE_MESSAGE" }, undefined],
      [42, undefined],
    ])(
      "keeps only an anchored public request receipt (%#)",
      async (errorMessage, receipt) => {
        const response = await createServiceFetch(
          deployment,
          jest.fn().mockResolvedValue(applicationError({ errorMessage })),
        )(`${deployment}/api/query`, request(safetyReads[0]));
        expect(response.status).toBe(200);
        expect(JSON.parse(await response.text()).status).toBe("error");
        expect(diagnostics()).toHaveLength(1);
        if (receipt) expect(diagnostics()[0].backend_request_id).toBe(receipt);
        else expect(diagnostics()[0]).not.toHaveProperty("backend_request_id");
        expectPrivate();
      },
    );

    it("rejects a request receipt that contains the service credential", async () => {
      const credential = "0123456789abcdef";
      await createServiceFetch(
        deployment,
        jest.fn().mockResolvedValue(
          applicationError({
            errorMessage: `[Request ID: ${credential}] Server Error`,
          }),
        ),
      )(`${deployment}/api/query`, {
        method: "POST",
        body: JSON.stringify({
          path: safetyReads[1],
          format: "convex_encoded_json",
          args: [{ serviceKey: credential }],
        }),
      });
      expect(diagnostics()).toEqual([
        expect.objectContaining({ reason: "application_error" }),
      ]);
      expect(diagnostics()[0]).not.toHaveProperty("backend_request_id");
      expect(JSON.stringify(warning.mock.calls)).not.toContain(credential);
    });

    it.each([
      [undefined, false],
      [null, true],
      ["PRIVATE_DATA", true],
      [{ nested: ["PRIVATE_DATA"] }, true],
    ])(
      "reports only whether application error data %p was present",
      async (errorData, present) => {
        await createServiceFetch(
          deployment,
          jest
            .fn()
            .mockResolvedValue(
              applicationError({ errorMessage: "PRIVATE_MESSAGE", errorData }),
            ),
        )(`${deployment}/api/query`, request(safetyReads[0]));
        expect(diagnostics()).toEqual([
          expect.objectContaining({ error_data_present: present }),
        ]);
        expectPrivate();
      },
    );

    it.each([
      ["query", "browserHandoffs:getForBackend", true],
      ["query_at_ts", "browserHandoffs:getExitNotesForBackend", true],
      ["query", "browserHandoffs:getForBackendExtra", false],
      ["query", "browserHandoffs:getExitNotesForBackend_v2", false],
      ["query", "xbrowserHandoffs:getForBackend", false],
      ["query", "BrowserHandoffs:getForBackend", false],
      ["query", "agentGoals:getForBackend", false],
      ["query", "settlementReceipts:getForBackend", false],
      ["mutation", "browserHandoffs:getForBackend", false],
      ["action", "browserHandoffs:getExitNotesForBackend", false],
    ])(
      "limits new rejection diagnostics to exact safety queries (%s %s)",
      async (kind, name, reported) => {
        for (const response of [
          new Response(`PRIVATE_BODY ${secret}`, { status: 400 }),
          applicationError({
            errorMessage: "[Request ID: 0123456789abcdef] PRIVATE_MESSAGE",
          }),
        ]) {
          warning.mockClear();
          const result = await createServiceFetch(
            deployment,
            jest.fn().mockResolvedValue(response),
          )(`${deployment}/api/${kind}`, request(name));
          expect(result.status).toBe(response.status);
          expect(await result.text()).not.toContain(secret);
          expect(diagnostics()).toEqual(
            reported
              ? [
                  expect.objectContaining({
                    rpc_kind: "query",
                    function_name: name,
                    reason:
                      response.status === 400
                        ? "http_4xx"
                        : "application_error",
                  }),
                ]
              : [],
          );
          expectPrivate();
        }
      },
    );

    it("keeps an HTTP 560 application error as one 5xx diagnostic", async () => {
      const response = await createServiceFetch(
        deployment,
        jest.fn().mockResolvedValue(
          applicationError(
            {
              errorMessage: "[Request ID: 0123456789abcdef] PRIVATE_MESSAGE",
              errorData: "PRIVATE_DATA",
            },
            560,
          ),
        ),
      )(`${deployment}/api/query`, request(safetyReads[0]));
      expect(response.status).toBe(560);
      expect(diagnostics()).toEqual([
        expect.objectContaining({
          browser_handoff_read_diagnostic_version: 1,
          reason: "http_5xx",
          status_code: 560,
        }),
      ]);
      expect(diagnostics()[0]).not.toHaveProperty("backend_request_id");
      expect(diagnostics()[0]).not.toHaveProperty("error_data_present");
    });

    it("keeps a 4xx body-read failure as one diagnostic and preserves the error", async () => {
      const failure = Object.assign(new Error("PRIVATE_BODY_FAILURE"), {
        code: "ECONNRESET",
      });
      const response = new Response("unused", { status: 403 });
      jest.spyOn(response, "text").mockRejectedValue(failure);
      const transport = jest.fn().mockResolvedValue(response);
      await expect(
        createServiceFetch(deployment, transport)(
          `${deployment}/api/query`,
          request(safetyReads[1]),
        ),
      ).rejects.toBe(failure);
      expect(diagnostics()).toEqual([
        expect.objectContaining({
          reason: "http_4xx",
          stage: "request",
          status_code: 403,
        }),
      ]);
      expect(transport).toHaveBeenCalledTimes(1);
      expectPrivate();
    });

    it.each([
      () => new Response(`PRIVATE_BODY ${secret}`, { status: 400 }),
      () =>
        applicationError({
          errorMessage: "[Request ID: 0123456789abcdef] PRIVATE_MESSAGE",
        }),
    ])(
      "preserves the real SDK rejection when the diagnostic logger throws (%#)",
      async (respond) => {
        warning.mockImplementation(() => {
          throw new Error("logger unavailable");
        });
        globalThis.fetch = jest.fn(async () => respond());
        const failure = await readThroughSdk(safetyReads[0]);
        expect(failure.message).toMatch(/PRIVATE_(BODY|MESSAGE)/);
        expect(failure.message).not.toContain("logger unavailable");
        expect(warning).toHaveBeenCalledTimes(1);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe("public backend error receipts", () => {
    const receipt = "[Request ID: 0123456789abcdef] Server Error\n";
    const guard = `${receipt}Uncaught Error: Unauthorized: Invalid service request\n    at handler (PRIVATE_STACK)`;
    const readLimit = `${receipt}Uncaught Error: Too many bytes read in a single function execution (limit: 16777216 bytes). PRIVATE_HINT`;
    // The backend producer's caller-visible line (convex/lib/serviceFunctions.ts).
    const rejection = (label: string) =>
      `[WARN] '{"level":"warn","event":"service_proof_rejected","timestamp":"2026-11-16T16:04:34.714Z","diagnostic_version":1,"public_input_observation":"${label}"}'`;
    const body = (overrides: Record<string, unknown> = {}) => ({
      status: "error",
      errorMessage: guard,
      logLines: [
        `[WARN] '{"level":"warn","event":"other","detail":"PRIVATE_LOG"}'`,
        rejection("proof_expired"),
      ],
      ...overrides,
    });
    const expectPrivate = () => {
      const logged = JSON.stringify(warning.mock.calls);
      for (const canary of [secret, "PRIVATE", deployment])
        expect(logged).not.toContain(canary);
    };

    it.each(["query", "query_at_ts", "mutation", "action"])(
      "adds one closed label to a %s guard rejection without changing its response",
      async (kind) => {
        const transport = jest.fn(
          async () => new Response(JSON.stringify(body())),
        );
        const response = await createServiceFetch(deployment, transport)(
          `${deployment}/api/${kind}`,
          request(),
        );
        expect(response.status).toBe(200);
        expect(JSON.parse(await response.text())).toEqual(body());
        expect(transport).toHaveBeenCalledTimes(1);
        expect(diagnostics()).toEqual([
          expect.objectContaining({
            rpc_kind: kind === "query_at_ts" ? "query" : kind,
            function_name: "fixture:accept",
            reason: "application_error",
            status_code: 200,
            backend_request_id: "0123456789abcdef",
            service_error_diagnostic_version: 1,
            public_backend_error_kind: "invalid_service_request",
            service_proof_log_lines: "recognized",
            service_proof_rejection_lines: 1,
            public_input_observation: "proof_expired",
          }),
        ]);
        expect(diagnostics()[0]).not.toHaveProperty(
          "browser_handoff_read_diagnostic_version",
        );
        expectPrivate();
      },
    );

    it("keeps the real SDK guard error and reports an unavailable receipt", async () => {
      globalThis.fetch = jest.fn(
        async () => new Response(JSON.stringify(body({ logLines: undefined }))),
      );
      const failure = await createServiceConvexClient(deployment)
        .mutation(makeFunctionReference<"mutation">("fixture:accept"), {
          serviceKey: secret,
          target: "PRIVATE_TARGET",
        })
        .catch((error: Error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toBe(guard);
      expect(diagnostics()).toEqual([
        expect.objectContaining({
          service_proof_log_lines: "unavailable",
          client_instance_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
        }),
      ]);
      expect(diagnostics()[0]).not.toHaveProperty("public_input_observation");
      expectPrivate();
    });

    it("attributes a real SDK read-limit error without copying its text", async () => {
      globalThis.fetch = jest.fn(
        async () =>
          new Response(JSON.stringify(body({ errorMessage: readLimit }))),
      );
      const failure = await createServiceConvexClient(deployment)
        .query(makeFunctionReference<"query">("fixture:accept"), {
          serviceKey: secret,
          target: "PRIVATE_TARGET",
        })
        .catch((error: Error) => error);
      expect(failure.message).toBe(readLimit);
      expect(diagnostics()).toEqual([
        expect.objectContaining({
          rpc_kind: "query",
          function_name: "fixture:accept",
          reason: "application_error",
          backend_request_id: "0123456789abcdef",
          service_error_diagnostic_version: 1,
          public_backend_error_kind: "read_byte_limit",
        }),
      ]);
      // A read limit is not a proof rejection; its log lines stay unread.
      expect(diagnostics()[0]).not.toHaveProperty("service_proof_log_lines");
      expect(JSON.stringify(warning.mock.calls)).not.toContain("16777216");
      expectPrivate();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it("enriches the existing browser safety-read receipt instead of adding one", async () => {
      await createServiceFetch(
        deployment,
        jest.fn(async () => new Response(JSON.stringify(body()))),
      )(`${deployment}/api/query`, request("browserHandoffs:getForBackend"));
      expect(warning).toHaveBeenCalledTimes(1);
      expect(diagnostics()).toEqual([
        expect.objectContaining({
          browser_handoff_read_diagnostic_version: 1,
          public_input_observation: "proof_expired",
        }),
      ]);
    });

    it.each([
      ["a redacted", receipt.trim()],
      ["a private-payload", `${receipt}Uncaught Error: PRIVATE_MESSAGE`],
      [
        "a guard-like",
        `${receipt}Uncaught Error: PRIVATE Unauthorized: Invalid service request`,
      ],
    ])(
      "attributes a real SDK %s native error as unclassified with caller metadata",
      async (_name, errorMessage) => {
        globalThis.fetch = jest.fn(
          async () => new Response(JSON.stringify(body({ errorMessage }))),
        );
        const failure = await createServiceConvexClient(deployment)
          .mutation(makeFunctionReference<"mutation">("fixture:accept"), {
            serviceKey: secret,
            target: "PRIVATE_TARGET",
          })
          .catch((error: Error) => error);
        expect(failure.message).toBe(errorMessage);
        expect(diagnostics()).toEqual([
          expect.objectContaining({
            client_instance_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
            rpc_kind: "mutation",
            function_name: "fixture:accept",
            reason: "application_error",
            backend_request_id: "0123456789abcdef",
            service_error_diagnostic_version: 1,
            public_backend_error_kind: "unclassified",
            // A received public line, not this unknown error's cause.
            public_input_observation: "proof_expired",
          }),
        ]);
        expectPrivate();
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      [
        "an application error without a native receipt",
        body({ errorMessage: "PRIVATE Unauthorized: Invalid service request" }),
        200,
      ],
      [
        "a typed ConvexError with a native receipt",
        body({ errorData: { reason: "PRIVATE_DATA" } }),
        200,
      ],
      [
        "a success carrying a rejection line",
        {
          status: "success",
          value: null,
          logLines: [rejection("proof_expired")],
        },
        200,
      ],
      ["an HTTP 4xx guard response", body(), 403],
    ])("stays quiet for %s", async (_name, payload, status) => {
      const response = await createServiceFetch(
        deployment,
        jest.fn(async () => new Response(JSON.stringify(payload), { status })),
      )(`${deployment}/api/action`, request());
      expect(response.status).toBe(status);
      expect(warning).not.toHaveBeenCalled();
    });

    it.each([
      ["guard", guard],
      ["read-limit", readLimit],
    ])(
      "preserves the real SDK %s error when the logger throws",
      async (_name, errorMessage) => {
        warning.mockImplementation(() => {
          throw new Error("logger unavailable");
        });
        globalThis.fetch = jest.fn(
          async () => new Response(JSON.stringify(body({ errorMessage }))),
        );
        const failure = await createServiceConvexClient(deployment)
          .action(makeFunctionReference<"action">("fixture:accept"), {
            serviceKey: secret,
          })
          .catch((error: Error) => error);
        expect(failure.message).toBe(errorMessage);
        expect(warning).toHaveBeenCalledTimes(1);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe("service query proof timing receipt", () => {
    const name = "subagents:listForParentBackend";
    const reference = makeFunctionReference<"query">(name);
    const receipt = "[Request ID: 0123456789abcdef] Server Error";
    const issuedAt = 1_800_000_000_000;
    let clock: number;
    const errorBody = (overrides: Record<string, unknown> = {}) => ({
      status: "error",
      errorMessage: receipt,
      logLines: [],
      ...overrides,
    });
    // The proof timestamp is captured, then signed before dispatch; the
    // transport resolves headers after a further delay.
    const respond =
      (payload: unknown, { status = 200, headersAfter = 61_000.2 } = {}) =>
      async () => {
        clock += headersAfter;
        return new Response(JSON.stringify(payload), { status });
      };
    beforeEach(() => {
      mockEmitPostHogLog.mockReset();
      jest.spyOn(Date, "now").mockReturnValue(issuedAt);
      clock = 1_250.4;
      jest
        .spyOn(performance, "now")
        .mockReturnValueOnce(1_000)
        .mockImplementation(() => clock);
    });

    const timedPostQueries = [
      "subagents:getForBackend",
      "projects:getProjectForBackend",
      "browserHandoffs:getForBackend",
      "browserHandoffs:getExitNotesForBackend",
    ];
    const errors = [
      ["a production redacted", receipt, []],
      [
        "a guard rejection with a proof marker",
        `${receipt}\nUncaught Error: Unauthorized: Invalid service request\n    at PRIVATE_STACK`,
        [
          `[WARN] '{"level":"warn","event":"service_proof_rejected","timestamp":"2026-11-16T16:04:34.714Z","diagnostic_version":1,"public_input_observation":"proof_expired"}'`,
        ],
      ],
    ] as const;
    it.each(
      [name, ...timedPostQueries].flatMap((path) =>
        errors.map((error) => [path, ...error] as const),
      ),
    )(
      "times a %s %s real SDK error once, joined by its receipt",
      async (path, _name, errorMessage, logLines) => {
        let wire: Record<string, unknown> | undefined;
        const transport = jest.fn(async (_input, init?: RequestInit) => {
          wire = JSON.parse(String(init?.body)).args[0];
          return respond(errorBody({ errorMessage, logLines }))();
        });
        globalThis.fetch = transport as typeof fetch;
        const failure = await createServiceConvexClient(deployment)
          .query(makeFunctionReference<"query">(path), {
            serviceKey: secret,
            parentTriggerRunId: "PRIVATE_RUN",
          } as never)
          .catch((error: Error) => error);

        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe(errorMessage);
        expect(transport).toHaveBeenCalledTimes(1);
        // The real signer still stamps the proof with wall-clock Date.now.
        expect(String(wire?.serviceKey)).toMatch(/^hmac1\.1800000000000\./);
        expect(
          await verifyServiceArgs(
            { deployment, name: path, type: "query" },
            wire!,
            secret,
            issuedAt,
          ),
        ).toBe(true);
        expect(mockEmitPostHogLog.mock.calls).toEqual([
          [
            {
              level: "warn",
              event: "convex_service_query_proof_timing",
              body: "convex_service_query_proof_timing",
              attributes: {
                function_name: path,
                backend_request_id: "0123456789abcdef",
                timestamp_to_dispatch_ms: 250,
                dispatch_to_headers_ms: 61_000,
              },
            },
          ],
        ]);
        // The existing console receipt is unchanged and carries the join key.
        expect(diagnostics()).toEqual([
          expect.objectContaining({
            function_name: path,
            reason: "application_error",
            backend_request_id: "0123456789abcdef",
          }),
        ]);
        const emitted = JSON.stringify(mockEmitPostHogLog.mock.calls);
        for (const canary of [secret, "PRIVATE", deployment, `${issuedAt}`])
          expect(emitted).not.toContain(canary);
      },
    );

    it("caps the header wait at 300 seconds", async () => {
      await createServiceFetch(
        deployment,
        jest.fn(respond(errorBody(), { headersAfter: 900_000 })),
      )(`${deployment}/api/query`, request(name));
      expect(mockEmitPostHogLog).toHaveBeenCalledTimes(1);
      expect(mockEmitPostHogLog.mock.calls[0][0].attributes).toMatchObject({
        timestamp_to_dispatch_ms: 250,
        dispatch_to_headers_ms: 300_000,
      });
    });

    const unsigned = (path = name) => ({
      method: "POST",
      body: JSON.stringify({
        path,
        format: "convex_encoded_json",
        args: [{ parentTriggerRunId: "PRIVATE_RUN" }],
      }),
    });
    it.each([
      ["a success", "query", request(name), { status: "success", value: [] }],
      ["another function", "query", request(), errorBody()],
      ["the same name as a mutation", "mutation", request(name), errorBody()],
      ["an unsigned call", "query", unsigned(), errorBody()],
      [
        "a receipt containing the configured credential",
        "query",
        request(name, "456789abcdef"),
        errorBody(),
      ],
      [
        "an uppercase receipt",
        "query",
        request(name),
        errorBody({ errorMessage: receipt.replace("abcdef", "ABCDEF") }),
      ],
      [
        "a short receipt",
        "query",
        request(name),
        errorBody({ errorMessage: receipt.replace("0123", "123") }),
      ],
      [
        "a missing receipt",
        "query",
        request(name),
        errorBody({ errorMessage: "Server Error" }),
      ],
      [
        "a typed ConvexError",
        "query",
        request(name),
        errorBody({ errorData: { reason: "PRIVATE_DATA" } }),
      ],
      [
        "a read byte limit",
        "query",
        request(name),
        errorBody({
          errorMessage: `${receipt}\nUncaught Error: Too many bytes read in a single function execution`,
        }),
      ],
      ...timedPostQueries.flatMap(
        (path) =>
          [
            [
              `a ${path} success`,
              "query",
              request(path),
              { status: "success", value: null },
            ],
            [`a ${path} mutation`, "mutation", request(path), errorBody()],
            [
              `a ${path} query_at_ts`,
              "query_at_ts",
              request(path),
              errorBody(),
            ],
            [
              `a non-POST ${path}`,
              "query",
              { ...request(path), method: "PUT" },
              errorBody(),
            ],
            [`an unsigned ${path}`, "query", unsigned(path), errorBody()],
            [
              `a typed ${path} ConvexError`,
              "query",
              request(path),
              errorBody({ errorData: { reason: "PRIVATE_DATA" } }),
            ],
          ] as const,
      ),
      ...[
        "browserHandoffs:getForBackendExtra",
        "browserHandoffs:getExitNotesForBackend_v2",
        "projects:getProjectForBackendExtra",
        "subagents:getForBackendExtra",
        "xbrowserHandoffs:getForBackend",
        "BrowserHandoffs:getExitNotesForBackend",
      ].map(
        (path) =>
          [`lookalike ${path}`, "query", request(path), errorBody()] as const,
      ),
    ])("stays quiet for %s", async (_name, kind, init, payload) => {
      const response = await createServiceFetch(
        deployment,
        jest.fn(respond(payload)),
      )(`${deployment}/api/${kind}`, init);
      expect(response.status).toBe(200);
      expect(mockEmitPostHogLog).not.toHaveBeenCalled();
    });

    it("stays quiet for an HTTP 560 application error", async () => {
      const response = await createServiceFetch(
        deployment,
        jest.fn(respond(errorBody(), { status: 560 })),
      )(`${deployment}/api/query`, request(name));
      expect(response.status).toBe(560);
      expect(diagnostics()).toEqual([
        expect.objectContaining({ reason: "http_5xx" }),
      ]);
      expect(mockEmitPostHogLog).not.toHaveBeenCalled();
    });

    it("stays quiet for a transport failure and preserves it", async () => {
      const failure = new TypeError("fetch failed");
      await expect(
        createServiceFetch(deployment, jest.fn().mockRejectedValue(failure))(
          `${deployment}/api/query`,
          request(name),
        ),
      ).rejects.toBe(failure);
      expect(mockEmitPostHogLog).not.toHaveBeenCalled();
    });

    it("emits independently when the console receipt throws", async () => {
      warning.mockImplementation(() => {
        throw new Error("console unavailable");
      });
      const response = await createServiceFetch(
        deployment,
        jest.fn(respond(errorBody())),
      )(`${deployment}/api/query`, request(name));
      expect(JSON.parse(await response.text())).toEqual(errorBody());
      expect(warning).toHaveBeenCalledTimes(1);
      expect(mockEmitPostHogLog).toHaveBeenCalledTimes(1);
    });

    it("keeps the console receipt and SDK error when OTLP throws", async () => {
      mockEmitPostHogLog.mockImplementation(() => {
        throw new Error("otlp unavailable");
      });
      globalThis.fetch = jest.fn(respond(errorBody()));
      const failure = await createServiceConvexClient(deployment)
        .query(reference, { serviceKey: secret } as never)
        .catch((error: Error) => error);
      expect((failure as Error).message).toBe(receipt);
      expect(mockEmitPostHogLog).toHaveBeenCalledTimes(1);
      expect(diagnostics()).toEqual([
        expect.objectContaining({ backend_request_id: "0123456789abcdef" }),
      ]);
    });
  });

  describe("pending RPC diagnostics", () => {
    const pending = () => diagnostics("convex_service_rpc_pending");
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it.each(["fixture:accept", `fixture:${secret}`])(
      "reports one pending request without leaking the %s label or arguments",
      async (path) => {
        const started = deferred<void>();
        const headers = deferred<Response>();
        const body = deferred<string>();
        const readingBody = deferred<void>();
        const response = new Response("unused", { status: 201 });
        jest.spyOn(response, "text").mockImplementation(() => {
          readingBody.resolve();
          return body.promise;
        });
        const transport = jest.fn(() => {
          started.resolve();
          return headers.promise;
        });
        const result = createServiceFetch(deployment, transport)(
          `${deployment}/api/mutation`,
          request(path),
        );
        await started.promise;
        await jest.advanceTimersByTimeAsync(9999);
        expect(pending()).toEqual([]);
        await jest.advanceTimersByTimeAsync(1);
        expect(pending()).toEqual([
          expect.objectContaining({
            rpc_kind: "mutation",
            stage: "request",
            transport_elapsed_ms: 10000,
          }),
        ]);
        expect(pending()[0]).not.toHaveProperty("status_code");
        if (path === "fixture:accept")
          expect(pending()[0].function_name).toBe(path);
        else expect(pending()[0]).not.toHaveProperty("function_name");
        headers.resolve(response);
        await readingBody.promise;
        await jest.advanceTimersByTimeAsync(20000);
        expect(pending()).toHaveLength(1);
        body.resolve("PRIVATE_BODY");
        const completed = await result;
        expect(jest.getTimerCount()).toBe(0);
        jest.useRealTimers();
        expect(completed.status).toBe(201);
        expect(await completed.text()).toBe("PRIVATE_BODY");
        expect(transport).toHaveBeenCalledTimes(1);
        for (const canary of [
          secret,
          "PRIVATE_TARGET",
          "PRIVATE_HEADER",
          "PRIVATE_BODY",
          deployment,
        ])
          expect(JSON.stringify(pending())).not.toContain(canary);
      },
    );

    it("identifies a pending response body after headers arrive", async () => {
      const body = deferred<string>();
      const readingBody = deferred<void>();
      const response = new Response("unused", { status: 200 });
      jest.spyOn(response, "text").mockImplementation(() => {
        readingBody.resolve();
        return body.promise;
      });
      const result = createServiceFetch(
        deployment,
        jest.fn().mockResolvedValue(response),
      )(`${deployment}/api/query`, request());
      await readingBody.promise;
      await jest.advanceTimersByTimeAsync(10000);
      expect(pending()).toEqual([
        expect.objectContaining({ stage: "response_body", status_code: 200 }),
      ]);
      body.resolve('{"value":"ok"}');
      const completed = await result;
      expect(jest.getTimerCount()).toBe(0);
      jest.useRealTimers();
      expect(await completed.text()).toBe('{"value":"ok"}');
    });

    describe("with the registered Node transport observer", () => {
      beforeAll(() => registerServiceTransportObserver());
      // Restore the Node-free fallback asserted elsewhere in this file.
      afterAll(() => {
        delete serviceTransportRuntime[serviceTransportObserverKey];
      });

      it("records the transport progress observed at 10 seconds once, before any platform timeout", async () => {
        const publish = (name: string, message: object) =>
          channel(`undici:${name}`).publish(message);
        const undiciRequest = {
          origin: deployment,
          path: "/api/mutation",
          method: "POST",
        };
        const started = deferred<void>();
        const headers = deferred<Response>();
        const transport = jest.fn(() => {
          // Node fetch publishes request creation in the caller's async
          // context; later events are correlated by request identity.
          publish("request:create", { request: undiciRequest });
          started.resolve();
          return headers.promise;
        });
        const result = createServiceFetch(deployment, transport)(
          `${deployment}/api/mutation`,
          request(),
        );
        await started.promise;
        publish("client:sendHeaders", { request: undiciRequest, socket: {} });
        publish("request:bodySent", { request: undiciRequest });
        await jest.advanceTimersByTimeAsync(10000);
        const warned = {
          event: "convex_service_rpc_pending",
          rpc_kind: "mutation",
          function_name: "fixture:accept",
          stage: "request",
          node_version: process.versions.node,
          ...(process.versions.undici
            ? { node_bundled_undici_version: process.versions.undici }
            : {}),
          transport_observation: "request_body_sent",
          transport_request_count: 1,
          socket_prior_service_use_observed: false,
          transport_elapsed_ms: 10000,
        };
        expect(pending()).toEqual([warned]);
        // Later progress neither rewrites nor repeats the 10-second record.
        publish("request:headers", { request: undiciRequest });
        await jest.advanceTimersByTimeAsync(20000);
        expect(pending()).toEqual([warned]);
        const response = new Response("unused", { status: 201 });
        jest.spyOn(response, "text").mockResolvedValue('{"value":"ok"}');
        headers.resolve(response);
        const completed = await result;
        expect(jest.getTimerCount()).toBe(0);
        jest.useRealTimers();
        expect(completed.status).toBe(201);
        expect(await completed.text()).toBe('{"value":"ok"}');
        expect(transport).toHaveBeenCalledTimes(1);
        expect(diagnostics()).toEqual([]);
        expect(JSON.stringify(warning.mock.calls)).not.toMatch(
          /PRIVATE|synthetic-credential|fixture\.convex\.cloud|\/api\//,
        );
      });
    });

    it.each(["success", "request_failure", "body_failure"])(
      "clears the timer after fast %s without changing the result",
      async (outcome) => {
        const failure = new Error("original transport failure");
        const response = new Response("unused");
        const read = jest.spyOn(response, "text");
        if (outcome === "body_failure") read.mockRejectedValue(failure);
        else read.mockResolvedValue('{"value":"ok"}');
        const transport = jest.fn();
        if (outcome === "request_failure") transport.mockRejectedValue(failure);
        else transport.mockResolvedValue(response);
        const result = createServiceFetch(deployment, transport)(
          `${deployment}/api/query`,
          request(),
        );
        let completed: Response | undefined;
        if (outcome === "success") completed = await result;
        else await expect(result).rejects.toBe(failure);
        expect(jest.getTimerCount()).toBe(0);
        await jest.advanceTimersByTimeAsync(20000);
        expect(pending()).toEqual([]);
        expect(transport).toHaveBeenCalledTimes(1);
        jest.useRealTimers();
        if (completed) expect(await completed.text()).toBe('{"value":"ok"}');
      },
    );

    it("does not interrupt a pending RPC when its warning logger throws", async () => {
      const started = deferred<void>();
      const headers = deferred<Response>();
      const result = createServiceFetch(deployment, () => {
        started.resolve();
        return headers.promise;
      })(`${deployment}/api/query`, request());
      await started.promise;
      warning.mockImplementation(() => {
        throw new Error("logger unavailable");
      });
      await jest.advanceTimersByTimeAsync(10000);
      expect(warning).toHaveBeenCalledTimes(1);
      const response = new Response("unused");
      jest.spyOn(response, "text").mockResolvedValue('{"value":"ok"}');
      headers.resolve(response);
      const completed = await result;
      expect(jest.getTimerCount()).toBe(0);
      jest.useRealTimers();
      expect(await completed.text()).toBe('{"value":"ok"}');
    });
  });
});

it("cancels only the request-scoped client's in-flight transport", async () => {
  const controller = new AbortController();
  const sharedReady = Promise.withResolvers<void>();
  const sharedHeaders = Promise.withResolvers<Response>();
  let sharedSettled = false;
  let connected!: () => void;
  const ready = new Promise<void>((resolve) => {
    connected = resolve;
  });
  globalThis.fetch = jest.fn(async (_input, init) => {
    if (!init?.signal) {
      if (JSON.parse(String(init?.body)).args[0].fixture === "held") {
        sharedReady.resolve();
        return sharedHeaders.promise;
      }
      return new Response(
        JSON.stringify({ status: "success", value: null, logLines: [] }),
      );
    }
    connected();
    return new Promise<Response>((_resolve, reject) =>
      init.signal!.addEventListener(
        "abort",
        () => reject(init.signal!.reason),
        { once: true },
      ),
    );
  });
  const reference = makeFunctionReference<"mutation">("fixture:accept");
  const ordinary = createServiceConvexClient(deployment);
  const earlier = ordinary.mutation(reference, { fixture: "held" }).then(() => {
    sharedSettled = true;
  });
  await sharedReady.promise;
  const scoped = createServiceConvexClient(deployment, {
    signal: controller.signal,
  });
  const pending = scoped.mutation(reference, {});
  const rejected = expect(pending).rejects.toThrow("fixture deadline");
  try {
    await ready;
    controller.abort(new Error("fixture deadline"));
    await rejected;
    expect(sharedSettled).toBe(false);
  } finally {
    controller.abort(new Error("fixture cleanup"));
    sharedHeaders.resolve(
      new Response(
        JSON.stringify({ status: "success", value: null, logLines: [] }),
      ),
    );
    await earlier;
  }
  await expect(ordinary.mutation(reference, {})).resolves.toBeNull();
});

describe("SDK mutation wait diagnostics", () => {
  let warning: jest.SpyInstance;
  let info: jest.SpyInstance;
  const observations = () =>
    warning.mock.calls.flatMap(([line]) => {
      const value = JSON.parse(String(line));
      return value.event === "convex_service_mutation_wait_pending"
        ? [value]
        : [];
    });
  const settlements = () =>
    info.mock.calls.flatMap(([line]) => {
      const value = JSON.parse(String(line));
      return value.event === "convex_service_mutation_wait_settled"
        ? [value]
        : [];
    });
  const success = (value: string) =>
    new Response(JSON.stringify({ status: "success", value, logLines: [] }));
  beforeEach(() => {
    jest.useFakeTimers();
    warning = jest.spyOn(console, "warn").mockImplementation(() => {});
    info = jest.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("observes a real SDK follower before dispatch without bypassing its queue", async () => {
    let release!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let connected!: () => void;
    const started = new Promise<void>((resolve) => {
      connected = resolve;
    });
    const transport = jest
      .fn()
      .mockImplementationOnce(() => {
        connected();
        return held;
      })
      .mockImplementation(() => Promise.resolve(success("follower")));
    globalThis.fetch = transport;
    const client = createServiceConvexClient(deployment);
    const first = client.mutation(
      makeFunctionReference<"mutation">("fixture:held"),
      {
        serviceKey: secret,
        target: "PRIVATE_TARGET",
      },
    );
    await started;
    const second = client.mutation(
      makeFunctionReference<"mutation">("fixture:follower"),
      {
        serviceKey: secret,
        target: "PRIVATE_TARGET",
      },
    );
    try {
      await jest.advanceTimersByTimeAsync(10000);
      const follower = observations().find(
        (x) => x.function_name === "fixture:follower",
      );
      expect(follower).toEqual(
        expect.objectContaining({
          pending_mutations_at_start: 1,
          pending_mutations_now: 2,
          oldest_pending_function_name: "fixture:held",
          oldest_pending_elapsed_ms: 10000,
          sdk_elapsed_ms: 10000,
        }),
      );
      expect(follower.client_instance_id).toMatch(/^[a-f0-9-]{36}$/);
      const rpc = warning.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .find((x) => x.event === "convex_service_rpc_pending");
      expect(rpc.client_instance_id).toBe(follower.client_instance_id);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warning.mock.calls)).not.toContain(secret);
      expect(JSON.stringify(warning.mock.calls)).not.toContain(
        "PRIVATE_TARGET",
      );
    } finally {
      // The SDK consumes real Response streams after dispatch; keep that I/O
      // outside fake microtasks while still advancing the diagnostic deadline.
      jest.useRealTimers();
      release(success("head"));
      await expect(first).resolves.toBe("head");
      await expect(second).resolves.toBe("follower");
    }
    expect(transport).toHaveBeenCalledTimes(2);
    expect(settlements()).toEqual(
      observations().map((pending) =>
        expect.objectContaining({
          client_instance_id: pending.client_instance_id,
          sdk_call_id: pending.sdk_call_id,
          function_name: pending.function_name,
          outcome: "fulfilled",
          sdk_elapsed_ms: expect.any(Number),
        }),
      ),
    );
    expect(settlements().at(-1).pending_mutations_now).toBe(0);
    expect(JSON.stringify(info.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE_TARGET");
  });

  it("bounds warning attempts in a rolling minute even when logging throws", async () => {
    jest.setSystemTime(0);
    let release!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let connected!: () => void;
    const started = new Promise<void>((resolve) => {
      connected = resolve;
    });
    globalThis.fetch = jest
      .fn()
      .mockImplementationOnce(() => {
        connected();
        return held;
      })
      .mockImplementation(() => Promise.resolve(success("ok")));
    const client = createServiceConvexClient(deployment);
    const ref = makeFunctionReference<"mutation">("fixture:wait");
    const calls: Promise<unknown>[] = [];
    warning.mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    info.mockImplementation(() => {
      throw new Error("settlement logger unavailable");
    });
    await jest.advanceTimersByTimeAsync(49000);
    calls.push(client.mutation(ref, {}));
    await started;
    calls.push(client.mutation(ref, {}));
    try {
      await jest.advanceTimersByTimeAsync(10000);
      expect(observations()).toHaveLength(2);
      calls.push(client.mutation(ref, {}));
      await jest.advanceTimersByTimeAsync(10000);
      expect(observations()).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(50000);
      calls.push(client.mutation(ref, {}));
      await jest.advanceTimersByTimeAsync(10000);
      expect(observations()).toHaveLength(3);
      expect(observations()[2].pending_mutations_now).toBe(4);
    } finally {
      jest.useRealTimers();
      release(success("ok"));
      await expect(Promise.all(calls)).resolves.toEqual([
        "ok",
        "ok",
        "ok",
        "ok",
      ]);
    }
    expect(settlements()).toHaveLength(3);
  });

  it("pairs a slow rejection and queued success without exporting errors or results", async () => {
    const failure = new Error("PRIVATE_ERROR_DETAIL");
    let rejectHead!: (error: Error) => void;
    const held = new Promise<Response>((_resolve, reject) => {
      rejectHead = reject;
    });
    let connected!: () => void;
    const started = new Promise<void>((resolve) => {
      connected = resolve;
    });
    globalThis.fetch = jest
      .fn()
      .mockImplementationOnce(() => {
        connected();
        return held;
      })
      .mockImplementation(() => Promise.resolve(success("PRIVATE_RESULT")));
    const client = createServiceConvexClient(deployment);
    const first = client.mutation(
      makeFunctionReference<"mutation">("fixture:failed"),
      { serviceKey: secret, target: "PRIVATE_TARGET" },
    );
    const rejection = expect(first).rejects.toBe(failure);
    await started;
    const second = client.mutation(
      makeFunctionReference<"mutation">("fixture:follower"),
      {},
    );
    try {
      await jest.advanceTimersByTimeAsync(10000);
    } finally {
      jest.useRealTimers();
      rejectHead(failure);
      await rejection;
      await expect(second).resolves.toBe("PRIVATE_RESULT");
    }
    expect(settlements()).toEqual([
      expect.objectContaining({
        outcome: "rejected",
        function_name: "fixture:failed",
      }),
      expect.objectContaining({
        outcome: "fulfilled",
        function_name: "fixture:follower",
      }),
    ]);
    for (const value of [
      secret,
      "PRIVATE_TARGET",
      failure.message,
      "PRIVATE_RESULT",
    ])
      expect(JSON.stringify(info.mock.calls)).not.toContain(value);
  });

  it("cleans up a rejected call before observing the next mutation", async () => {
    const failure = new Error("original failure");
    let release!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let connected!: () => void;
    const started = new Promise<void>((resolve) => {
      connected = resolve;
    });
    globalThis.fetch = jest
      .fn()
      .mockRejectedValueOnce(failure)
      .mockImplementationOnce(() => {
        connected();
        return held;
      });
    const client = createServiceConvexClient(deployment);
    await expect(
      client.mutation(makeFunctionReference<"mutation">("fixture:failed"), {}),
    ).rejects.toBe(failure);
    const next = client.mutation(
      makeFunctionReference<"mutation">("fixture:next"),
      {},
    );
    await started;
    try {
      await jest.advanceTimersByTimeAsync(10000);
      expect(observations()).toEqual([
        expect.objectContaining({
          function_name: "fixture:next",
          pending_mutations_at_start: 0,
          pending_mutations_now: 1,
          oldest_pending_function_name: "fixture:next",
        }),
      ]);
    } finally {
      jest.useRealTimers();
      release(success("ok"));
      await expect(next).resolves.toBe("ok");
    }
  });

  it("preserves explicit skipQueue and clears fast-operation timers", async () => {
    jest.useRealTimers();
    const timers = jest.spyOn(globalThis, "setTimeout");
    const cleared = jest.spyOn(globalThis, "clearTimeout");
    let release!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let connected!: () => void;
    const started = new Promise<void>((resolve) => {
      connected = resolve;
    });
    globalThis.fetch = jest
      .fn()
      .mockImplementationOnce(() => {
        connected();
        return held;
      })
      .mockImplementation(() => Promise.resolve(success("parallel")));
    const client = createServiceConvexClient(deployment);
    const first = client.mutation(
      makeFunctionReference<"mutation">("fixture:held"),
      {},
    );
    await started;
    try {
      await expect(
        client.mutation(
          makeFunctionReference<"mutation">("fixture:parallel"),
          {},
          { skipQueue: true },
        ),
      ).resolves.toBe("parallel");
    } finally {
      release(success("head"));
      await expect(first).resolves.toBe("head");
    }
    const diagnosticTimers = timers.mock.results.filter(
      (_r, i) => timers.mock.calls[i][1] === 10000,
    );
    expect(diagnosticTimers).toHaveLength(4);
    for (const timer of diagnosticTimers)
      expect(cleared).toHaveBeenCalledWith(timer.value);
    expect(observations()).toEqual([]);
    expect(settlements()).toEqual([]);
  });

  it("keeps pending counts and correlation scoped to each client", async () => {
    let release!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let connected!: () => void;
    const started = new Promise<void>((resolve) => {
      connected = resolve;
    });
    let connections = 0;
    globalThis.fetch = jest.fn(() => {
      if (++connections === 2) connected();
      return held.then(() => success("ok"));
    });
    const ref = makeFunctionReference<"mutation">("fixture:wait");
    const calls = [
      createServiceConvexClient(deployment).mutation(ref, {}),
      createServiceConvexClient(deployment).mutation(ref, {}),
    ];
    await started;
    try {
      await jest.advanceTimersByTimeAsync(10000);
      expect(observations()).toHaveLength(2);
      expect(
        new Set(observations().map((x) => x.client_instance_id)).size,
      ).toBe(2);
      expect(observations().map((x) => x.pending_mutations_now)).toEqual([
        1, 1,
      ]);
    } finally {
      jest.useRealTimers();
      release(success("unused"));
      await expect(Promise.all(calls)).resolves.toEqual(["ok", "ok"]);
    }
  });
});

describe("sampled chat status read success timing", () => {
  const name = "chats:getChatStatusForBackend";
  const event = "convex_status_read_success_sampled";
  const sampledClient = "00a1b2c3-d4e5-4f60-8a1b-2c3d4e5f6071";
  const otherClient = "01a1b2c3-d4e5-4f60-8a1b-2c3d4e5f6071";
  const successText =
    '{"status":"success","value":{"status":"PRIVATE_STATUS"},"logLines":[]}';
  let clock: number;
  let info: jest.SpyInstance;
  let previousObserver: (typeof serviceTransportRuntime)[typeof serviceTransportObserverKey];
  const sampled = () =>
    info.mock.calls
      .map(([line]) => JSON.parse(line))
      .filter((value) => value.event === event);
  const statusRequest = (
    path = name,
    overrides: Partial<RequestInit> = {},
  ): RequestInit => ({
    method: "POST",
    headers: { authorization: "PRIVATE_HEADER" },
    body: JSON.stringify({
      path,
      format: "convex_encoded_json",
      args: [{ serviceKey: secret, id: "PRIVATE_CHAT_ID" }],
    }),
    ...overrides,
  });
  interface Read {
    client?: string;
    signal?: AbortSignal | null;
    url?: string;
    init?: RequestInit;
    headersMs?: number;
    bodyMs?: number;
    status?: number;
    text?: string;
    beforeHeaders?: () => void;
  }
  /** Advance the wall clock until headers, then again while reading the body. */
  const read = async ({
    client,
    signal = new AbortController().signal,
    url = `${deployment}/api/query`,
    init = statusRequest(),
    headersMs = 0,
    bodyMs = 0,
    status = 200,
    text = successText,
    beforeHeaders,
  }: Read = {}) => {
    const transport = jest.fn(async () => {
      beforeHeaders?.();
      clock += headersMs;
      const response = new Response("unused", { status });
      jest.spyOn(response, "text").mockImplementation(async () => {
        clock += bodyMs;
        return text;
      });
      return response;
    });
    const response = await createServiceFetch(
      deployment,
      transport,
      client,
      signal ?? undefined,
    )(url, init);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(status);
    return response.text();
  };
  const observe = (snapshot: () => Record<string, string | number | boolean>) =>
    (serviceTransportRuntime[serviceTransportObserverKey] = () => ({
      run: (operation) => operation(),
      snapshot,
      finish: () => {},
    }));
  beforeEach(() => {
    previousObserver = serviceTransportRuntime[serviceTransportObserverKey];
    delete serviceTransportRuntime[serviceTransportObserverKey];
    clock = 1_800_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => clock);
    info = jest.spyOn(console, "info").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (previousObserver)
      serviceTransportRuntime[serviceTransportObserverKey] = previousObserver;
    else delete serviceTransportRuntime[serviceTransportObserverKey];
  });

  it.each<[string, string | undefined, number, string | undefined]>([
    ["a 00 client", sampledClient, 0, "baseline"],
    ["a 00 client", sampledClient, 2499, "baseline"],
    ["a 00 client", sampledClient, 2500, "slow"],
    ["another client", otherClient, 2499, undefined],
    ["another client", otherClient, 2500, "slow"],
    ["no client", undefined, 2499, undefined],
    ["no client", undefined, 2500, "slow"],
    ["an unvalidated 00 client", "00-PRIVATE", 0, undefined],
    ["an unvalidated 00 client", "00-PRIVATE", 2500, "slow"],
  ])(
    "samples %s (%s) at %d ms to headers as %s with only bounded fields",
    async (_label, client, headersMs, reason) => {
      await expect(read({ client, headersMs })).resolves.toBe(successText);
      expect(info.mock.calls.map(([line]) => JSON.parse(line))).toEqual(
        reason ? [{ event, sample_reason: reason, headers_ms: headersMs }] : [],
      );
      expect(JSON.stringify(info.mock.calls)).not.toMatch(
        /PRIVATE|synthetic-credential|fixture\.convex\.cloud|chats:|a1b2c3/,
      );
    },
  );

  it.each<[string, number, unknown[]]>([
    [
      sampledClient,
      1200,
      [{ event, sample_reason: "baseline", headers_ms: 1200 }],
    ],
    [otherClient, 2499, []],
  ])(
    "for %s measures %d ms from after signing to headers, excluding the body",
    async (client, headersMs, expected) => {
      const subtle = globalThis.crypto.subtle;
      const sign = subtle.sign.bind(subtle);
      const signing = jest
        .spyOn(subtle, "sign")
        .mockImplementation(async (...args: Parameters<typeof sign>) => {
          clock += 10_000;
          return sign(...args);
        });
      await expect(read({ client, headersMs, bodyMs: 10_000 })).resolves.toBe(
        successText,
      );
      expect(signing).toHaveBeenCalledTimes(1);
      expect(sampled()).toEqual(expected);
    },
  );

  it.each(["null", "false", '""', "0"])(
    "samples a success with a %s value and preserves its body",
    async (value) => {
      const text = `{"status":"success","value":${value},"logLines":[]}`;
      await expect(read({ client: sampledClient, text })).resolves.toBe(text);
      expect(sampled()).toEqual([
        { event, sample_reason: "baseline", headers_ms: 0 },
      ]);
    },
  );

  const socketCases: [
    string,
    Record<string, string | number | boolean>,
    object,
  ][] = [
    [
      "every known socket field",
      {
        node_version: "22.23.4",
        transport_observation: "response_headers_received",
        transport_request_count: 1,
        socket_prior_service_use_observed: true,
        socket_connection_age_ms: 61_000,
        socket_previous_dispatch_age_ms: 0,
      },
      {
        socket_prior_service_use_observed: true,
        socket_connection_age_ms: 61_000,
        socket_previous_dispatch_age_ms: 0,
      },
    ],
    [
      "a first observed socket use",
      {
        transport_observation: "socket_assigned",
        socket_prior_service_use_observed: false,
      },
      { socket_prior_service_use_observed: false },
    ],
    [
      "mistyped socket fields",
      {
        socket_prior_service_use_observed: "PRIVATE_TRUE",
        socket_connection_age_ms: "PRIVATE_AGE",
        socket_previous_dispatch_age_ms: true,
      },
      {},
    ],
  ];
  it.each(socketCases)(
    "adds only %s from the transport observer",
    async (_label, snapshot, socket) => {
      observe(() => snapshot);
      await expect(read({ headersMs: 2500 })).resolves.toBe(successText);
      expect(sampled()).toEqual([
        { event, sample_reason: "slow", headers_ms: 2500, ...socket },
      ]);
      expect(JSON.stringify(info.mock.calls)).not.toMatch(
        /PRIVATE|22\.23\.4|transport_/,
      );
    },
  );

  const errorText =
    '{"status":"error","errorMessage":"PRIVATE_ERROR","logLines":[]}';
  const aborted = (): Read => {
    const controller = new AbortController();
    return {
      signal: controller.signal,
      beforeHeaders: () => controller.abort(),
    };
  };
  const requestAborted = (path: string) => (): Read => {
    const controller = new AbortController();
    return {
      init: statusRequest(path, { signal: controller.signal }),
      beforeHeaders: () => controller.abort(),
    };
  };
  /** Quiet variants of a sampled read; `others` are names that must not match. */
  const nearMisses = (
    path: string,
    others: [string, string][],
  ): [string, () => Read][] => [
    ["a similarly named query", () => ({ init: statusRequest(`${path}V2`) })],
    ...others.map(([label, other]): [string, () => Read] => [
      label,
      () => ({ init: statusRequest(other) }),
    ]),
    [
      "an unsigned query",
      () => ({
        init: statusRequest(path, {
          body: JSON.stringify({
            path,
            format: "convex_encoded_json",
            args: [{}],
          }),
        }),
      }),
    ],
    ["no client signal", () => ({ signal: null })],
    ["a timestamped query", () => ({ url: `${deployment}/api/query_at_ts` })],
    [
      "a mutation of the same name",
      () => ({ url: `${deployment}/api/mutation` }),
    ],
    [
      "a non-POST method",
      () => ({ init: statusRequest(path, { method: "PUT" }) }),
    ],
    ["HTTP 201", () => ({ status: 201 })],
    ["HTTP 500", () => ({ status: 500 })],
    ["an application error", () => ({ text: errorText })],
    [
      "a success without a value",
      () => ({ text: '{"status":"success","logLines":[]}' }),
    ],
    ["a non-JSON body", () => ({ text: "PRIVATE_BODY" })],
    ["a client signal aborted before headers", aborted],
    ["a request signal aborted before headers", requestAborted(path)],
  ];
  it.each(
    nearMisses(name, [
      ["another chat read", "chats:getChatById"],
      ["a browser handoff read", "browserHandoffs:getForBackend"],
    ]),
  )(
    "does not sample %s, even when slow from a 00 client",
    async (_label, near) => {
      const options = near();
      await read({ client: sampledClient, headersMs: 5000, ...options });
      expect(sampled()).toEqual([]);
    },
  );

  it("returns the original body when the sample logger throws", async () => {
    info.mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    await expect(read({ client: sampledClient })).resolves.toBe(successText);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("returns the original body when the transport snapshot throws", async () => {
    observe(() => {
      throw new Error("PRIVATE_SNAPSHOT");
    });
    await expect(read({ headersMs: 2500 })).resolves.toBe(successText);
    expect(sampled()).toEqual([]);
  });

  describe("request body-sent wait on a status read failure", () => {
    const field = "status_body_sent_wait_ms_v1";
    const bodySent = {
      transport_observation: "request_body_sent",
      transport_request_count: 1,
    };
    let monotonic: number;
    let warning: jest.SpyInstance;
    const receipts = () =>
      warning.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((value) => value.event === "convex_service_rpc_failed");
    interface Failure {
      snapshot?: Record<string, string | number | boolean>;
      bodySentEvent?: boolean;
      waitMs?: number;
      outcome?: "request" | "response_body" | "http_503";
      url?: string;
      init?: RequestInit;
      signal?: AbortSignal | null;
    }
    /** Undici's socket close after the observer reports the body sent. */
    const fail = async ({
      snapshot = bodySent,
      bodySentEvent = true,
      waitMs = 1234.6,
      outcome = "request",
      url = `${deployment}/api/query`,
      init = statusRequest(),
      signal = new AbortController().signal,
    }: Failure = {}) => {
      const failure = new TypeError("fetch failed", {
        cause: Object.assign(new Error("other side closed PRIVATE_CAUSE"), {
          code: "UND_ERR_SOCKET",
        }),
      });
      let onBodySent: (() => void) | undefined;
      serviceTransportRuntime[serviceTransportObserverKey] = (
        _url,
        options,
      ) => {
        onBodySent = options?.onBodySent;
        return {
          run: (operation) => operation(),
          snapshot: () => snapshot,
          finish: () => {},
        };
      };
      const transport = jest.fn(async () => {
        monotonic = 500.2;
        if (bodySentEvent) onBodySent?.();
        monotonic += waitMs;
        // Wall-clock time differs so the wait must come from the monotonic clock.
        clock += 7_000;
        if (outcome === "request") throw failure;
        const response = new Response("unused", {
          status: outcome === "http_503" ? 503 : 200,
        });
        if (outcome === "response_body")
          jest.spyOn(response, "text").mockRejectedValue(failure);
        return response;
      });
      const settled = await createServiceFetch(
        deployment,
        transport,
        sampledClient,
        signal ?? undefined,
      )(url, init).then(
        (response) => response.status,
        (error) => error,
      );
      expect(transport).toHaveBeenCalledTimes(1);
      expect(settled).toBe(outcome === "http_503" ? 503 : failure);
      expect(receipts()).toHaveLength(1);
      return receipts()[0];
    };
    beforeEach(() => {
      warning = jest.spyOn(console, "warn");
      jest.spyOn(performance, "now").mockImplementation(() => monotonic);
    });

    it.each([
      [1234.4, 1234],
      [1234.6, 1235],
      [0, 0],
      [299_999.6, 300_000],
      [400_000, 300_000],
    ])(
      "adds a %d ms monotonic wait as %d to the unchanged request receipt",
      async (waitMs, expected) => {
        await expect(fail({ waitMs })).resolves.toEqual({
          event: "convex_service_rpc_failed",
          client_instance_id: sampledClient,
          rpc_kind: "query",
          function_name: name,
          stage: "request",
          reason: "transport_error",
          ...bodySent,
          transport_code: "UND_ERR_SOCKET",
          [field]: expected,
          transport_elapsed_ms: 7_000,
        });
        expect(JSON.stringify(warning.mock.calls)).not.toMatch(
          /PRIVATE|synthetic-credential|fixture\.convex\.cloud|\/api\//,
        );
      },
    );

    it.each<[string, Failure]>([
      ["without a body-sent event", { bodySentEvent: false }],
      ["when the clock goes backwards", { waitMs: -1 }],
      ["when the clock is invalid", { waitMs: NaN }],
      [
        "after a second request",
        { snapshot: { ...bodySent, transport_request_count: 2 } },
      ],
      [
        "once response headers arrive",
        {
          snapshot: {
            ...bodySent,
            transport_observation: "response_headers_received",
          },
        },
      ],
      ["for a response body failure", { outcome: "response_body" }],
      ["for an HTTP 503", { outcome: "http_503" }],
      ["without a client signal", { signal: null }],
      ["for another chat read", { init: statusRequest("chats:getChatById") }],
      [
        "for a browser handoff read",
        { init: statusRequest("browserHandoffs:getForBackend") },
      ],
      [
        "for an unsigned status read",
        {
          init: statusRequest(name, {
            body: JSON.stringify({
              path: name,
              format: "convex_encoded_json",
              args: [{}],
            }),
          }),
        },
      ],
      ["for a timestamped query", { url: `${deployment}/api/query_at_ts` }],
      ["for a mutation", { url: `${deployment}/api/mutation` }],
      [
        "for a non-POST method",
        { init: statusRequest(name, { method: "PUT" }) },
      ],
    ])("omits the wait %s", async (_label, options) => {
      expect(await fail(options)).not.toHaveProperty(field);
    });
  });

  describe.each([
    ["browserHandoffs:getForBackend", "state"],
    ["browserHandoffs:getExitNotesForBackend", "notes"],
  ])("browser handoff read %s", (path, readKind) => {
    const handoffEvent = "convex_browser_handoff_read_success_sampled";
    const handoffRead = (options: Read = {}) =>
      read({ init: statusRequest(path), ...options });
    const logged = () => info.mock.calls.map(([line]) => JSON.parse(line));
    const handoffSampled = () =>
      logged().filter((value) => value.event === handoffEvent);
    const expected = (fields: object) => ({
      event: handoffEvent,
      read_kind: readKind,
      ...fields,
    });

    it.each<[string, string | undefined, number, string | undefined]>([
      ["a 00 client", sampledClient, 0, "baseline"],
      ["a 00 client", sampledClient, 2499, "baseline"],
      ["a 00 client", sampledClient, 2500, "slow"],
      ["another client", otherClient, 2499, undefined],
      ["another client", otherClient, 2500, "slow"],
      ["no client", undefined, 2499, undefined],
      ["no client", undefined, 2500, "slow"],
      ["an unvalidated 00 client", "00-PRIVATE", 0, undefined],
      ["an unvalidated 00 client", "00-PRIVATE", 2500, "slow"],
    ])(
      `samples %s (%s) at %d ms to headers as %s with read_kind ${readKind} only`,
      async (_label, client, headersMs, reason) => {
        await expect(handoffRead({ client, headersMs })).resolves.toBe(
          successText,
        );
        expect(logged()).toEqual(
          reason
            ? [expected({ sample_reason: reason, headers_ms: headersMs })]
            : [],
        );
        expect(JSON.stringify(info.mock.calls)).not.toMatch(
          /PRIVATE|synthetic-credential|fixture\.convex\.cloud|browserHandoffs|ForBackend|chats:|a1b2c3/,
        );
      },
    );

    it("measures from after signing to headers, excluding the body", async () => {
      const subtle = globalThis.crypto.subtle;
      const sign = subtle.sign.bind(subtle);
      const signing = jest
        .spyOn(subtle, "sign")
        .mockImplementation(async (...args: Parameters<typeof sign>) => {
          clock += 10_000;
          return sign(...args);
        });
      await handoffRead({
        client: otherClient,
        headersMs: 2499,
        bodyMs: 10_000,
      });
      await handoffRead({
        client: sampledClient,
        headersMs: 1200,
        bodyMs: 10_000,
      });
      expect(signing).toHaveBeenCalledTimes(2);
      expect(handoffSampled()).toEqual([
        expected({ sample_reason: "baseline", headers_ms: 1200 }),
      ]);
    });

    it("samples a null success value and preserves its body", async () => {
      const text = '{"status":"success","value":null,"logLines":[]}';
      await expect(handoffRead({ client: sampledClient, text })).resolves.toBe(
        text,
      );
      expect(handoffSampled()).toEqual([
        expected({ sample_reason: "baseline", headers_ms: 0 }),
      ]);
    });

    it.each(socketCases)(
      "adds only %s from the transport observer",
      async (_label, snapshot, socket) => {
        observe(() => snapshot);
        await expect(handoffRead({ headersMs: 2500 })).resolves.toBe(
          successText,
        );
        expect(logged()).toEqual([
          expected({ sample_reason: "slow", headers_ms: 2500, ...socket }),
        ]);
        expect(JSON.stringify(info.mock.calls)).not.toMatch(
          /PRIVATE|22\.23\.4|transport_/,
        );
      },
    );

    it.each(
      nearMisses(path, [
        ["the chat status read", name],
        ["a project read", "projects:getProjectForBackend"],
        ["a differently cased read", path.replace("browser", "Browser")],
        ["a prefixed read", `x${path}`],
      ]),
    )(
      "does not sample %s, even when slow from a 00 client",
      async (_label, near) => {
        await handoffRead({
          client: sampledClient,
          headersMs: 5000,
          ...near(),
        });
        expect(handoffSampled()).toEqual([]);
      },
    );

    it.each<[string, () => Read]>([
      ["HTTP 404", () => ({ status: 404 })],
      [
        "an action of the same name",
        () => ({ url: `${deployment}/api/action` }),
      ],
    ])(
      "does not sample %s, even when slow from a 00 client",
      async (_label, near) => {
        await handoffRead({
          client: sampledClient,
          headersMs: 5000,
          ...near(),
        });
        expect(handoffSampled()).toEqual([]);
      },
    );

    it("returns the original body when the sample logger throws", async () => {
      info.mockImplementation(() => {
        throw new Error("logger unavailable");
      });
      await expect(handoffRead({ client: sampledClient })).resolves.toBe(
        successText,
      );
      expect(info).toHaveBeenCalledTimes(1);
    });
  });
});

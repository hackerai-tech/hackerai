import { readFileSync } from "node:fs";
import path from "node:path";
import { isCentrifugoPublishTimeout } from "@/packages/local/src/centrifugo-transport";
import { presenceHasConnectionId } from "../presence";
import {
  batchPresenceViaCentrifugoServerApi,
  CentrifugoServerApiError,
  isCentrifugoServerApiConfigured,
  presenceViaCentrifugoServerApi,
  publishViaCentrifugoServerApi,
} from "../server-api";

describe("Centrifugo HTTP Server API client", () => {
  const savedEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    delete process.env.CENTRIFUGO_SERVER_API_ENABLED;
    delete process.env.CENTRIFUGO_API_URL;
    delete process.env.CENTRIFUGO_API_KEY;
    global.fetch = jest.fn();
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe("isCentrifugoServerApiConfigured", () => {
    it("requires explicit CENTRIFUGO_SERVER_API_ENABLED=true plus valid http/https URL and API key", () => {
      expect(isCentrifugoServerApiConfigured()).toBe(false);

      // Legacy deployments that already set URL+KEY pointing at port 443/8000
      // must stay on WebSocket until operators explicitly opt in.
      process.env.CENTRIFUGO_API_URL = "https://relay.example.com";
      process.env.CENTRIFUGO_API_KEY = "secret-key";
      expect(isCentrifugoServerApiConfigured()).toBe(false);

      process.env.CENTRIFUGO_SERVER_API_ENABLED = "false";
      expect(isCentrifugoServerApiConfigured()).toBe(false);

      process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
      expect(isCentrifugoServerApiConfigured()).toBe(true);

      process.env.CENTRIFUGO_API_KEY = "   ";
      expect(isCentrifugoServerApiConfigured()).toBe(false);

      process.env.CENTRIFUGO_API_KEY = "secret-key";
      process.env.CENTRIFUGO_API_URL = "wss://relay.example.com";
      expect(isCentrifugoServerApiConfigured()).toBe(false);

      process.env.CENTRIFUGO_API_URL = "not-a-url";
      expect(isCentrifugoServerApiConfigured()).toBe(false);
    });
  });

  describe("publishViaCentrifugoServerApi", () => {
    beforeEach(() => {
      process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
      process.env.CENTRIFUGO_API_URL = "https://relay.example.com/api/";
      process.env.CENTRIFUGO_API_KEY = "test-api-key";
    });

    it("normalizes trailing /api and posts channel data with X-API-Key", async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({ result: {} }),
      });

      await publishViaCentrifugoServerApi("sandbox:connection:c1#u1", {
        type: "command",
        commandId: "cmd-1",
      });

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
      expect(url).toBe("https://relay.example.com/api/publish");
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({
        "Content-Type": "application/json",
        "X-API-Key": "test-api-key",
      });
      expect(JSON.parse(init.body)).toEqual({
        channel: "sandbox:connection:c1#u1",
        data: { type: "command", commandId: "cmd-1" },
      });
      expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    // A 5xx answers a request that was sent and may have been published; a 4xx
    // is refused before publication, so callers may fail it definitely.
    it.each([
      [500, true],
      [502, true],
      [503, true],
      [400, false],
      [401, false],
      [413, false],
    ])(
      "cancels the body of HTTP %s and reports uncertain delivery: %s",
      async (status, uncertain) => {
        const cancel = jest.fn().mockResolvedValue(undefined);
        (global.fetch as jest.Mock).mockResolvedValue({
          ok: false,
          status,
          body: { cancel },
        });

        const caught = await publishViaCentrifugoServerApi(
          "sandbox:connection:c1#u1",
          { a: 1 },
        ).catch((error: unknown) => error);

        expect(caught).toBeInstanceOf(CentrifugoServerApiError);
        expect(caught).toMatchObject({ status, timedOut: false });
        expect(isCentrifugoPublishTimeout(caught)).toBe(uncertain);
        expect((caught as CentrifugoServerApiError).uncertainStage).toBe(
          uncertain ? "http_5xx" : undefined,
        );
        expect(cancel).toHaveBeenCalledTimes(1);
      },
    );

    it("throws on Centrifugo API-level errors returned with HTTP 200", async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({
          error: { code: 102, message: "unknown channel" },
        }),
      });

      await expect(
        publishViaCentrifugoServerApi("unknown:chan", { a: 1 }),
      ).rejects.toMatchObject({
        name: "CentrifugoServerApiError",
        apiCode: 102,
        uncertainStage: undefined,
      });
    });

    it("maps request timeouts to code 1 so publish-uncertainty guards treat them as uncertain", async () => {
      const timeoutError = new DOMException(
        "The operation timed out.",
        "TimeoutError",
      );
      (global.fetch as jest.Mock).mockRejectedValue(timeoutError);

      let caught: unknown;
      try {
        await publishViaCentrifugoServerApi(
          "sandbox:connection:c1#u1",
          { type: "command" },
          { timeoutMs: 25 },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(CentrifugoServerApiError);
      expect(caught).toMatchObject({
        code: 1,
        timedOut: true,
        uncertainStage: "request_timeout",
      });
      expect(isCentrifugoPublishTimeout(caught)).toBe(true);
    });

    it("separates a deadline reached while reading the response from a request timeout", async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
      });

      const caught = await publishViaCentrifugoServerApi(
        "sandbox:connection:c1#u1",
        { type: "file_write" },
      ).catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(CentrifugoServerApiError);
      expect(caught).toMatchObject({
        code: 1,
        timedOut: true,
        uncertainStage: "response_timeout",
      });
      expect(isCentrifugoPublishTimeout(caught)).toBe(true);
    });

    it("rethrows caller abort reasons without misclassifying them as publish timeouts", async () => {
      const controller = new AbortController();
      const stopReason = new Error("user-stop");
      (global.fetch as jest.Mock).mockImplementation(
        async (_url: string, init: RequestInit) => {
          controller.abort(stopReason);
          throw init.signal?.reason ?? stopReason;
        },
      );

      let caught: unknown;
      try {
        await publishViaCentrifugoServerApi(
          "sandbox:connection:c1#u1",
          { type: "command" },
          { signal: controller.signal },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBe(stopReason);
      expect(isCentrifugoPublishTimeout(caught)).toBe(false);
    });

    it("marks HTTP 200 body/JSON parse failures as uncertain (code 1, timedOut false)", async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => {
          throw new SyntaxError("Unexpected end of JSON input");
        },
      });

      let caught: unknown;
      try {
        await publishViaCentrifugoServerApi("sandbox:connection:c1#u1", {
          type: "file_write",
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(CentrifugoServerApiError);
      expect(caught).toMatchObject({
        code: 1,
        timedOut: false,
        uncertainStage: "response_unreadable",
      });
      expect(isCentrifugoPublishTimeout(caught)).toBe(true);
    });

    it.each([
      [
        "ECONNRESET after send",
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("read ECONNRESET"), {
            code: "ECONNRESET",
          }),
        }),
      ],
      [
        "UND_ERR_SOCKET mid-response",
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("other side closed"), {
            code: "UND_ERR_SOCKET",
          }),
        }),
      ],
      ["bare fetch failure with unknown cause", new TypeError("fetch failed")],
    ])(
      "marks post-send transport rejection (%s) as uncertain (code 1, timedOut false)",
      async (_label, fetchError) => {
        (global.fetch as jest.Mock).mockRejectedValue(fetchError);

        let caught: unknown;
        try {
          await publishViaCentrifugoServerApi("sandbox:connection:c1#u1", {
            type: "file_write",
          });
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(CentrifugoServerApiError);
        expect(caught).toMatchObject({
          code: 1,
          timedOut: false,
          uncertainStage: "request_transport",
        });
        expect(isCentrifugoPublishTimeout(caught)).toBe(true);
      },
    );

    it.each([
      [
        "ECONNREFUSED",
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          }),
        }),
      ],
      [
        "ENOTFOUND",
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), {
            code: "ENOTFOUND",
          }),
        }),
      ],
      [
        "dual-stack AggregateError ECONNREFUSED",
        new TypeError("fetch failed", {
          cause: new AggregateError([
            Object.assign(new Error("connect ECONNREFUSED ::1:9000"), {
              code: "ECONNREFUSED",
            }),
            Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9000"), {
              code: "ECONNREFUSED",
            }),
          ]),
        }),
      ],
    ])(
      "classifies definite pre-send failure (%s) without code 1 so callers fail fast",
      async (_label, fetchError) => {
        (global.fetch as jest.Mock).mockRejectedValue(fetchError);

        let caught: unknown;
        try {
          await publishViaCentrifugoServerApi("sandbox:connection:c1#u1", {
            type: "file_write",
          });
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(CentrifugoServerApiError);
        expect(caught).toMatchObject({
          code: undefined,
          timedOut: false,
          uncertainStage: undefined,
        });
        expect(isCentrifugoPublishTimeout(caught)).toBe(false);
      },
    );
  });

  describe("presenceViaCentrifugoServerApi", () => {
    beforeEach(() => {
      process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
      process.env.CENTRIFUGO_API_URL = "http://127.0.0.1:9000";
      process.env.CENTRIFUGO_API_KEY = "test-api-key";
    });

    it("parses snake_case conn_info clients compatible with presenceHasConnectionId", async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({
          result: {
            presence: {
              "client-uuid-1": {
                user: "user-1",
                client: "client-uuid-1",
                conn_info: { connectionId: "conn-live" },
              },
            },
          },
        }),
      });

      const result = await presenceViaCentrifugoServerApi(
        "sandbox:connection:conn-live#user-1",
      );

      expect(presenceHasConnectionId(result, "conn-live")).toBe(true);
      expect(presenceHasConnectionId(result, "conn-other")).toBe(false);
    });
  });

  describe("batchPresenceViaCentrifugoServerApi", () => {
    beforeEach(() => {
      process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
      process.env.CENTRIFUGO_API_URL = "http://127.0.0.1:9000";
      process.env.CENTRIFUGO_API_KEY = "test-api-key";
    });

    it("short-circuits empty channel lists without making any HTTP request", async () => {
      const result = await batchPresenceViaCentrifugoServerApi([]);
      expect(result.size).toBe(0);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("queries multiple channels in one parallel /api/batch request", async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({
          replies: [
            {
              presence: {
                presence: {
                  "client-1": {
                    user: "u1",
                    client: "client-1",
                    conn_info: { connectionId: "conn-1" },
                  },
                },
              },
            },
            {
              presence: {
                presence: {},
              },
            },
          ],
        }),
      });

      const results = await batchPresenceViaCentrifugoServerApi([
        "sandbox:connection:conn-1#u1",
        "sandbox:connection:conn-2#u1",
      ]);

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
      expect(url).toBe("http://127.0.0.1:9000/api/batch");
      expect(JSON.parse(init.body)).toEqual({
        parallel: true,
        commands: [
          { presence: { channel: "sandbox:connection:conn-1#u1" } },
          { presence: { channel: "sandbox:connection:conn-2#u1" } },
        ],
      });

      expect(
        presenceHasConnectionId(
          results.get("sandbox:connection:conn-1#u1")!,
          "conn-1",
        ),
      ).toBe(true);
      expect(
        presenceHasConnectionId(
          results.get("sandbox:connection:conn-2#u1")!,
          "conn-2",
        ),
      ).toBe(false);
    });

    it("fails the batch when any per-channel reply contains an API error or count mismatches", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          replies: [
            { presence: { presence: {} } },
            { error: { code: 100, message: "internal error" } },
          ],
        }),
      });

      await expect(
        batchPresenceViaCentrifugoServerApi([
          "sandbox:connection:c1#u1",
          "sandbox:connection:c2#u1",
        ]),
      ).rejects.toMatchObject({
        name: "CentrifugoServerApiError",
        apiCode: 100,
      });

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          replies: [{ presence: { presence: {} } }],
        }),
      });

      await expect(
        batchPresenceViaCentrifugoServerApi([
          "sandbox:connection:c1#u1",
          "sandbox:connection:c2#u1",
        ]),
      ).rejects.toBeInstanceOf(CentrifugoServerApiError);
    });
  });

  describe("docker/centrifugo/config.json security contract", () => {
    it("keeps websocket_compression disabled on Centrifugo v5 (no decompressed size limit) and isolates API on internal_port", () => {
      const configPath = path.join(
        process.cwd(),
        "docker",
        "centrifugo",
        "config.json",
      );
      const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<
        string,
        unknown
      >;

      expect(config.websocket_compression).not.toBe(true);
      expect(config.internal_port).toBe(9000);
    });
  });
});

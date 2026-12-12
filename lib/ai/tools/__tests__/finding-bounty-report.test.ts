/** @jest-environment node */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { z } from "zod";

const enabled = jest.fn<any>();
const compose = jest.fn<any>();
const logError = jest.fn<any>();
jest.mock("@/lib/findings/bounty-policy", () => ({
  isFindingBountyReportEnabled: (...args: unknown[]) => enabled(...args),
}));
jest.mock("@/lib/findings/bounty-report-service", () => ({
  composeBountyReport: (...args: unknown[]) => compose(...args),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { error: (...args: unknown[]) => logError(...args) },
}));

const tools = () => import("../finding-bounty-report");

const SECRET = "q7Rz2Lm9Xc4Vb8Nk1Ty6Hp3Wd5Fg0Js2Qa7Ue9Ko4";
const context = {
  userID: "user-1",
  chatId: "chat-1",
  assistantMessageId: "message-1",
  triggerRunId: "run_1",
} as any;

const evidence = { kind: "evidence" as const, steps: [1] };
const metrics = {
  attack_vector: "N",
  attack_complexity: "L",
  attack_requirements: "N",
  privileges_required: "L",
  user_interaction: "N",
  vulnerable_confidentiality: "L",
  vulnerable_integrity: "N",
  vulnerable_availability: "N",
  subsequent_confidentiality: "N",
  subsequent_integrity: "N",
  subsequent_availability: "N",
};
const input = (overrides: Record<string, unknown> = {}) => ({
  finding_id: "finding-1",
  expected_updated_at: 100,
  cwe_name: "Authorization Bypass Through User-Controlled Key",
  accounts: [{ name: "User A", role: "attacker", session: "<USER_A_SESSION>" }],
  steps: [
    {
      kind: "exploit",
      actor: "User A",
      action: "Read User B's draft.",
      request: {
        method: "GET",
        url: "https://app.example.test/api/v2/drafts/10482",
        headers: [{ name: "Cookie", value: "session=<USER_A_SESSION>" }],
      },
      response: { status: 200, headers: [{ name: "X-Id", value: "1" }] },
    },
  ],
  cvss40: {
    metrics,
    basis: Object.fromEntries(
      Object.keys(metrics).map((key) => [key, evidence]),
    ),
  },
  ...overrides,
});

const run = async (args: Record<string, unknown>, ctx = context) => {
  const { createComposeBountyReport } = await tools();
  return (createComposeBountyReport(ctx) as any).execute(args, {});
};

beforeEach(() => {
  jest.clearAllMocks();
  enabled.mockResolvedValue(true);
});

describe("compose_bounty_report", () => {
  it("re-checks the flag and does nothing when it is off", async () => {
    enabled.mockResolvedValue(false);
    expect(await run(input())).toMatchObject({ error: "unavailable" });
    expect(compose).not.toHaveBeenCalled();
  });

  it("needs a server-side response id", async () => {
    expect(
      await run(input(), { ...context, assistantMessageId: undefined }),
    ).toMatchObject({ error: "unavailable" });
    expect(compose).not.toHaveBeenCalled();
  });

  it("takes provenance from the context and passes headers in order", async () => {
    compose.mockResolvedValue({
      success: false,
      error: "conflict",
      message: "x",
    });
    await run(input({ asset: "https://drafts.example.test" }));
    expect(compose).toHaveBeenCalledWith({
      userId: "user-1",
      chatId: "chat-1",
      findingId: "finding-1",
      assistantMessageId: "message-1",
      triggerRunId: "run_1",
      expectedUpdatedAt: 100,
      input: expect.objectContaining({
        asset: "https://drafts.example.test",
        cweName: "Authorization Bypass Through User-Controlled Key",
        steps: [
          expect.objectContaining({
            request: expect.objectContaining({
              headers: [["Cookie", "session=<USER_A_SESSION>"]],
            }),
            response: expect.objectContaining({ headers: [["X-Id", "1"]] }),
          }),
        ],
      }),
    });
  });

  it("passes the run's abort signal to the compose, so Stop reaches the save", async () => {
    compose.mockResolvedValue({
      success: false,
      error: "conflict",
      message: "x",
    });
    const { createComposeBountyReport } = await tools();
    const controller = new AbortController();
    await (createComposeBountyReport(context) as any).execute(input(), {
      abortSignal: controller.signal,
    });
    expect(compose).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: controller.signal }),
    );
  });

  it("returns ids, kinds, confidence and checks, never hashes or pointers", async () => {
    compose.mockResolvedValue({
      success: true,
      reportId: "finding-1@2",
      version: 2,
      canExport: false,
      checks: [{ id: "secrets", status: "block", message: "Possible secret." }],
      secrets: [
        {
          id: "high_entropy-1",
          kind: "high_entropy",
          confidence: "low",
          steps: [1],
          keepAvailable: true,
          value_sha256: "a".repeat(64),
          restore: { field: "evidence", offset: 0, length: 40 },
        },
      ],
      rawCredentialsInSteps: 1,
    });
    const result = await run(input());
    expect(result).toEqual({
      success: true,
      report_id: "finding-1@2",
      version: 2,
      can_export: false,
      checks: [{ id: "secrets", status: "block", message: "Possible secret." }],
      secrets: [
        {
          id: "high_entropy-1",
          kind: "high_entropy",
          confidence: "low",
          steps: [1],
        },
      ],
      raw_credentials_in_steps: 1,
      message:
        "Saved. 1 credential value(s) were written out in steps and were redacted; use placeholders instead.",
    });
  });

  it("reports an unexpected failure without its content", async () => {
    compose.mockRejectedValue(new Error(`boom ${SECRET}`));
    const result = await run(input());
    expect(result).toMatchObject({ success: false, error: "general" });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(logError).toHaveBeenCalledTimes(1);
    const [message, fields] = logError.mock.calls[0] as [
      string,
      { error: Error },
    ];
    expect(message).not.toContain(SECRET);
    expect(fields.error).toBeInstanceOf(Error);
    expect(fields.error.message).not.toContain(SECRET);
    expect(fields.error.stack ?? "").not.toContain(SECRET);
  });

  it("bounds the input and requires a placeholder session and all CVSS 4.0 metrics", async () => {
    const { createComposeBountyReport } = await tools();
    const schema = (createComposeBountyReport(context) as any)
      .inputSchema as z.ZodType;
    expect(schema.safeParse(input()).success).toBe(true);
    expect(
      schema.safeParse(
        input({
          accounts: [{ name: "User A", role: "attacker", session: SECRET }],
        }),
      ).success,
    ).toBe(false);
    const { attack_vector: _dropped, ...partial } = metrics;
    expect(
      schema.safeParse(
        input({ cvss40: { ...input().cvss40, metrics: partial } }),
      ).success,
    ).toBe(false);
    expect(schema.safeParse(input({ steps: [] })).success).toBe(false);
  });

  it("rejects any model-supplied provenance field and forwards optional capture_ref with a lazy sandbox reader", async () => {
    const { createComposeBountyReport } = await tools();
    const schema = (createComposeBountyReport(context) as any)
      .inputSchema as z.ZodType;
    for (const provenance of ["captured", "reconstructed"]) {
      expect(
        schema.safeParse(
          input({
            steps: [{ ...input().steps[0], provenance }],
          }),
        ).success,
      ).toBe(false);
    }
    const withRef = input({
      steps: [
        { ...input().steps[0], capture_ref: "/workspace/evidence/idor.http" },
      ],
    });
    expect(schema.safeParse(withRef).success).toBe(true);

    const streamOf = (text: string | Uint8Array) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            typeof text === "string" ? new TextEncoder().encode(text) : text,
          );
          controller.close();
        },
      });
    const read = jest.fn(async () =>
      streamOf("GET /api/v2/drafts/10482 HTTP/1.1\n"),
    );
    const getSandbox = jest.fn(async () => ({ sandbox: { files: { read } } }));
    compose.mockResolvedValue({
      success: false,
      error: "conflict",
      message: "x",
    });

    await run(withRef, { ...context, sandboxManager: { getSandbox } });
    expect(getSandbox).not.toHaveBeenCalled();
    const passed = compose.mock.calls[0][0] as {
      input: { steps: Array<{ capture_ref?: string }> };
      readCaptureFile?: (path: string) => Promise<string | Uint8Array | null>;
    };
    expect(passed.input.steps[0].capture_ref).toBe(
      "/workspace/evidence/idor.http",
    );
    expect(typeof passed.readCaptureFile).toBe("function");
    expect(
      await passed.readCaptureFile!("/workspace/evidence/idor.http"),
    ).toEqual(new TextEncoder().encode("GET /api/v2/drafts/10482 HTTP/1.1\n"));
    expect(getSandbox).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(
      "/workspace/evidence/idor.http",
      expect.objectContaining({ format: "stream", user: "user" }),
    );

    // HTTP chunks can split the bytes of a single UTF-8 character.
    const wire = Buffer.concat([
      Buffer.from(
        "GET /stream HTTP/1.1\r\nHost: app.example.test\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n",
      ),
      Buffer.from([0xc3]),
      Buffer.from("\r\n1\r\n"),
      Buffer.from([0xa9]),
      Buffer.from("\r\n0\r\n\r\n"),
    ]);
    read.mockResolvedValueOnce(streamOf(wire));
    const captured = await passed.readCaptureFile!("/workspace/utf8.http");
    const { captureContainsStepExchange } =
      await import("@/lib/findings/bounty-capture-verification");
    const step = {
      request: {
        method: "GET",
        url: "https://app.example.test/stream",
        headers: [],
      },
      response: { status: 200, headers: [], body: "é" },
    };
    expect(captureContainsStepExchange(captured!, step)).toBe(true);
    expect(
      captureContainsStepExchange(captured!, {
        ...step,
        response: { ...step.response, body: "wrong" },
      }),
    ).toBe(false);

    // Binary content and failing sandbox reads fail closed as null.
    read.mockResolvedValueOnce(streamOf("HTTP/1.1 200 OK\0binary"));
    expect(
      await passed.readCaptureFile!("/workspace/evidence/binary.bin"),
    ).toBeNull();
    read.mockRejectedValueOnce(new Error("ENOENT"));
    expect(
      await passed.readCaptureFile!("/workspace/evidence/missing.http"),
    ).toBeNull();
  });

  it.each([false, true])(
    "skips unbounded reads when stat is unavailable (native relay %s)",
    async (native) => {
      const read = jest.fn().mockResolvedValue("unbounded");
      const getSandbox = async () => ({
        sandbox: {
          sandboxKind: "centrifugo",
          supportsNativeFileRelay: () => native,
          files: { read, readText: read },
        },
      });
      compose.mockResolvedValue({
        success: false,
        error: "conflict",
        message: "x",
      });
      await run(input(), { ...context, sandboxManager: { getSandbox } });
      const passed = compose.mock.calls[0][0] as {
        readCaptureFile: (path: string) => Promise<unknown>;
      };
      expect(await passed.readCaptureFile("/workspace/sample.http")).toBeNull();
      expect(read).not.toHaveBeenCalled();
    },
  );

  it("stats oversized native files before readText, rejects truncated reads, forwards deadline signal, and aborts pending getSandbox", async () => {
    const stat = jest.fn<any>();
    const readText = jest.fn<any>();
    const nativeSandbox = {
      sandboxKind: "centrifugo",
      supportsNativeFileRelay: () => true,
      files: { stat, readText },
    };
    const getSandbox = jest.fn(async () => ({ sandbox: nativeSandbox }));
    compose.mockResolvedValue({
      success: false,
      error: "conflict",
      message: "x",
    });

    await run(input(), { ...context, sandboxManager: { getSandbox } });
    const passed = compose.mock.calls[0][0] as {
      readCaptureFile: (
        path: string,
        abortSignal?: AbortSignal,
      ) => Promise<string | null>;
    };

    // Oversized file is rejected at stat without calling readText.
    stat.mockResolvedValueOnce({ kind: "file", sizeBytes: 5 * 1024 * 1024 });
    expect(
      await passed.readCaptureFile("/workspace/evidence/huge.log"),
    ).toBeNull();
    expect(readText).not.toHaveBeenCalled();

    // Truncated native read fails closed even when tooLarge is false.
    stat.mockResolvedValueOnce({ kind: "file", sizeBytes: 1024 });
    readText.mockResolvedValueOnce({
      content: "GET /api HTTP/1.1\n",
      tooLarge: false,
      truncated: true,
    });
    expect(
      await passed.readCaptureFile("/workspace/evidence/trunc.http"),
    ).toBeNull();
    expect(readText).toHaveBeenCalledWith(
      "/workspace/evidence/trunc.http",
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        timeoutMs: 10_000,
      }),
    );

    // Aborting while sandbox acquisition is pending settles promptly.
    compose.mockClear();
    const pendingGetSandbox = jest.fn(
      () => new Promise<{ sandbox: unknown }>(() => {}),
    );
    await run(input(), {
      ...context,
      sandboxManager: { getSandbox: pendingGetSandbox },
    });
    const abortable = compose.mock.calls[0][0] as {
      readCaptureFile: (
        path: string,
        abortSignal?: AbortSignal,
      ) => Promise<string | null>;
    };
    const controller = new AbortController();
    const readPromise = abortable.readCaptureFile(
      "/workspace/evidence/idor.http",
      controller.signal,
    );
    controller.abort(new Error("user stopped"));
    await expect(readPromise).rejects.toThrow("user stopped");
  });

  it("takes the response's HTTP version and refuses HTTP/2 with a reason", async () => {
    const { createComposeBountyReport } = await tools();
    const schema = (createComposeBountyReport(context) as any)
      .inputSchema as z.ZodType;
    const withVersion = (http_version: string) =>
      input({
        steps: [
          {
            ...input().steps[0],
            response: { http_version, status: 200, headers: [] },
          },
        ],
      });
    expect(schema.safeParse(withVersion("HTTP/1.0")).success).toBe(true);
    const refused = schema.safeParse(withVersion("HTTP/2"));
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0].message).toMatch(
      /raw request needs an HTTP\/1\.1 capture/,
    );

    compose.mockResolvedValue({
      success: false,
      error: "conflict",
      message: "x",
    });
    await run(withVersion("HTTP/1.0"));
    expect(compose).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          steps: [
            expect.objectContaining({
              response: expect.objectContaining({ http_version: "HTTP/1.0" }),
            }),
          ],
        }),
      }),
    );
  });

  it("keeps the prompt the Agent sees", async () => {
    const { createComposeBountyReport } = await tools();
    const created = createComposeBountyReport(context) as any;
    expect(created.description).toMatchSnapshot("description");
    expect(z.toJSONSchema(created.inputSchema)).toMatchSnapshot("input schema");
  });
});

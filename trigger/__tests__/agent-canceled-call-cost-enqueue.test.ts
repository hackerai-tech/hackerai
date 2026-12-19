/** @jest-environment node */
import { tasks } from "@trigger.dev/sdk";
import { enqueueCanceledCallCostRecovery } from "../agent-canceled-call-cost";
import type { CanceledCallCostRecovery } from "@/lib/analytics/agent-canceled-call-cost";

jest.mock("@/app/posthog", () => ({ __esModule: true, default: jest.fn() }));
jest.mock("@/lib/db/actions", () => ({ logUsageRecord: jest.fn() }));

// Its crypto helpers load `uncrypto` by dynamic import, which Jest's CommonJS
// runtime cannot do; give them Node's implementation. (Jest hoists this call,
// so the SDK's own core package is resolved inline.)
jest.mock(
  require.resolve("./utils/crypto.js", {
    paths: [
      require("node:path").dirname(
        require.resolve("@trigger.dev/core/v3", {
          paths: [require.resolve("@trigger.dev/sdk")],
        }),
      ),
    ],
  }),
  () => {
    const crypto = jest.requireActual("node:crypto");
    return {
      randomUUID: async () => crypto.randomUUID(),
      digestSHA256: async (data: string) =>
        crypto.createHash("sha256").update(data).digest("hex"),
    };
  },
);
// The SDK reads the running task from this global; set it as a worker would.
const { taskContext } = jest.requireActual(
  require.resolve("@trigger.dev/core/v3", {
    paths: [require.resolve("@trigger.dev/sdk")],
  }),
);

const PARENT_RUN_ID = "run_canceledparent1";
const payload: CanceledCallCostRecovery = {
  trigger_run_id: PARENT_RUN_ID,
  generation_id: "gen-123-abc",
  user_id: "user_owner",
  chat_id: "chat-1",
  subscription: "pro",
  endpoint: "/api/agent",
};

const workerEnv = {
  TRIGGER_API_URL: "https://trigger.invalid",
  TRIGGER_SECRET_KEY: "tr_preview_test-only",
  TRIGGER_PREVIEW_BRANCH: "hac-281-preview",
  TRIGGER_VERSION: "20261218.3",
};
const previousEnv = Object.fromEntries(
  Object.keys(workerEnv).map((key) => [key, process.env[key]]),
);

type Sent = { url: string; headers: Headers; body: any };
let sent: Sent[];

beforeEach(() => {
  Object.assign(process.env, workerEnv);
  sent = [];
  jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    sent.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    // A server-issued token spares the SDK from signing one itself.
    return Response.json(
      { id: `run_lookup${sent.length}` },
      { headers: { "x-trigger-jwt": "test-only" } },
    );
  });
});

function setParent(isTest: boolean) {
  const run = { id: PARENT_RUN_ID, isTest };
  taskContext.setGlobalTaskContext({
    ctx: { run },
    worker: { id: "worker_1", version: workerEnv.TRIGGER_VERSION },
    isWarmStart: false,
  });
  return run;
}

afterEach(() => {
  taskContext.setGlobalTaskContext(undefined);
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  jest.restoreAllMocks();
});

it("triggers the delayed lookup as a top-level run, so canceling the Agent run cannot cancel it", async () => {
  const parent = setParent(false);
  // Fixture check: an ordinary trigger from this context becomes a child.
  await tasks.trigger("agent-canceled-call-cost", payload);
  expect(sent[0].body.options.parentRunId).toBe(PARENT_RUN_ID);

  await enqueueCanceledCallCostRecovery(payload, parent);
  await enqueueCanceledCallCostRecovery(payload, parent);
  await enqueueCanceledCallCostRecovery(
    {
      ...payload,
      generation_id: "gen-456-def",
    },
    parent,
  );

  const [first, repeated, otherGeneration] = sent.slice(1);
  expect(first.url).toBe(
    "https://trigger.invalid/api/v1/tasks/agent-canceled-call-cost/trigger",
  );
  // Same environment and Preview branch as the requesting worker.
  expect(first.headers.get("authorization")).toBe(
    `Bearer ${workerEnv.TRIGGER_SECRET_KEY}`,
  );
  expect(first.headers.get("x-trigger-branch")).toBe(
    workerEnv.TRIGGER_PREVIEW_BRANCH,
  );
  expect(JSON.parse(first.body.payload).json).toEqual(payload);
  expect(first.body.options).toMatchObject({
    queue: { name: "agent-canceled-call-cost" },
    delay: "10s",
    ttl: "5m",
    idempotencyKeyTTL: "1d",
    lockToVersion: workerEnv.TRIGGER_VERSION,
  });
  expect(first.body.options).not.toHaveProperty("parentRunId");

  // One lookup per run and generation.
  expect(first.body.options.idempotencyKey).toEqual(expect.any(String));
  expect(repeated.body.options.idempotencyKey).toBe(
    first.body.options.idempotencyKey,
  );
  expect(otherGeneration.body.options.idempotencyKey).not.toBe(
    first.body.options.idempotencyKey,
  );
});

it("keys a direct Inference lookup by its own request ID, once", async () => {
  const parent = setParent(false);
  const { generation_id: _, ...shared } = payload;
  const inference: CanceledCallCostRecovery = {
    ...shared,
    inference_request_id: "0b6f8f4e-3c1a-4d2b-9e7f-5a6b7c8d9e0f",
    inference_sent_at: "2026-12-18T23:59:50.000Z",
  };
  await enqueueCanceledCallCostRecovery(inference, parent);
  await enqueueCanceledCallCostRecovery(inference, parent);
  await enqueueCanceledCallCostRecovery(payload, parent);

  const [first, repeated, generation] = sent;
  expect(JSON.parse(first.body.payload).json).toEqual(inference);
  expect(repeated.body.options.idempotencyKey).toBe(
    first.body.options.idempotencyKey,
  );
  expect(generation.body.options.idempotencyKey).not.toBe(
    first.body.options.idempotencyKey,
  );
});

it("keeps dashboard test lookups in the test run tree", async () => {
  const parent = setParent(true);
  await enqueueCanceledCallCostRecovery(payload, parent);
  expect(sent[0].body.options).toMatchObject({
    test: true,
    parentRunId: PARENT_RUN_ID,
  });
});

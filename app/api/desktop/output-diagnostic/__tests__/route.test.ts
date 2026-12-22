/** @jest-environment node */
import { createHash, randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import {
  CentrifugoSandbox,
  type FileRequestInput,
} from "@/lib/ai/tools/utils/centrifugo-sandbox";
import { POST } from "../route";

jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/lib/posthog/server", () => ({ phLogger: { event: jest.fn() } }));
jest.mock("@/lib/posthog/logs", () => ({ emitPostHogLog: jest.fn() }));
jest.mock("@/lib/centrifugo/jwt", () => ({}));
jest.mock("@/lib/desktop/authorized-operation", () => ({}));
const mockAuth = jest.fn();
const mockSuspension = jest.fn();
const mockQuery = jest.fn();
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserID: (...args: unknown[]) => mockAuth(...args),
}));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: (...args: unknown[]) =>
    mockSuspension(...args),
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ query: mockQuery }),
}));
const mockStore = new Map<string, unknown>();
jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => ({
    get: async (k: string) => mockStore.get(k),
    del: async (k: string) => mockStore.delete(k),
    set: async (k: string, v: unknown, opts: { nx?: boolean }) => {
      if (opts.nx && mockStore.has(k)) return null;
      mockStore.set(k, v);
      return "OK";
    },
  }),
}));

const userId = "owner";
const environmentId = randomUUID();
const connectionId = randomUUID();
const root = "C:\\QA fixtures";
const target = { userId, environmentId, root };
const connection = {
  connectionId,
  environmentId,
  isDesktop: true,
  osInfo: { platform: "win32" },
  capabilities: { files: true },
  lastSeen: Date.now(),
};
const origin = "https://hackerai.co";
const post = (
  action: string,
  fields: Record<string, unknown> = {},
  from = origin,
) =>
  POST(
    new Request(origin + "/api/desktop/output-diagnostic", {
      method: "POST",
      headers: {
        origin: from,
        "content-type": "application/json",
        "user-agent": "HackerAI-Desktop/1.0",
      },
      body: JSON.stringify({ connectionId, action, ...fields }),
    }) as NextRequest,
  );

const env = process.env;
let path = "";
let data = Buffer.alloc(0);
const relay = jest.fn(async (input: FileRequestInput) => {
  switch (input.type) {
    case "file_write":
    case "file_append": {
      if (input.type === "file_write") path = input.path;
      if (input.path !== path || !input.isBase64)
        throw new Error("unexpected write");
      data = Buffer.concat([data, Buffer.from(input.content, "base64")]);
      return { type: "file_ok" };
    }
    case "file_list":
      return { type: "file_list_result", entries: [] };
    case "file_read":
      if (input.path !== path) throw new Error("wrong file");
      return {
        type: "file_read_result",
        path,
        sizeBytes: data.length,
        totalLines: 3000,
        content: data.toString(),
      };
    default:
      throw new Error("unexpected file operation");
  }
});

beforeEach(() => {
  process.env = {
    ...env,
    DESKTOP_OUTPUT_DIAGNOSTIC: JSON.stringify(target),
    CONVEX_SERVICE_ROLE_KEY: "test",
    CENTRIFUGO_TOKEN_SECRET: "test",
    CENTRIFUGO_WS_URL: "test",
  };
  mockStore.clear();
  mockAuth.mockResolvedValue(userId);
  mockQuery.mockResolvedValue([connection]);
  data = Buffer.alloc(0);
  path = "";
  jest.clearAllMocks();
  // Keep the real handler, saver and chunking. Substitute only the relay boundary.
  jest
    .spyOn(
      CentrifugoSandbox.prototype as unknown as {
        runFileRequest: typeof relay;
      },
      "runFileRequest",
    )
    .mockImplementation(relay);
});
afterEach(() => {
  process.env = env;
  jest.restoreAllMocks();
});

it("saves the exact CRLF fixture and rereads the same file on a reconnected session without writing again", async () => {
  expect(await (await post("status")).json()).toEqual({ previous: null });
  expect(relay).not.toHaveBeenCalled();
  const response = await post("run");
  expect(response.status).toBe(200);
  const proof = await response.json();
  const expected = Buffer.from(
    Array.from(
      { length: 3000 },
      (_, i) =>
        "QA-" +
        String(i + 1).padStart(5, "0") +
        " blue sky " +
        proof.id +
        "\r\n",
    ).join(""),
  );
  expect(data.equals(expected)).toBe(true);
  expect(path).toMatch(
    /^C:\/QA fixtures\/\.hackerai\/terminal_full_output\/chat-[\da-f]{16}\/[^/]+\.txt$/,
  );
  expect(proof).toEqual({
    id: expect.stringMatching(/^[0-9a-f]{24}$/),
    bytes: 132000,
    lines: 3000,
    sha256: createHash("sha256").update(expected).digest("hex"),
    notice:
      "[Full output (132000 chars) saved to: " +
      path.slice(root.length + 1) +
      "]",
  });
  expect((await post("run")).status).toBe(429);
  const replacement = randomUUID();
  mockQuery.mockResolvedValue([{ ...connection, connectionId: replacement }]);
  expect((await post("verify", { id: proof.id })).status).toBe(409);
  expect(
    await (await post("status", { connectionId: replacement })).json(),
  ).toEqual({ previous: proof.id });
  expect(
    await (
      await post("verify", { connectionId: replacement, id: proof.id })
    ).json(),
  ).toEqual(proof);
  expect(relay.mock.calls.map(([op]) => op.type)).toEqual([
    "file_write",
    "file_append",
    "file_append",
    "file_append",
    "file_list",
    "file_read",
    "file_read",
  ]);
});
it("still verifies a receipt whose file name was saved without a size", async () => {
  const proof = await (await post("run")).json();
  for (const [key, value] of mockStore) {
    const receipt = value as { file?: string };
    if (receipt.file)
      mockStore.set(key, {
        ...receipt,
        file: receipt.file.replace(/_\d+b\.txt$/, ".txt"),
      });
  }
  path = path.replace(/_\d+b\.txt$/, ".txt");

  expect(await (await post("status")).json()).toEqual({ previous: proof.id });
  expect((await post("verify", { id: proof.id })).status).toBe(200);
});
it("rejects stale receipts and same-length corruption without exposing the file", async () => {
  const proof = await (await post("run")).json();
  relay.mockClear();
  expect((await post("verify", { id: "0".repeat(24) })).status).toBe(409);
  expect(relay).not.toHaveBeenCalled();
  data.write("PRIVATE");
  const failed = await post("verify", { id: proof.id });
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({});
  expect(relay.mock.calls.map(([op]) => op.type)).toEqual(["file_read"]);
});
it("fails closed on missing enrollment, different owner, cross-origin writes, or extra input", async () => {
  expect((await post("run", {}, "https://other.invalid")).status).toBe(403);
  for (const fields of [
    { path: "C:/unrelated" },
    { command: "unexpected" },
    { content: "unexpected" },
    { id: "0".repeat(24) },
  ])
    expect((await post("run", fields)).status).toBe(400);
  mockAuth.mockResolvedValueOnce("someone_else");
  expect((await post("run")).status).toBe(204);
  mockAuth.mockRejectedValueOnce(new Error("no session"));
  expect((await post("run")).status).toBe(204);
  mockSuspension.mockRejectedValueOnce(new Error("suspended"));
  expect((await post("run")).status).not.toBe(200);
  for (const invalid of [
    "/tmp",
    "C:\\QA\\..\\other",
    "\\\\share\\dir",
    "C:\\",
  ]) {
    process.env.DESKTOP_OUTPUT_DIAGNOSTIC = JSON.stringify({
      ...target,
      root: invalid,
    });
    expect((await post("run")).status).toBe(503);
  }
  delete process.env.DESKTOP_OUTPUT_DIAGNOSTIC;
  expect((await post("run")).status).toBe(204);
  expect(mockQuery).not.toHaveBeenCalled();
  expect(relay).not.toHaveBeenCalled();
});
it("does not retain a passing receipt when the initial read is incomplete", async () => {
  // Simulate an acknowledged but incomplete stream rather than a setup failure.
  const partial = jest.fn(async (input: FileRequestInput) => {
    if (input.type === "file_read")
      return {
        type: "file_read_result",
        path: input.path,
        content: "partial",
        sizeBytes: 7,
        totalLines: 1,
        truncated: true,
      };
    if (input.type === "file_list")
      return { type: "file_list_result", entries: [] };
    return { type: "file_ok" };
  });
  jest
    .spyOn(
      CentrifugoSandbox.prototype as unknown as {
        runFileRequest: typeof partial;
      },
      "runFileRequest",
    )
    .mockImplementation(partial);
  expect((await post("run")).status).toBe(503);
  expect(await (await post("status")).json()).toEqual({ previous: null });
  expect(partial.mock.calls.at(-1)?.[0].type).toBe("file_read");
});
it.each([
  { environmentId: randomUUID() },
  { connectionId: randomUUID() },
  { isDesktop: false },
  { osInfo: { platform: "linux" } },
  { lastSeen: 0 },
  { capabilities: { files: false } },
])("refuses a mismatched or unsupported relay %j", async (change) => {
  mockQuery.mockResolvedValue([{ ...connection, ...change }]);
  expect((await post("run")).status).toBe(409);
  expect(relay).not.toHaveBeenCalled();
});

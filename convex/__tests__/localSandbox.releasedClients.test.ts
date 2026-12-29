/** @jest-environment node */
// People update the CLI themselves, so releases already on npm keep calling
// this backend with the arguments they were built with. The CLI's calls are
// untyped, so no typecheck compares the two sides.
jest.mock("../lib/serviceFunctions", () => ({
  query: (definition: unknown) => definition,
  mutation: (definition: unknown) => definition,
  internalMutation: (definition: unknown) => definition,
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("jose", () => ({
  SignJWT: class {
    setProtectedHeader = () => this;
    setExpirationTime = () => this;
    sign = async () => "relay-token";
  },
}));

import { v } from "convex/values";
import { database } from "../../__mocks__/abuse-database";
import * as localSandbox from "../localSandbox";
import schema from "../schema";

/**
 * Convex enforces validators on its servers, not in the handlers Jest runs.
 * Its rule for arguments, stored rows and results: every field is declared,
 * every required field is present, and types match.
 */
function mismatches(validator: any, value: any, path: string): string[] {
  if (value === undefined)
    return validator.isOptional === "optional" ? [] : [`${path} is missing`];
  const matches = (ok: boolean) => (ok ? [] : [`${path} has the wrong type`]);
  switch (validator.kind) {
    case "object":
      return [
        ...Object.keys(value)
          .filter((key) => !(key in validator.fields))
          .map((key) => `${path}.${key} is not accepted`),
        ...Object.entries(validator.fields).flatMap(([key, field]) =>
          mismatches(field, value[key], `${path}.${key}`),
        ),
      ];
    case "array":
      return value.flatMap((item: unknown, index: number) =>
        mismatches(validator.element, item, `${path}[${index}]`),
      );
    case "union":
      return matches(
        validator.members.some(
          (member: unknown) => !mismatches(member, value, path).length,
        ),
      );
    case "literal":
      return matches(value === validator.value);
    case "null":
      return matches(value === null);
    case "float64":
      return matches(typeof value === "number");
    case "string":
    case "boolean":
      return matches(typeof value === validator.kind);
    default:
      throw new Error(`Unhandled validator: ${validator.kind}`);
  }
}

const originalEnv = process.env;
beforeEach(() => {
  process.env = {
    ...originalEnv,
    CENTRIFUGO_WS_URL: "wss://relay.test",
    CENTRIFUGO_TOKEN_SECRET: "test-signing-key",
  };
});
afterEach(() => {
  process.env = originalEnv;
});

function backend() {
  const { db, tables } = database();
  tables.local_sandbox_tokens = [{ token: "hsb_test", user_id: "user-1" }];
  return async (
    name:
      | "connect"
      | "ready"
      | "refreshCentrifugoToken"
      | "disconnect"
      | "listConnectionsForBackend",
    args: Record<string, unknown>,
  ) => {
    const { handler, ...declared } = localSandbox[name] as any;
    expect(mismatches(v.object(declared.args), args, name)).toEqual([]);
    const result = await handler({ db }, args);
    for (const {
      _id,
      _creationTime,
      ...row
    } of tables.local_sandbox_connections)
      expect(
        mismatches(
          schema.tables.local_sandbox_connections.validator,
          row,
          "stored connection",
        ),
      ).toEqual([]);
    expect(mismatches(declared.returns, result, `${name} result`)).toEqual([]);
    return result;
  };
}

const environmentId = "cafecafe-1234-4123-8123-abcdefabcdef";
const osInfo = {
  platform: "linux",
  arch: "x64",
  release: "6.8.0",
  hostname: "workstation",
};

// Copied from the published packages; add a row when a release changes what it
// sends, and drop one only when its releases are meant to stop working. Before
// 0.8.3 the CLI listened on a relay channel the worker no longer uses.
it.each([
  {
    releases: "0.8.3 to 0.8.5",
    reportsReady: false,
    sends: { clientVersion: "1.0.0" },
    capabilities: { commands: true, pty: true },
  },
  {
    releases: "0.8.6 and 0.8.7",
    reportsReady: true,
    sends: { clientVersion: "1.0.0", environmentId },
    capabilities: {
      commands: true,
      pty: true,
      commandStdin: true,
      operationChannels: true,
    },
  },
  {
    releases: "0.8.8 and 0.8.9",
    reportsReady: true,
    sends: { clientVersion: "0.8.9", environmentId },
    capabilities: {
      commands: true,
      pty: true,
      commandStdin: true,
      privateArtifactNamespace: "uid-1000",
      operationChannels: true,
    },
  },
  {
    releases: "0.9.0 and 0.9.1",
    reportsReady: true,
    sends: { clientVersion: "0.9.1", environmentId },
    capabilities: {
      commands: true,
      pty: true,
      commandStdin: true,
      privateArtifactNamespace: "uid-1000",
      operationChannels: true,
      sessionRecovery: true,
    },
  },
])(
  "lets CLI $releases connect, stay connected and leave",
  async ({ reportsReady, sends, capabilities }) => {
    const call = backend();
    const listed = () =>
      call("listConnectionsForBackend", {
        serviceKey: "service",
        userId: "user-1",
      });

    const connection = await call("connect", {
      token: "hsb_test",
      connectionName: "workstation",
      osInfo,
      capabilities,
      ...sends,
    });
    // Every field these releases read before they join the relay.
    expect(connection).toMatchObject({
      success: true,
      userId: "user-1",
      connectionId: expect.any(String),
      centrifugoToken: "relay-token",
      centrifugoWsUrl: "wss://relay.test",
    });
    const session = {
      token: "hsb_test",
      connectionId: connection.connectionId,
    };
    if (reportsReady) await call("ready", session);

    // The worker finds this computer, with exactly what it can do.
    expect(await listed()).toEqual([
      expect.objectContaining({
        connectionId: connection.connectionId,
        isDesktop: false,
        osInfo,
        capabilities,
      }),
    ]);
    expect(await call("refreshCentrifugoToken", session)).toMatchObject({
      ok: true,
      centrifugoToken: "relay-token",
    });
    expect(await call("disconnect", session)).toEqual({ success: true });
    expect(await listed()).toEqual([]);
  },
);

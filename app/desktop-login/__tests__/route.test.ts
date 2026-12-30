/** @jest-environment node */

import { NextRequest } from "next/server";
import { GET as finishSignIn } from "@/app/api/auth/desktop-callback/route";
import { GET as startSignIn } from "../route";

// Both handlers and the state store run for real; only Redis and WorkOS are fake.
const mockStore = new Map<string, unknown>();

jest.mock("@upstash/redis", () => ({
  Redis: class {
    async set(key: string, value: unknown) {
      mockStore.set(key, value);
      return "OK";
    }
    async getdel(key: string) {
      const value = mockStore.get(key);
      mockStore.delete(key);
      return typeof value === "string" ? JSON.parse(value) : value;
    }
  },
}));

jest.mock("@/app/api/workos", () => ({
  workos: {
    userManagement: {
      getAuthorizationUrl: ({ state }: { state: string }) =>
        `https://auth.example/authorize?state=${state}`,
      authenticateWithCode: async () => ({
        user: { id: "user_test" },
        accessToken: "access",
        refreshToken: "refresh",
      }),
      listOrganizationMemberships: async () => ({ data: [] }),
    },
  },
}));

const desktopState = "a".repeat(64);
const originalEnv = process.env;

/** Sign in from `origin` and return where the final page sends the browser. */
async function signInDestination(origin: string) {
  const start = await startSignIn(
    new Request(
      `${origin}/desktop-login?desktop_state=${desktopState}&dev_callback_port=45123`,
    ),
  );
  const state = new URL(start.headers.get("location")!).searchParams.get(
    "state",
  );
  const finish = await finishSignIn(
    new NextRequest(
      `${origin}/api/auth/desktop-callback?code=code&state=${state}`,
    ),
  );
  expect(finish.status).toBe(200);
  const [, target] =
    (await finish.text()).match(/window\.location\.href = (".*?");/) ?? [];
  return new URL(JSON.parse(target));
}

describe("Desktop sign-in destination", () => {
  beforeEach(() => {
    mockStore.clear();
    jest.spyOn(console, "info").mockImplementation(() => {});
    process.env = {
      ...originalEnv,
      WORKOS_CLIENT_ID: "client_test",
      WORKOS_COOKIE_PASSWORD: "x".repeat(32),
      UPSTASH_REDIS_REST_URL: "https://redis.example",
      UPSTASH_REDIS_REST_TOKEN: "token",
    };
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it.each(["https://hackerai.co", "https://preview.example"])(
    "returns to the Desktop app from %s",
    async (origin) => {
      const destination = await signInDestination(origin);

      expect(destination.protocol).toBe("hackerai:");
      expect(destination.host).toBe("auth");
      expect(destination.searchParams.get("desktop_state")).toBe(desktopState);
      expect(destination.searchParams.get("token")).toMatch(/^[a-f0-9]{64}$/);
    },
  );

  it("returns to a development build's port from localhost", async () => {
    const destination = await signInDestination("http://localhost:3000");

    expect(destination.origin).toBe("http://localhost:45123");
    expect(destination.pathname).toBe("/auth-callback");
    expect(destination.searchParams.get("desktop_state")).toBe(desktopState);
    expect(destination.searchParams.get("token")).toMatch(/^[a-f0-9]{64}$/);
  });
});

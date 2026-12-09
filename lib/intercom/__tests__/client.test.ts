import { waitFor } from "@testing-library/react";

jest.mock("@intercom/messenger-js-sdk", () => ({
  __esModule: true,
  default: jest.fn(),
  boot: jest.fn(),
  shutdown: jest.fn(),
  update: jest.fn(),
  showNewMessage: jest.fn(),
  onShow: jest.fn(),
}));

const firstIdentity = {
  appId: "wjc8uwt3",
  apiBase: "https://api-iam.intercom.io",
  userId: "user_123",
  userJwt: "first.jwt",
};

function installPlaceholderLoader() {
  const queueHolder = Object.assign(jest.fn(), {
    loaderQueue: jest.fn(),
    q: [] as unknown[],
  });
  Object.defineProperty(window, "Intercom", {
    configurable: true,
    writable: true,
    value: queueHolder,
  });
  const script = document.createElement("script");
  script.id = "_intercom_npm_loader";
  document.head.appendChild(script);
  return { queueHolder, script };
}

describe("lib/intercom/client", () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    window.history.pushState({}, "", "/c/chat-1");
    document.getElementById("_intercom_npm_loader")?.remove();
    delete (window as Window & { Intercom?: unknown }).Intercom;
  });

  it("shuts down Messenger and removes Intercom cookies", async () => {
    const { shutdownIntercomSession } = await import("../client");
    const shutdown = jest.fn();
    Object.defineProperty(window, "Intercom", {
      configurable: true,
      writable: true,
      value: shutdown,
    });
    document.cookie = "intercom-session-wjc8uwt3=session; path=/";
    document.cookie = "unrelated=value; path=/";

    shutdownIntercomSession();

    expect(shutdown).toHaveBeenCalledWith("shutdown");
    expect(document.cookie).not.toContain("intercom-session-wjc8uwt3");
    expect(document.cookie).toContain("unrelated=value");
  });

  it("lazily fetches identity, boots hidden with only signed JWT, switches users safely, and re-boots after shutdown", async () => {
    const intercom = jest.requireMock<
      typeof import("@intercom/messenger-js-sdk")
    >("@intercom/messenger-js-sdk");
    const initialize = intercom.default as jest.Mock;
    const boot = intercom.boot as jest.Mock;
    const shutdown = intercom.shutdown as jest.Mock;
    const update = intercom.update as jest.Mock;
    const showNewMessage = intercom.showNewMessage as jest.Mock;
    const onShow = intercom.onShow as jest.Mock;

    initialize.mockImplementation(() => {
      // Simulate the loaded Intercom widget replacing the placeholder queue.
      Object.defineProperty(window, "Intercom", {
        configurable: true,
        writable: true,
        value: jest.fn(),
      });
    });
    onShow.mockImplementation((cb: () => void) => cb());

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ identity: firstIdentity }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          identity: { ...firstIdentity, userJwt: "refreshed.jwt" },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          identity: {
            ...firstIdentity,
            userId: "user_456",
            userJwt: "second.jwt",
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ identity: firstIdentity }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { openIntercomSupportMessage, shutdownIntercomSession } =
      await import("../client");

    await expect(openIntercomSupportMessage("First draft")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("/api/intercom/identity", {
      credentials: "same-origin",
      cache: "no-store",
    });
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(initialize).toHaveBeenCalledWith({
      app_id: "wjc8uwt3",
      api_base: "https://api-iam.intercom.io",
      intercom_user_jwt: "first.jwt",
      hide_default_launcher: true,
      hide_notifications: true,
    });
    expect(initialize.mock.calls[0]?.[0]).not.toHaveProperty("email");
    expect(initialize.mock.calls[0]?.[0]).not.toHaveProperty("user_id");
    expect(showNewMessage).toHaveBeenCalledWith("First draft");

    await expect(openIntercomSupportMessage("Second draft")).resolves.toBe(
      true,
    );
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ intercom_user_jwt: "refreshed.jwt" }),
    );

    await expect(openIntercomSupportMessage("Switched user")).resolves.toBe(
      true,
    );
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(
      boot.mock.invocationCallOrder[0]!,
    );

    shutdownIntercomSession();

    await expect(openIntercomSupportMessage("After logout")).resolves.toBe(
      true,
    );
    expect(boot).toHaveBeenCalledTimes(2);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(boot).toHaveBeenLastCalledWith(
      expect.objectContaining({ intercom_user_jwt: "first.jwt" }),
    );
  });

  it("returns false and resets unloaded state when the widget script is blocked", async () => {
    const intercom = jest.requireMock<
      typeof import("@intercom/messenger-js-sdk")
    >("@intercom/messenger-js-sdk");
    const initialize = intercom.default as jest.Mock;
    let loaderScript: HTMLScriptElement | null = null;
    initialize.mockImplementation(() => {
      loaderScript = installPlaceholderLoader().script;
    });

    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ identity: firstIdentity }),
    })) as unknown as typeof fetch;

    const { openIntercomSupportMessage } = await import("../client");

    const pending = openIntercomSupportMessage("Blocked draft");
    await waitFor(() => expect(loaderScript).not.toBeNull());
    loaderScript!.dispatchEvent(new Event("error"));

    await expect(pending).resolves.toBe(false);
    expect(document.getElementById("_intercom_npm_loader")).toBeNull();
    expect(
      (window as Window & { Intercom?: unknown }).Intercom,
    ).toBeUndefined();

    // A later retry re-initializes cleanly instead of pushing to a dead queue.
    initialize.mockImplementationOnce(() => {
      Object.defineProperty(window, "Intercom", {
        configurable: true,
        writable: true,
        value: jest.fn(),
      });
    });
    await expect(openIntercomSupportMessage("Retry draft")).resolves.toBe(true);
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it("returns false after the readiness timeout if the widget never finishes loading", async () => {
    jest.useFakeTimers();
    try {
      const intercom = jest.requireMock<
        typeof import("@intercom/messenger-js-sdk")
      >("@intercom/messenger-js-sdk");
      (intercom.default as jest.Mock).mockImplementation(() => {
        installPlaceholderLoader();
      });
      global.fetch = jest.fn(async () => ({
        ok: true,
        json: async () => ({ identity: firstIdentity }),
      })) as unknown as typeof fetch;

      const { openIntercomSupportMessage } = await import("../client");

      const pending = openIntercomSupportMessage("Stalled draft", {
        timeoutMs: 1_000,
      });
      await jest.advanceTimersByTimeAsync(1_000);

      await expect(pending).resolves.toBe(false);
      expect(document.getElementById("_intercom_npm_loader")).toBeNull();
      expect(
        (window as Window & { Intercom?: unknown }).Intercom,
      ).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it("returns false without loading Messenger when identity is null, request fails, or on abuse path", async () => {
    const intercom = jest.requireMock<
      typeof import("@intercom/messenger-js-sdk")
    >("@intercom/messenger-js-sdk");
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ identity: null }),
      })
      .mockResolvedValueOnce({ ok: false, status: 503 });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { openIntercomSupportMessage } = await import("../client");

    await expect(openIntercomSupportMessage("Help")).resolves.toBe(false);
    await expect(openIntercomSupportMessage("Help")).resolves.toBe(false);

    window.history.pushState({}, "", "/abuse");
    await expect(openIntercomSupportMessage("Help")).resolves.toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(intercom.default).not.toHaveBeenCalled();
    expect(intercom.showNewMessage).not.toHaveBeenCalled();
  });
});

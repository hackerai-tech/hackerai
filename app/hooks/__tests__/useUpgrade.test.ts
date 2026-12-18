import { act, renderHook } from "@testing-library/react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { toast } from "sonner";
import { rememberCheckoutNavigation } from "@/lib/billing/checkout-navigation-guard";
import { useUpgrade } from "../useUpgrade";
import { DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT } from "../useTauri";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  captureAuthenticatedEvent,
  getPostHogRequestHeaders,
  newCheckoutAttemptId,
} from "@/lib/analytics/client";

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: jest.fn(),
}));

jest.mock("sonner", () => ({
  toast: {
    error: jest.fn(),
    info: jest.fn(),
    success: jest.fn(),
  },
}));

jest.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: jest.fn(),
}));

jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(),
  getPostHogRequestHeaders: jest.fn(() => ({})),
  newCheckoutAttemptId: jest.fn(),
}));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockNewCheckoutAttemptId = newCheckoutAttemptId as jest.MockedFunction<
  typeof newCheckoutAttemptId
>;
const mockCaptureAuthenticatedEvent =
  captureAuthenticatedEvent as jest.MockedFunction<
    typeof captureAuthenticatedEvent
  >;
const mockGetPostHogRequestHeaders =
  getPostHogRequestHeaders as jest.MockedFunction<
    typeof getPostHogRequestHeaders
  >;
const mockToastError = toast.error as jest.MockedFunction<typeof toast.error>;
const mockToastInfo = toast.info as jest.MockedFunction<typeof toast.info>;
const mockOpenUrl = openUrl as jest.Mock;

function response({
  ok,
  status,
  body,
}: {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}) {
  return {
    ok,
    status,
    json: jest.fn().mockResolvedValue(body),
  } as unknown as Response;
}

describe("useUpgrade checkout attempts", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseAuth.mockReturnValue({
      user: { id: "user_123" },
    } as ReturnType<typeof useAuth>);
    mockGetPostHogRequestHeaders.mockReturnValue({});
    mockCaptureAuthenticatedEvent.mockReturnValue(true);
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  afterEach(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    window.history.replaceState(null, "", "/");
    window.sessionStorage.clear();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: undefined,
    });
    jest.useRealTimers();
  });

  it("allows an explicit immediate retry after a fast bank return without unlocking ordinary purchases", async () => {
    rememberCheckoutNavigation({
      attemptId: "ca_quickreturn",
      plan: "pro-monthly-plan",
      startedAt: Date.now() - 3000,
    });
    const authRecoveryAttempt = "i." + "A".repeat(43);
    const fetch = jest.fn().mockResolvedValue(
      response({
        ok: false,
        status: 409,
        body: { code: "checkout_auth_recovery_stale" },
      }),
    );
    global.fetch = fetch;
    const { result } = renderHook(() => useUpgrade());
    await act(async () => {
      await result.current.handleUpgrade("pro-monthly-plan");
      expect(global.fetch).not.toHaveBeenCalled();
      const resultAfterClick = await result.current.handleUpgrade(
        "pro-monthly-plan",
        undefined,
        undefined,
        "free",
        { authRecoveryAttempt },
      );
      expect(resultAfterClick.authRecoveryStale).toBe(true);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe("/api/subscribe");
    expect(request.method).toBe("POST");
    expect(JSON.parse(request.body)).toMatchObject({ authRecoveryAttempt });
  });

  it("only sends the recovery token to the guarded route and never falls back on a stale response", async () => {
    const fetch = jest.fn().mockResolvedValue(
      response({
        ok: false,
        status: 409,
        body: { code: "checkout_auth_recovery_stale" },
      }),
    );
    global.fetch = fetch;
    const { result } = renderHook(() => useUpgrade());
    const authRecoveryAttempt = "private-opaque-attempt";
    await act(async () => {
      await expect(
        result.current.handleUpgrade(
          "pro-monthly-plan",
          undefined,
          undefined,
          "free",
          { source: "checkout_auth_recovery", authRecoveryAttempt },
        ),
      ).resolves.toMatchObject({ authRecoveryStale: true });
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe("/api/subscribe");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
      authRecoveryAttempt,
    });
    expect(
      JSON.stringify(mockCaptureAuthenticatedEvent.mock.calls),
    ).not.toContain(authRecoveryAttempt);
    expect(mockToastError).not.toHaveBeenCalled();
    expect(result.current.upgradeLoading).toBe(false);
  });

  it("turns a canceled-renewal 409 into a persistent actionable billing error", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      response({
        ok: false,
        status: 409,
        body: {
          code: "recent_renewal_payment_needs_review",
          error: "A recent subscription payment is still being resolved",
        },
      }),
    );
    const { result } = renderHook(() => useUpgrade());
    await act(async () => {
      await result.current.handleUpgrade(
        "pro-monthly-plan",
        undefined,
        undefined,
        "free",
      );
    });
    expect(result.current.billingReviewRequired).toBe(true);
    expect(result.current.upgradeLoading).toBe(false);
    expect(mockToastError).toHaveBeenCalledWith(
      "Your previous subscription payment needs review",
      expect.objectContaining({
        duration: Infinity,
        action: expect.objectContaining({ label: "Review billing" }),
      }),
    );
    act(() => result.current.clearBillingReview());
    expect(result.current.billingReviewRequired).toBe(false);
  });

  it("coalesces duplicate clicks before React commits the loading state", async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    global.fetch = jest.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    mockNewCheckoutAttemptId.mockReturnValue("ca_click_123");
    const { result } = renderHook(() => useUpgrade());

    let firstRequest!: Promise<void>;
    let duplicateRequest!: Promise<void>;
    act(() => {
      firstRequest = result.current.handleUpgrade("pro-monthly-plan");
      duplicateRequest = result.current.handleUpgrade("pro-monthly-plan");
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(mockNewCheckoutAttemptId).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFetch?.(
        response({ ok: true, status: 200, body: { error: "cancelled" } }),
      );
      await Promise.all([firstRequest, duplicateRequest]);
    });
  });

  it("keeps the synchronous submit lock across re-renders", async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    global.fetch = jest.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    mockNewCheckoutAttemptId.mockReturnValue("ca_render_123");
    const { result, rerender } = renderHook(() => useUpgrade());

    let firstRequest!: Promise<void>;
    act(() => {
      firstRequest = result.current.handleUpgrade("pro-monthly-plan");
    });
    rerender();

    await act(async () => {
      await result.current.handleUpgrade("pro-monthly-plan");
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(mockNewCheckoutAttemptId).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFetch?.(
        response({ ok: true, status: 200, body: { error: "cancelled" } }),
      );
      await firstRequest;
    });
  });

  it("blocks duplicate sidebar checkout across pricing dialog remounts", async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    global.fetch = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      )
      .mockResolvedValueOnce(
        response({ ok: true, status: 200, body: { error: "cancelled" } }),
      );
    mockNewCheckoutAttemptId
      .mockReturnValueOnce("ca_sidebar_123")
      .mockReturnValueOnce("ca_sidebar_retry_456");
    const firstDialog = renderHook(() => useUpgrade());

    let firstRequest!: Promise<void>;
    act(() => {
      firstRequest = firstDialog.result.current.handleUpgrade(
        "pro-monthly-plan",
        undefined,
        undefined,
        "free",
        { source: "sidebar", surface: "pricing_dialog" },
      );
    });
    firstDialog.unmount();

    const remountedDialog = renderHook(() => useUpgrade());
    await act(async () => {
      await remountedDialog.result.current.handleUpgrade(
        "pro-monthly-plan",
        undefined,
        undefined,
        "free",
        { source: "sidebar", surface: "pricing_dialog" },
      );
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(mockNewCheckoutAttemptId).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFetch?.(
        response({
          ok: false,
          status: 503,
          body: { error: "Checkout temporarily unavailable" },
        }),
      );
      await firstRequest;
    });

    await act(async () => {
      await remountedDialog.result.current.handleUpgrade(
        "pro-monthly-plan",
        undefined,
        undefined,
        "free",
        { source: "sidebar", surface: "pricing_dialog" },
      );
    });

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(mockNewCheckoutAttemptId).toHaveBeenCalledTimes(2);
    const requestBodies = (global.fetch as jest.Mock).mock.calls.map(
      ([, init]) => JSON.parse(String(init?.body)),
    );
    expect(requestBodies.map((body) => body.checkoutAttemptId)).toEqual([
      "ca_sidebar_123",
      "ca_sidebar_retry_456",
    ]);
  });

  it("creates a distinct attempt ID for a valid retry after failure", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        response({
          ok: false,
          status: 503,
          body: { error: "Checkout temporarily unavailable" },
        }),
      )
      .mockResolvedValueOnce(
        response({ ok: true, status: 200, body: { error: "cancelled" } }),
      );
    mockNewCheckoutAttemptId
      .mockReturnValueOnce("ca_first_123")
      .mockReturnValueOnce("ca_retry_456");
    const { result } = renderHook(() => useUpgrade());

    await act(async () => {
      await result.current.handleUpgrade("pro-monthly-plan");
    });
    await act(async () => {
      await result.current.handleUpgrade("pro-monthly-plan");
    });

    expect(global.fetch).toHaveBeenCalledTimes(2);
    const requestBodies = (global.fetch as jest.Mock).mock.calls.map(
      ([, init]) => JSON.parse(String(init?.body)),
    );
    expect(requestBodies.map((body) => body.checkoutAttemptId)).toEqual([
      "ca_first_123",
      "ca_retry_456",
    ]);
    expect(mockToastError).toHaveBeenCalledWith(
      "Checkout temporarily unavailable",
    );
  });

  it("allows an immediate retry when checkout navigation fails", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        response({
          ok: true,
          status: 200,
          body: { url: "https://[" },
        }),
      )
      .mockResolvedValueOnce(
        response({ ok: true, status: 200, body: { error: "cancelled" } }),
      );
    mockNewCheckoutAttemptId
      .mockReturnValueOnce("ca_redirect_failed_123")
      .mockReturnValueOnce("ca_redirect_retry_456");
    const { result } = renderHook(() => useUpgrade());

    await act(async () => {
      await result.current.handleUpgrade("pro-monthly-plan");
    });
    await act(async () => {
      await result.current.handleUpgrade("pro-monthly-plan");
    });

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(
      window.sessionStorage.getItem("hackerai:billing:checkout-navigation:v1"),
    ).toBeNull();
  });

  it("suppresses a recent checkout redirect after a page reload", async () => {
    window.sessionStorage.setItem(
      "hackerai:billing:checkout-navigation:v1",
      JSON.stringify({
        attemptId: "ca_recent_redirect_123",
        plan: "pro-monthly-plan",
        startedAt: Date.now(),
      }),
    );
    global.fetch = jest.fn();
    const { result } = renderHook(() => useUpgrade());

    await act(async () => {
      await result.current.handleUpgrade(
        "pro-monthly-plan",
        undefined,
        undefined,
        "free",
        { source: "sidebar", surface: "pricing_dialog" },
      );
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockNewCheckoutAttemptId).not.toHaveBeenCalled();
    expect(mockToastInfo).toHaveBeenCalledWith("Checkout is already opening", {
      description: "Wait a moment before trying again.",
    });
    expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
      "checkout_redirect_suppressed",
      expect.objectContaining({
        checkout_attempt_id: "ca_recent_redirect_123",
        plan: "pro-monthly-plan",
        source: "sidebar",
        suppression_reason: "recent_navigation",
        guard_window_ms: 30_000,
      }),
    );
  });

  it.each([
    [
      "http_error",
      () =>
        Promise.resolve(
          response({
            ok: false,
            status: 503,
            body: { error: "private server detail" },
          }),
        ),
    ],
    [
      "invalid_json",
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new Error("private invalid JSON")),
        }),
    ],
    [
      "missing_checkout_url",
      () => Promise.resolve(response({ ok: true, status: 200, body: {} })),
    ],
    [
      "request_failed",
      () => Promise.reject(new Error("private network detail")),
    ],
  ])(
    "records %s with the attempt ID and allows another checkout",
    async (reason, request) => {
      global.fetch = jest
        .fn()
        .mockImplementation(request as () => Promise<Response>);
      mockNewCheckoutAttemptId.mockReturnValue("ca_error_123");
      const { result } = renderHook(() => useUpgrade());
      await act(async () => {
        await result.current.handleUpgrade("pro-monthly-plan");
      });
      expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
        "checkout_client_error",
        expect.objectContaining({
          reason,
          checkout_attempt_id: "ca_error_123",
        }),
        { send_instantly: true, transport: "sendBeacon" },
      );
      expect(
        JSON.stringify(mockCaptureAuthenticatedEvent.mock.calls),
      ).not.toContain("private");
      expect(result.current.upgradeLoading).toBe(false);
      await act(async () => {
        await result.current.handleUpgrade("pro-monthly-plan");
      });
      expect(global.fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps the submit lock held once checkout navigation starts", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      response({
        ok: true,
        status: 200,
        body: {
          url: `${window.location.origin}/#checkout`,
        },
      }),
    );
    mockNewCheckoutAttemptId.mockReturnValue("ca_redirect_123");
    const { result } = renderHook(() => useUpgrade());

    await act(async () => {
      await result.current.handleUpgrade(
        "pro-monthly-plan",
        undefined,
        undefined,
        "free",
      );
    });
    await act(async () => {
      await result.current.handleUpgrade("pro-monthly-plan");
    });

    expect(window.location.hash).toBe("#checkout");
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(mockNewCheckoutAttemptId).toHaveBeenCalledTimes(1);
    expect(result.current.upgradeLoading).toBe(true);
    expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
      "checkout_intent_clicked",
      expect.objectContaining({
        checkout_attempt_id: "ca_redirect_123",
        plan: "pro-monthly-plan",
      }),
    );
    expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
      "checkout_redirected",
      expect.objectContaining({
        checkout_attempt_id: "ca_redirect_123",
        plan: "pro-monthly-plan",
      }),
    );
  });

  it("releases the submit lock when the page comes back from the back/forward cache", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      response({
        ok: true,
        status: 200,
        body: { url: `${window.location.origin}/#checkout-restored` },
      }),
    );
    mockNewCheckoutAttemptId.mockReturnValue("ca_restored");
    const { result } = renderHook(() => useUpgrade());
    // Start from a restored page, whatever earlier tests left in the
    // module-level lock.
    act(() => {
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true }),
      );
    });

    await act(async () => {
      await result.current.handleUpgrade(
        "pro-plus-monthly-plan",
        undefined,
        undefined,
        "free",
      );
    });
    expect(result.current.upgradeLoading).toBe(true);

    // An ordinary page show is not a restore: the lock stays.
    act(() => {
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: false }),
      );
    });
    expect(result.current.upgradeLoading).toBe(true);

    act(() => {
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true }),
      );
    });
    expect(result.current.upgradeLoading).toBe(false);

    // Once the recent-navigation window has passed, a retry reaches checkout.
    window.sessionStorage.clear();
    await act(async () => {
      await result.current.handleUpgrade(
        "pro-plus-monthly-plan",
        undefined,
        undefined,
        "free",
      );
    });
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("opens Desktop subscription checkout in the system browser without firing unconfirmed-navigation errors", async () => {
    jest.useFakeTimers();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
    mockOpenUrl.mockResolvedValue(undefined);
    const onDesktopCheckoutOpened = jest.fn();
    window.addEventListener(
      DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
      onDesktopCheckoutOpened,
    );
    global.fetch = jest.fn().mockResolvedValue(
      response({
        ok: true,
        status: 200,
        body: { url: "https://checkout.stripe.com/c/pay/cs_desktop_123" },
      }),
    );
    mockNewCheckoutAttemptId.mockReturnValue("ca_desktop_123");
    const { result } = renderHook(() => useUpgrade());
    // Clear any module-level submit lock left by an earlier navigation test.
    act(() => {
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true }),
      );
    });

    let outcome: { openedInBrowser: boolean } | undefined;
    try {
      await act(async () => {
        outcome = await result.current.handleUpgrade(
          "pro-monthly-plan",
          undefined,
          undefined,
          "free",
        );
      });

      expect(outcome).toEqual({ openedInBrowser: true });
      expect(mockOpenUrl).toHaveBeenCalledWith(
        "https://checkout.stripe.com/c/pay/cs_desktop_123",
      );
      expect(result.current.upgradeLoading).toBe(false);
      expect(onDesktopCheckoutOpened).toHaveBeenCalledTimes(1);
      expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
        "checkout_opened_in_browser",
        expect.objectContaining({ checkout_attempt_id: "ca_desktop_123" }),
        expect.any(Object),
      );
      expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
        "checkout_redirected",
        expect.objectContaining({
          checkout_attempt_id: "ca_desktop_123",
          opened_in_browser: true,
        }),
      );

      // Advance past the 10s web navigation observation timeout: Desktop must not
      // emit a false checkout_navigation_unconfirmed error.
      act(() => {
        jest.advanceTimersByTime(15_000);
      });
      expect(mockCaptureAuthenticatedEvent).not.toHaveBeenCalledWith(
        "checkout_navigation_unconfirmed",
        expect.anything(),
        expect.anything(),
      );

      // Same-plan duplicate click inside the 30s window is still suppressed.
      await act(async () => {
        await result.current.handleUpgrade(
          "pro-monthly-plan",
          undefined,
          undefined,
          "free",
        );
      });
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(mockToastInfo).toHaveBeenCalledWith(
        "Checkout is already opening",
        expect.any(Object),
      );
    } finally {
      window.removeEventListener(
        DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
        onDesktopCheckoutOpened,
      );
    }
  });

  it("opens hosted invoice recovery URLs in the system browser on Desktop", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
    mockOpenUrl.mockResolvedValue(undefined);
    const onDesktopCheckoutOpened = jest.fn();
    window.addEventListener(
      DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
      onDesktopCheckoutOpened,
    );
    global.fetch = jest.fn().mockResolvedValue(
      response({
        ok: true,
        status: 200,
        body: { invoiceUrl: "https://invoice.stripe.com/i/acct/inv_123" },
      }),
    );
    mockNewCheckoutAttemptId.mockReturnValue("ca_desktop_invoice_123");
    const { result } = renderHook(() => useUpgrade());
    act(() => {
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true }),
      );
    });

    try {
      let outcome: { openedInBrowser: boolean } | undefined;
      await act(async () => {
        outcome = await result.current.handleUpgrade(
          "pro-plus-monthly-plan",
          undefined,
          undefined,
          "pro",
        );
      });

      expect(outcome).toEqual({ openedInBrowser: true });
      expect(mockOpenUrl).toHaveBeenCalledWith(
        "https://invoice.stripe.com/i/acct/inv_123",
      );
      expect(result.current.upgradeLoading).toBe(false);
      expect(onDesktopCheckoutOpened).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(
        DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
        onDesktopCheckoutOpened,
      );
    }
  });
});

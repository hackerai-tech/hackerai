import "@testing-library/jest-dom";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { PendingUltraUpgradeNotice } from "../PendingUltraUpgradeNotice";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import type { PendingUltraUpgrade } from "@/lib/billing/api-types";

jest.mock("@tauri-apps/plugin-opener", () => ({ openUrl: jest.fn() }));
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("@/lib/analytics/client", () => ({
  ...jest.requireActual("@/lib/analytics/client"),
  captureAuthenticatedEvent: jest.fn(),
}));

const mockOpenUrl = jest.mocked(openUrl);
const captureMock = jest.mocked(captureAuthenticatedEvent);
const fetchMock = jest.fn();
const originalFetch = global.fetch;
const INVOICE_URL = "https://invoice.stripe.com/i/acct_synthetic/test_inv";

// Synthetic Pro+ subscriber whose Ultra upgrade needs bank verification.
const offer = (overrides: Partial<PendingUltraUpgrade> = {}) => ({
  fromTier: "pro-plus" as const,
  invoiceId: "in_synthetic_ultra",
  plan: "ultra-monthly-plan" as const,
  amountRemaining: 14000,
  expiresAt: Date.now() + 23 * 60 * 60_000,
  action: "authenticate" as const,
  ...overrides,
});

const respond = (status: number, body: unknown) =>
  Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  });

function setup(props: {
  offer?: PendingUltraUpgrade;
  actionDisabled?: boolean;
  onStale?: () => void;
  onDismiss?: () => void;
}) {
  const onStale = props.onStale ?? jest.fn();
  const onDismiss = props.onDismiss ?? jest.fn();
  const ui = (actionDisabled = props.actionDisabled ?? false) => (
    <PendingUltraUpgradeNotice
      offer={props.offer ?? offer()}
      actionDisabled={actionDisabled}
      onStale={onStale}
      onDismiss={onDismiss}
    />
  );
  const view = render(ui());
  return { ...view, ui, onStale, onDismiss };
}

const resumeCalls = () =>
  fetchMock.mock.calls.filter(([path]) => path === "/api/subscription-details");

beforeAll(() => {
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterAll(() => {
  global.fetch = originalFetch;
});
beforeEach(() => {
  jest.clearAllMocks();
  fetchMock.mockReset();
  window.sessionStorage.clear();
  // Desktop opens Stripe in the system browser, so jsdom never navigates.
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {},
  });
  mockOpenUrl.mockResolvedValue(undefined);
});
afterEach(() => {
  jest.useRealTimers();
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: undefined,
  });
});

it("states the amount, plan, deadline and unchanged plan, and resumes only the existing invoice", async () => {
  const pending = offer();
  fetchMock.mockReturnValue(
    respond(200, { requiresPayment: true, invoiceUrl: INVOICE_URL }),
  );
  setup({ offer: pending });

  expect(
    screen.getByText("Your bank needs to verify your Ultra monthly upgrade."),
  ).toBeVisible();
  expect(screen.getByText(/^\$140\.00 USD due by .+\.$/)).toBeVisible();
  expect(screen.getByText("You stay on Pro+ until it’s paid.")).toBeVisible();
  // Nothing is requested until the user asks to resume.
  expect(fetchMock).not.toHaveBeenCalled();

  await userEvent.click(
    screen.getByRole("button", { name: "Verify on Stripe" }),
  );
  await waitFor(() => expect(mockOpenUrl).toHaveBeenCalledWith(INVOICE_URL));

  // A resume carries the displayed offer and never confirms a new upgrade.
  expect(resumeCalls()).toHaveLength(1);
  const [, init] = resumeCalls()[0] as [string, RequestInit];
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body as string)).toEqual({
    plan: "ultra-monthly-plan",
    resumeUltra: pending,
  });

  // The return hint is armed without storing the URL or any identifier.
  const stored = Object.values({ ...window.sessionStorage }).join(" ");
  expect(stored).toMatch(/^\d+$/);
  expect(captureMock.mock.calls).toEqual([
    [
      "ultra_upgrade_recovery_shown",
      {
        surface: "chat_notice",
        plan: "ultra-monthly-plan",
        action: "authenticate",
      },
    ],
    [
      "ultra_upgrade_recovery_clicked",
      {
        surface: "chat_notice",
        plan: "ultra-monthly-plan",
        action: "authenticate",
      },
    ],
  ]);
  // Desktop stays on the page, so the action is available again.
  expect(
    screen.getByRole("button", { name: "Verify on Stripe" }),
  ).toBeEnabled();
});

it("asks for the card again after Stripe discards a failed verification", () => {
  setup({
    offer: offer({ action: "retry_authentication", invoiceId: "in_retry" }),
  });
  expect(
    screen.getByText(/Bank verification failed.*Re-enter your card/),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Pay on Stripe" })).toBeEnabled();
});

it("words a failed card payment for annual Ultra", () => {
  setup({
    offer: offer({
      invoiceId: "in_synthetic_card",
      plan: "ultra-yearly-plan",
      action: "payment_method",
      fromTier: "pro",
      amountRemaining: 169900,
    }),
  });
  expect(
    screen.getByText("Your Ultra annual upgrade payment didn’t go through."),
  ).toBeVisible();
  expect(screen.getByText(/^\$1,699\.00 USD due by/)).toBeVisible();
  expect(screen.getByText("You stay on Pro until it’s paid.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Pay on Stripe" })).toBeEnabled();
});

it("sends one resume request for repeated clicks", async () => {
  let release!: (value: unknown) => void;
  fetchMock.mockReturnValue(new Promise((resolve) => (release = resolve)));
  setup({});
  const button = screen.getByRole("button", { name: "Verify on Stripe" });
  await userEvent.click(button);
  await userEvent.click(button);
  expect(resumeCalls()).toHaveLength(1);
  expect(screen.getByRole("button", { name: /Opening/ })).toBeDisabled();
  await act(async () => {
    release(
      await respond(200, { requiresPayment: true, invoiceUrl: INVOICE_URL }),
    );
  });
  await waitFor(() => expect(mockOpenUrl).toHaveBeenCalledTimes(1));
});

it("withdraws a stale offer without opening Stripe or retrying", async () => {
  fetchMock.mockReturnValue(
    respond(409, { error: "This plan change is no longer available." }),
  );
  const { onStale } = setup({});
  await userEvent.click(
    screen.getByRole("button", { name: "Verify on Stripe" }),
  );
  await waitFor(() => expect(onStale).toHaveBeenCalledTimes(1));
  expect(screen.queryByTestId("ultra-upgrade-notice")).not.toBeInTheDocument();
  expect(mockOpenUrl).not.toHaveBeenCalled();
  expect(resumeCalls()).toHaveLength(1);
});

it("contains a failed request and lets the user try again", async () => {
  fetchMock
    .mockReturnValueOnce(respond(500, { error: "Internal error" }))
    .mockReturnValueOnce(
      respond(200, { requiresPayment: true, invoiceUrl: INVOICE_URL }),
    );
  const { onStale } = setup({});
  await userEvent.click(
    screen.getByRole("button", { name: "Verify on Stripe" }),
  );
  expect(await screen.findByText("Couldn’t open Stripe.")).toBeVisible();
  expect(onStale).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(mockOpenUrl).toHaveBeenCalledWith(INVOICE_URL));
});

it("never opens Stripe for a response that arrives after the notice is gone", async () => {
  let release!: (value: unknown) => void;
  fetchMock.mockReturnValue(new Promise((resolve) => (release = resolve)));
  const view = setup({});
  await userEvent.click(
    screen.getByRole("button", { name: "Verify on Stripe" }),
  );
  // e.g., the account or organization changed and the keyed notice unmounted.
  view.unmount();
  await act(async () => {
    release(
      await respond(200, { requiresPayment: true, invoiceUrl: INVOICE_URL }),
    );
  });
  expect(mockOpenUrl).not.toHaveBeenCalled();
});

it("discards the link when chat work starts while it loads", async () => {
  let release!: (value: unknown) => void;
  fetchMock.mockReturnValue(new Promise((resolve) => (release = resolve)));
  const view = setup({});
  await userEvent.click(
    screen.getByRole("button", { name: "Verify on Stripe" }),
  );
  view.rerender(view.ui(true));
  await act(async () => {
    release(
      await respond(200, { requiresPayment: true, invoiceUrl: INVOICE_URL }),
    );
  });
  expect(mockOpenUrl).not.toHaveBeenCalled();
  expect(
    screen.getByRole("button", { name: "Verify on Stripe" }),
  ).toBeDisabled();
});

it("removes itself at the Stripe deadline", () => {
  jest.useFakeTimers();
  setup({ offer: offer({ expiresAt: Date.now() + 60_000 }) });
  expect(screen.getByTestId("ultra-upgrade-notice")).toBeInTheDocument();
  act(() => {
    jest.advanceTimersByTime(60_000);
  });
  expect(screen.queryByTestId("ultra-upgrade-notice")).not.toBeInTheDocument();
});

it("is dismissible", async () => {
  const { onDismiss } = setup({});
  await userEvent.click(
    screen.getByRole("button", { name: "Hide Ultra upgrade payment notice" }),
  );
  expect(onDismiss).toHaveBeenCalledTimes(1);
});

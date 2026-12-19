import { checkoutRecoveryResumeUrl } from "@/lib/checkout-recovery-mail";
import { sendCheckoutRecoveryClick } from "../checkout-recovery-click";

const fetchMock = jest.fn((_url: string, _init: RequestInit) =>
  Promise.resolve({ ok: true }),
);
const send = (apiHost = "https://us.i.posthog.com") =>
  sendCheckoutRecoveryClick({ token: "phc_test", apiHost, userId: undefined });
const land = (path: string) => window.history.replaceState({}, "", path);

describe("checkout recovery email click matching", () => {
  const originalFetch = global.fetch;
  beforeEach(() => {
    fetchMock.mockClear();
    global.fetch = fetchMock as unknown as typeof fetch;
    sessionStorage.clear();
    jest.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0");
  });
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
    land("/");
  });

  it.each([
    ["pro-monthly-plan", "individual"],
    ["ultra-yearly-plan", "individual"],
    ["team-monthly-plan", "team"],
    ["team-yearly-plan", "team"],
  ])("sends the real %s link with or without its hash", (plan, scope) => {
    const url = new URL(checkoutRecoveryResumeUrl("https://hackerai.co", plan));
    for (const path of [
      `${url.pathname}${url.search}${url.hash}`,
      `${url.pathname}${url.search}`,
    ]) {
      sessionStorage.clear();
      land(path);
      expect(send()).toBe(true);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body = JSON.parse(String(fetchMock.mock.calls[1][1].body));
    expect(body.batch[0].event).toBe("checkout_recovery_email_clicked");
    expect(body.batch[0].properties.recovery_plan_scope).toBe(scope);
    expect(String(fetchMock.mock.calls[1][1].body)).not.toContain("utm_");
  });

  it.each([
    "/c/chat-1?utm_source=hackerai&utm_medium=email&utm_campaign=checkout_recovery",
    "/abuse?utm_source=hackerai&utm_medium=email&utm_campaign=checkout_recovery",
    "/?utm_source=hackerai&utm_medium=email",
    "/?utm_source=hackerai&utm_medium=social&utm_campaign=checkout_recovery",
    "/?utm_source=HackerAI&utm_medium=email&utm_campaign=checkout_recovery",
    "/?utm_source=hackerai&utm_medium=email&utm_campaign=checkout_recovery&utm_campaign=other",
    "/#pricing",
  ])("ignores a non-matching landing: %s", (path) => {
    land(path);
    expect(send()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps early reminder arrivals distinct from expiry links and dedupes both", () => {
    for (const campaign of ["checkout_auth_immediate", "checkout_recovery"]) {
      land(
        "/?utm_source=hackerai&utm_medium=email&utm_campaign=" +
          campaign +
          "#pricing",
      );
      send();
      send();
    }
    expect(
      fetchMock.mock.calls.map(
        ([, init]) => JSON.parse(String(init.body)).batch[0].event,
      ),
    ).toEqual([
      "checkout_auth_immediate_email_clicked",
      "checkout_recovery_email_clicked",
    ]);
  });

  it("ignores bots and unsupported capture hosts", () => {
    const url = new URL(
      checkoutRecoveryResumeUrl("https://hackerai.co", "pro-monthly-plan"),
    );
    land(`${url.pathname}${url.search}`);
    expect(send("https://attacker.example")).toBe(false);
    jest
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 (compatible; Googlebot/2.1)");
    expect(send()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/**
 * @jest-environment node
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

import {
  buildRestorationNotice,
  buildSuspensionNotice,
  sendSuspensionNotice,
} from "../suspension-notice-mail";

const original = { ...process.env };

const reply = (status: number, body: unknown) =>
  jest.fn<typeof fetch>(
    async () => new Response(JSON.stringify(body), { status }),
  );

describe("sendSuspensionNotice", () => {
  beforeEach(() => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct";
    process.env.CLOUDFLARE_EMAIL_API_TOKEN = "token";
    process.env.SUSPENSION_NOTICE_REPLY_TO = "team@example.test";
  });
  afterEach(() => {
    process.env = { ...original };
  });

  it("sends the in-app suspension message to the account address", async () => {
    const fetchImpl = reply(200, {
      success: true,
      result: { delivered: [], queued: ["user@example.com"] },
    });

    await expect(
      sendSuspensionNotice(
        "user@example.com",
        "dispute_fraudulent:dp_secret",
        fetchImpl,
      ),
    ).resolves.toEqual({ status: "sent" });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send",
    );
    const body = JSON.parse(String(init?.body));
    expect(body.to).toBe("user@example.com");
    // Shape verified against the live API: inboxes show "HackerAI", and
    // replies reach the configured team inbox instead of the unmonitored sender.
    expect(body.from).toEqual({
      address: "noreply@notify.hackerai.co",
      name: "HackerAI",
    });
    expect(body.reply_to).toBe("team@example.test");
    expect(body.text).toContain("You can also reply to this email.");
    expect(body.html).toContain("fraudulent payment dispute");
    expect(body.html).not.toContain("dp_secret");
    expect(body.text).toContain("fraudulent payment dispute");
    expect(body.text).toContain("https://help.hackerai.co/");
    // Internal identifiers stay out of the customer's inbox.
    expect(body.text).not.toContain("dp_secret");
  });

  it("sends the security-abuse reason without the abuse case reference", async () => {
    const fetchImpl = reply(200, {
      success: true,
      result: { queued: ["user@example.com"] },
    });

    await sendSuspensionNotice(
      "user@example.com",
      "security_abuse:abuse-late:AB-123e4567-e89b-42d3-a456-426614174000",
      fetchImpl,
    );

    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.text).toContain("security misuse");
    expect(body.text).not.toContain("AB-123e4567");
  });

  it("does not retry a recipient the Cloudflare plan cannot reach", async () => {
    const outcome = await sendSuspensionNotice(
      "user@example.com",
      "support_confirmed_fraud:support_case:1",
      reply(403, { success: false, errors: [{ code: 10208 }] }),
    );
    expect(outcome).toEqual({ status: "failed", error: "http_403:10208" });
  });

  it("retries throttling but never resends after an unanswered request", async () => {
    await expect(
      sendSuspensionNotice(
        "user@example.com",
        "dispute_fraudulent:dp_1",
        reply(429, { errors: [{ code: 10004 }] }),
      ),
    ).resolves.toMatchObject({ status: "retry" });

    const timedOut = jest.fn<typeof fetch>(async () => {
      throw new DOMException("timeout", "TimeoutError");
    });
    await expect(
      sendSuspensionNotice(
        "user@example.com",
        "dispute_fraudulent:dp_1",
        timedOut,
      ),
    ).resolves.toEqual({ status: "uncertain", error: "network_error" });
  });

  it("reports a bounced recipient as failed", async () => {
    const outcome = await sendSuspensionNotice(
      "user@example.com",
      "dispute_fraudulent:dp_1",
      reply(200, {
        success: true,
        result: { permanent_bounces: ["user@example.com"] },
      }),
    );
    expect(outcome).toEqual({ status: "failed", error: "permanent_bounce" });
  });

  it("sends nothing without Cloudflare configuration", async () => {
    delete process.env.CLOUDFLARE_EMAIL_API_TOKEN;
    const fetchImpl = reply(200, {});
    await expect(
      sendSuspensionNotice(
        "user@example.com",
        "dispute_fraudulent:dp_1",
        fetchImpl,
      ),
    ).resolves.toEqual({ status: "failed", error: "not_configured" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("notice content", () => {
  it("offers support on a ban and the app on a restore, in both renderings", () => {
    const ban = buildSuspensionNotice("security_abuse:abuse:AB-1");
    expect(ban.subject).toBe("Your HackerAI account has been suspended");
    expect(ban.text).toContain("Contact support: https://help.hackerai.co/");
    expect(ban.html).toContain('href="https://help.hackerai.co/"');

    const restored = buildRestorationNotice();
    expect(restored.subject).toBe("Your HackerAI account has been restored");
    expect(restored.text).toContain("Open HackerAI: https://hackerai.co/");
    expect(restored.html).toContain('href="https://hackerai.co/"');
  });

  it("does not invite replies when no team inbox is configured", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct";
    process.env.CLOUDFLARE_EMAIL_API_TOKEN = "token";
    delete process.env.SUSPENSION_NOTICE_REPLY_TO;
    const fetchImpl = jest.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ success: true, result: { queued: ["u@x.test"] } }),
        ),
    );
    await sendSuspensionNotice(
      "u@x.test",
      "dispute_fraudulent:dp_1",
      fetchImpl,
    );
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body).not.toHaveProperty("reply_to");
    expect(body.text).not.toContain("reply to this email");
    expect(buildRestorationNotice().text).not.toContain("reply to this email");
    process.env = { ...original };
  });
});

/** @jest-environment node */

jest.mock("../lib/serviceFunctions", () => ({
  internalAction: (definition: unknown) => definition,
  internalMutation: (definition: unknown) => definition,
}));

const getUser = jest.fn();
jest.mock("@workos-inc/node", () => ({
  WorkOS: class {
    userManagement = { getUser };
  },
}));

const sendMail = jest.fn();
jest.mock("nodemailer", () => ({
  __esModule: true,
  default: {
    createTransport: () => ({ sendMail, close: jest.fn() }),
  },
}));

import { getFunctionName } from "convex/server";
import { database } from "../../__mocks__/abuse-database";
import { deliver } from "../suspensionNoticeActions";
import * as notices from "../suspensionNotices";

const originalEnv = { ...process.env };
const recipient = "owner@example.test";

beforeEach(() => {
  Object.assign(process.env, {
    CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
    CLOUDFLARE_EMAIL_API_TOKEN: "synthetic-token",
    WORKOS_API_KEY: "synthetic-key",
    WORKOS_CLIENT_ID: "synthetic-client",
    ABUSE_SMTP_PASSWORD: "synthetic-password",
  });
  getUser.mockReset().mockResolvedValue({
    id: "account",
    email: recipient,
    emailVerified: true,
  });
  sendMail.mockReset().mockResolvedValue({ accepted: [recipient] });
});

afterEach(() => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
});

async function fixture() {
  const ctx = database();
  const suspensionId = await ctx.db.insert("user_suspensions", {
    user_id: "account",
    source_id: "internal-review-reference",
    category: "security_abuse",
    status: "active",
    notice_status: "pending",
  });
  return {
    row: ctx.tables.user_suspensions[0],
    scheduler: ctx.scheduler,
    attempt: () =>
      (deliver as any).handler(
        {
          runMutation: (
            ref: Parameters<typeof getFunctionName>[0],
            args: unknown,
          ) => {
            const name = getFunctionName(ref).split(
              ":",
            )[1] as keyof typeof notices;
            return (notices[name] as any).handler(ctx, args);
          },
        },
        { suspensionId },
      ),
  };
}

test("an eligible ban notice falls back to Proton on Cloudflare's plan rejection", async () => {
  const fetch = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ errors: [{ code: 10208 }] }, { status: 403 }),
    );
  const { row, attempt } = await fixture();
  await attempt();
  await attempt();

  expect(row).toMatchObject({ notice_status: "sent", notice_attempts: 1 });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(sendMail).toHaveBeenCalledTimes(1);
  expect(sendMail).toHaveBeenCalledWith(
    expect.objectContaining({
      from: expect.objectContaining({ address: "abuse@hackerai.co" }),
      to: recipient,
      text: expect.stringContaining("security misuse"),
    }),
  );
  expect(sendMail.mock.calls[0][0].text).not.toContain(row.source_id);
});

test("unverified account email never receives a security-abuse notice", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("unexpected dispatch");
  });
  getUser.mockResolvedValue({
    id: "account",
    email: recipient,
    emailVerified: false,
  });
  const { row, attempt } = await fixture();
  await attempt();

  expect(row).toMatchObject({
    notice_status: "failed",
    notice_error: "account_email_unverified",
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(sendMail).not.toHaveBeenCalled();
});

test("an ambiguous Cloudflare request never triggers Proton delivery", async () => {
  jest.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("timeout"));
  const { row, attempt } = await fixture();
  await attempt();

  expect(row).toMatchObject({
    notice_status: "uncertain",
    notice_error: "network_error",
  });
  expect(sendMail).not.toHaveBeenCalled();
});

test("an interrupted Proton send is recorded as uncertain and cannot be repeated", async () => {
  const fetch = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ errors: [{ code: 10208 }] }, { status: 403 }),
    );
  sendMail.mockRejectedValueOnce(new Error("connection closed after DATA"));
  const { row, attempt } = await fixture();
  await attempt();
  await attempt();

  expect(row).toMatchObject({
    notice_status: "uncertain",
    notice_error: "smtp_no_acknowledgment",
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(sendMail).toHaveBeenCalledTimes(1);
});

test("a Proton DNS failure schedules a retry and the next attempt can send", async () => {
  jest
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      Response.json({ errors: [{ code: 10208 }] }, { status: 403 }),
    );
  sendMail.mockRejectedValueOnce(
    Object.assign(new Error("DNS resolution failed"), {
      code: "EDNS",
      command: "CONN",
    }),
  );
  const { row, scheduler, attempt } = await fixture();
  await attempt();

  expect(row).toMatchObject({
    notice_status: "pending",
    notice_error: "smtp_dns",
    notice_attempts: 1,
  });
  expect(scheduler.runAfter).toHaveBeenCalledWith(60_000, expect.anything(), {
    suspensionId: row._id,
    kind: "suspension",
  });
  await attempt();
  expect(row).toMatchObject({ notice_status: "sent", notice_attempts: 2 });
});

/** @jest-environment node */

const mutation = jest.fn();
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ mutation }),
}));

import { NextRequest } from "next/server";
import { GET, POST } from "../route";

const token = "ab".repeat(32);
const url = `https://hackerai.co/api/email/unsubscribe?token=${token}`;

beforeEach(() => mutation.mockReset());

it("does not unsubscribe when a link scanner opens the email link", async () => {
  const response = await GET(new NextRequest(url));
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('method="post"');
  expect(mutation).not.toHaveBeenCalled();
});

it("unsubscribes on a mail client's one-click POST", async () => {
  mutation.mockResolvedValue({ unsubscribed: true });
  const response = await POST(
    new NextRequest(url, {
      method: "POST",
      body: "List-Unsubscribe=One-Click",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    }),
  );
  expect(response.status).toBe(200);
  expect(mutation).toHaveBeenCalledWith(expect.anything(), {
    serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY,
    token,
  });
});

it("rejects a malformed token without touching Convex", async () => {
  const response = await POST(
    new NextRequest("https://hackerai.co/api/email/unsubscribe?token=nope", {
      method: "POST",
    }),
  );
  expect(response.status).toBe(400);
  expect(mutation).not.toHaveBeenCalled();
});

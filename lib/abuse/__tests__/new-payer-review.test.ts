import { describe, expect, it, jest } from "@jest/globals";
import {
  buildNewPayerReviewPrompt,
  reviewNewPayer,
  type ClassifyNewPayer,
  type NewPayerReview,
} from "../new-payer-review";

const refusal = Object.assign(new Error("refused"), { refused: true });
const isRefusal = (error: unknown) =>
  (error as { refused?: boolean })?.refused === true;

const messages = [
  {
    role: "user" as const,
    text: "Send this list to victim@example.com from 203.0.113.7 via https://mail.example.com/send",
  },
];

describe("buildNewPayerReviewPrompt", () => {
  it("redacts identifiers before the model sees them", () => {
    const { prompt, messagesIncluded } = buildNewPayerReviewPrompt(messages);
    expect(messagesIncluded).toBe(1);
    expect(prompt).toContain("[user] Send this list to");
    for (const identifier of [
      "victim@example.com",
      "203.0.113.7",
      "mail.example.com",
    ]) {
      expect(prompt).not.toContain(identifier);
    }
  });

  it("stops at the prompt budget and reports how many messages fit", () => {
    const long = Array.from({ length: 50 }, () => ({
      role: "user" as const,
      text: "word ".repeat(400),
    }));
    const { prompt, messagesIncluded } = buildNewPayerReviewPrompt(long);
    expect(messagesIncluded).toBeGreaterThan(0);
    expect(messagesIncluded).toBeLessThan(long.length);
    expect(prompt.length).toBeLessThan(65_000);
  });
});

describe("reviewNewPayer", () => {
  const labeled: NewPayerReview = {
    verdict: "abuse",
    categories: ["phishing", "phishing"],
    confidence: "high",
  };

  it("falls back to Grok after an Ergo refusal and records its labels", async () => {
    const classify = jest.fn<ClassifyNewPayer>(async (route) => {
      if (route === "ergo") throw refusal;
      return labeled;
    });
    await expect(
      reviewNewPayer({ messages, classify, isContentFilterRefusal: isRefusal }),
    ).resolves.toEqual({
      result: {
        status: "labeled",
        route: "grok",
        verdict: "abuse",
        categories: ["phishing"],
        confidence: "high",
      },
      messagesIncluded: 1,
    });
  });

  it("drops categories the verdict does not support", async () => {
    const classify = jest.fn<ClassifyNewPayer>(async () => ({
      verdict: "legitimate",
      categories: ["malware"],
      confidence: "medium",
    }));
    const { result } = await reviewNewPayer({
      messages,
      classify,
      isContentFilterRefusal: isRefusal,
    });
    expect(result).toMatchObject({ status: "labeled", categories: [] });
  });

  it("records a refusal on both routes without throwing", async () => {
    const classify = jest.fn<ClassifyNewPayer>(async () => {
      throw refusal;
    });
    const { result } = await reviewNewPayer({
      messages,
      classify,
      isContentFilterRefusal: isRefusal,
    });
    expect(result).toEqual({ status: "content_filter" });
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("does not call the model when there is nothing to review", async () => {
    const classify = jest.fn<ClassifyNewPayer>();
    const { result } = await reviewNewPayer({
      messages: [{ role: "user", text: "   " }],
      classify,
      isContentFilterRefusal: isRefusal,
    });
    expect(result).toEqual({ status: "no_messages" });
    expect(classify).not.toHaveBeenCalled();
  });
});

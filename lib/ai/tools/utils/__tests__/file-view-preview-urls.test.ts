import type { ModelMessage } from "ai";
import {
  createFileViewPreviewUrlResolver,
  type FileViewPreviewUrlRenewalSummary,
} from "../file-view-preview-urls";

// Offline synthetic SigV4 fixtures; nothing here is fetched.
const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);
const LIFETIME_S = 900;
const ORIGIN = "https://hackerai-files.s3.us-east-1.amazonaws.com";
const PATH = "/user-1/preview-abc.png";

const amzDate = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
const signed = (
  signedAtMs: number,
  { origin = ORIGIN, path = PATH, expires = LIFETIME_S, sig = "a" } = {},
) =>
  `${origin}${path}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=${amzDate(
    signedAtMs,
  )}&X-Amz-Expires=${expires}&X-Amz-Signature=${sig}`;

const toolImage = (url: string, toolName = "file"): ModelMessage => ({
  role: "tool",
  content: [
    {
      type: "tool-result",
      toolCallId: `call-${toolName}`,
      toolName,
      output: {
        type: "content",
        value: [
          { type: "text", text: "Viewing image file: shot.png" },
          { type: "image-url", url },
        ],
      },
    },
  ],
});

const imageUrls = (messages: ModelMessage[]) =>
  messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.flatMap((part) =>
          part.type === "tool-result" && part.output.type === "content"
            ? part.output.value.flatMap((block) =>
                block.type === "image-url" ? [block.url] : [],
              )
            : part.type === "image"
              ? [String(part.image)]
              : [],
        )
      : [],
  );

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function setup(sign: jest.Mock) {
  let now = T0;
  const summaries: FileViewPreviewUrlRenewalSummary[] = [];
  const resolver = createFileViewPreviewUrlResolver({
    sign,
    now: () => now,
    onRenewal: (summary) => summaries.push(summary),
  });
  return {
    resolver,
    summaries,
    advanceTo: (ms: number) => {
      now = ms;
    },
  };
}

describe("file-view preview URL renewal", () => {
  const original = signed(T0);
  const afterExpiry = T0 + (LIFETIME_S + 1) * 1000;
  const renewed = signed(afterExpiry, { sig: "b" });

  it("replaces an expired run-minted URL in held tool results without mutating them", async () => {
    const sign = jest.fn(async () => renewed);
    const { resolver, summaries, advanceTo } = setup(sign);
    resolver.remember("file-1", original);
    advanceTo(afterExpiry);

    const user: ModelMessage = {
      role: "user",
      content: [{ type: "text", text: "look" }],
    };
    const held = [user, toolImage(original)];
    const snapshot = JSON.parse(JSON.stringify(held));

    const projected = await resolver.renewProviderMessages(held);

    expect(imageUrls(projected)).toEqual([renewed]);
    expect(held).toEqual(snapshot);
    expect(projected[0]).toBe(user);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledWith("file-1");
    expect(summaries).toEqual([
      {
        surface: "provider_request",
        expired: 1,
        renewed: 1,
        reused: 0,
        failed: 0,
        lookups: 1,
      },
    ]);
  });

  it("signs each expired generation once across concurrent prepares and old checkpoints", async () => {
    const lookup = deferred<string>();
    const sign = jest.fn(() => lookup.promise);
    const { resolver, advanceTo } = setup(sign);
    resolver.remember("file-1", original);
    advanceTo(afterExpiry);

    const pending = Promise.all([
      resolver.renewProviderMessages([toolImage(original)]),
      resolver.renewProviderMessages([toolImage(original)]),
      resolver.resolve("file-1"),
    ]);
    lookup.resolve(renewed);
    const [first, second, modelOutputUrl] = await pending;

    expect(imageUrls(first)).toEqual([renewed]);
    expect(imageUrls(second)).toEqual([renewed]);
    expect(modelOutputUrl).toBe(renewed);
    expect(sign).toHaveBeenCalledTimes(1);

    // A restored checkpoint still holding generation 1 reuses generation 2.
    const checkpoint = await resolver.renewProviderMessages([
      toolImage(original),
    ]);
    expect(imageUrls(checkpoint)).toEqual([renewed]);
    expect(sign).toHaveBeenCalledTimes(1);

    // Once generation 2 expires, both aliases move to one new generation.
    const third = signed(afterExpiry + (LIFETIME_S + 1) * 1000, { sig: "c" });
    sign.mockResolvedValueOnce(third);
    advanceTo(afterExpiry + (LIFETIME_S + 1) * 1000);
    const later = await resolver.renewProviderMessages([
      toolImage(original),
      toolImage(renewed),
    ]);
    expect(imageUrls(later)).toEqual([third, third]);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it("returns fresh, foreign and non-file-tool images unchanged without a lookup", async () => {
    const sign = jest.fn(async () => renewed);
    const { resolver, summaries, advanceTo } = setup(sign);
    resolver.remember("file-1", original);
    resolver.remember("file-http", signed(T0, { origin: "http://cdn.test" }));

    const fresh = [toolImage(original)];
    expect(await resolver.renewProviderMessages(fresh)).toBe(fresh);

    advanceTo(afterExpiry);
    const untouched: ModelMessage[] = [
      // Serialized history URL this run never minted.
      toolImage(signed(T0, { path: "/user-1/other.png" })),
      // A minted URL copied into another tool's result.
      toolImage(original, "run_terminal_cmd"),
      // A minted URL copied into a user image part.
      { role: "user", content: [{ type: "image", image: original }] },
      // Only definitively expired HTTPS aliases renew.
      toolImage(signed(T0, { origin: "http://cdn.test" })),
    ];
    expect(await resolver.renewProviderMessages(untouched)).toBe(untouched);
    expect(sign).not.toHaveBeenCalled();
    expect(summaries).toEqual([]);
  });

  it.each([
    [
      "an HTTP downgrade",
      signed(afterExpiry, {
        origin: "http://hackerai-files.s3.us-east-1.amazonaws.com",
      }),
    ],
    [
      "a different origin",
      signed(afterExpiry, { origin: "https://attacker.example" }),
    ],
    ["a different object path", signed(afterExpiry, { path: "/user-2/x.png" })],
    ["an already-expired URL", signed(T0, { sig: "z" })],
    ["a URL without SigV4 expiry", `${ORIGIN}${PATH}?signature=x`],
    ["a missing URL", undefined],
  ])("keeps the original request after %s", async (_label, replacement) => {
    const sign = jest.fn(async () => replacement);
    const { resolver, summaries, advanceTo } = setup(sign);
    resolver.remember("file-1", original);
    advanceTo(afterExpiry);
    const held = [toolImage(original)];

    expect(await resolver.renewProviderMessages(held)).toBe(held);
    expect(await resolver.renewProviderMessages(held)).toBe(held);
    if (replacement !== undefined) advanceTo(afterExpiry + 30_000);
    await expect(resolver.resolve("file-1")).resolves.toBeUndefined();
    expect(sign).toHaveBeenCalledTimes(1);
    expect(summaries).toEqual([
      {
        surface: "provider_request",
        expired: 1,
        renewed: 0,
        reused: 0,
        failed: 1,
        lookups: 1,
      },
    ]);
  });

  it("recovers from a signer error on the next eligible call after the cooldown", async () => {
    const retryAt = afterExpiry + 30_000;
    const fresh = signed(retryAt, { sig: "retry" });
    const lookup = deferred<string>();
    const sign = jest
      .fn()
      .mockRejectedValueOnce(new Error("owner lookup failed"))
      .mockReturnValueOnce(lookup.promise);
    const { resolver, summaries, advanceTo } = setup(sign);
    resolver.remember("file-1", original);
    advanceTo(afterExpiry);
    const held = [toolImage(original)];

    await expect(resolver.renewProviderMessages(held)).resolves.toBe(held);
    advanceTo(retryAt - 1);
    await expect(resolver.resolve("file-1")).resolves.toBeUndefined();
    expect(sign).toHaveBeenCalledTimes(1);

    advanceTo(retryAt);
    const retry = Promise.all([
      resolver.renewProviderMessages(held),
      resolver.resolve("file-1"),
    ]);
    lookup.resolve(fresh);
    const [projected, modelOutputUrl] = await retry;
    expect(imageUrls(projected)).toEqual([fresh]);
    expect(modelOutputUrl).toBe(fresh);
    expect(imageUrls(await resolver.renewProviderMessages(held))).toEqual([
      fresh,
    ]);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(summaries.map(({ renewed, failed }) => [renewed, failed])).toEqual([
      [0, 1],
      [1, 0],
    ]);
  });

  it("limits a persistently unavailable signer to two attempts per expired generation", async () => {
    const sign = jest.fn().mockResolvedValue(undefined);
    const { resolver, advanceTo } = setup(sign);
    resolver.remember("file-1", original);
    advanceTo(afterExpiry);
    await expect(resolver.resolve("file-1")).resolves.toBeUndefined();

    advanceTo(afterExpiry + 30_000);
    await expect(resolver.resolve("file-1")).resolves.toBeUndefined();

    advanceTo(afterExpiry + 120_000);
    const held = [toolImage(original)];
    await expect(resolver.renewProviderMessages(held)).resolves.toBe(held);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it("establishes provenance for a historical preview with one owner lookup", async () => {
    const sign = jest.fn(async () => original);
    const { resolver, advanceTo } = setup(sign);

    const [a, b] = await Promise.all([
      resolver.resolve("file-old"),
      resolver.resolve("file-old"),
    ]);
    expect([a, b]).toEqual([original, original]);
    expect(await resolver.resolve("file-old")).toBe(original);
    expect(sign).toHaveBeenCalledTimes(1);

    sign.mockResolvedValueOnce(renewed);
    advanceTo(afterExpiry);
    expect(
      imageUrls(await resolver.renewProviderMessages([toolImage(original)])),
    ).toEqual([renewed]);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it("reports a count-only model-output renewal", async () => {
    const { resolver, summaries, advanceTo } = setup(
      jest.fn(async () => renewed),
    );
    resolver.remember("file-1", original);
    advanceTo(afterExpiry);
    await resolver.resolve("file-1");

    expect(summaries).toEqual([
      {
        surface: "model_output",
        expired: 1,
        renewed: 1,
        reused: 0,
        failed: 0,
        lookups: 1,
      },
    ]);
  });
});

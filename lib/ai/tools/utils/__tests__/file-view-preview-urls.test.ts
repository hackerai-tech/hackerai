import type { ModelMessage, UIMessage } from "ai";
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

describe("owner-checked user image URL renewal", () => {
  const UPLOAD = "/user-1/upload-abc.png";
  const original = signed(T0, { path: UPLOAD });
  const afterExpiry = T0 + (LIFETIME_S + 1) * 1000;
  const renewed = signed(afterExpiry, { path: UPLOAD, sig: "b" });

  const userImages = (...urls: Array<string | URL>): ModelMessage => ({
    role: "user",
    content: [
      { type: "text", text: "what is this?" },
      ...urls.map((url) =>
        url instanceof URL
          ? { type: "image" as const, image: url }
          : { type: "file" as const, mediaType: "image/png", data: url },
      ),
    ],
  });
  const uiImage = (url: string, fileId = "file-up"): UIMessage => ({
    id: "u1",
    role: "user",
    parts: [
      { type: "text", text: "what is this?" },
      { type: "file", mediaType: "image/png", url, fileId } as never,
    ],
  });
  const userUrls = (messages: Array<ModelMessage | UIMessage>) =>
    messages.flatMap((message) => {
      const parts =
        "parts" in message
          ? message.parts
          : Array.isArray(message.content)
            ? message.content
            : [];
      return (parts as Array<Record<string, unknown>>).flatMap((part) => {
        const value =
          part.type === "image" ? part.image : (part.data ?? part.url);
        return part.type === "image" || part.type === "file"
          ? [value instanceof URL ? `URL:${value.href}` : String(value)]
          : [];
      });
    });

  function userSetup(sign: jest.Mock) {
    let now = T0;
    const fileViewSummaries: FileViewPreviewUrlRenewalSummary[] = [];
    const summaries: FileViewPreviewUrlRenewalSummary[] = [];
    const resolver = createFileViewPreviewUrlResolver({
      sign,
      now: () => now,
      onRenewal: (summary) => fileViewSummaries.push(summary),
      onUserImageRenewal: (summary) => summaries.push(summary),
    });
    return {
      resolver,
      summaries,
      fileViewSummaries,
      advanceTo: (ms: number) => {
        now = ms;
      },
    };
  }

  it("renews an expired user image once for provider and auxiliary-vision projections without mutating inputs", async () => {
    const lookup = deferred<string>();
    const sign = jest.fn(() => lookup.promise);
    const { resolver, summaries, fileViewSummaries, advanceTo } =
      userSetup(sign);
    resolver.rememberUserImage("file-up", original);
    advanceTo(afterExpiry);

    const assistant: ModelMessage = { role: "assistant", content: "Looking." };
    const held = [userImages(original, new URL(original)), assistant];
    const ui = [uiImage(original)];
    const snapshot = JSON.parse(JSON.stringify({ held, ui }));

    const pending = Promise.all([
      resolver.renewProviderMessages(held),
      resolver.renewUserImageUiMessages(ui),
    ]);
    lookup.resolve(renewed);
    const [provider, auxiliary] = await pending;

    // Each representation keeps its type: string data stays a string.
    expect(userUrls(provider)).toEqual([renewed, `URL:${renewed}`]);
    expect(userUrls(auxiliary)).toEqual([renewed]);
    expect(provider[1]).toBe(assistant);
    expect(JSON.parse(JSON.stringify({ held, ui }))).toEqual(snapshot);
    expect(held[0]).not.toBe(provider[0]);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledWith("file-up");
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
    expect(fileViewSummaries).toEqual([]);

    // Later prepares and continuations still carry the old alias: reuse the
    // fresh generation without another lookup or event.
    expect(
      userUrls(await resolver.renewProviderMessages([userImages(original)])),
    ).toEqual([renewed]);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(summaries).toHaveLength(1);

    // When the fresh generation expires too, one new lookup replaces it.
    const later = afterExpiry + (LIFETIME_S + 1) * 1000;
    const third = signed(later, { path: UPLOAD, sig: "c" });
    sign.mockResolvedValueOnce(third);
    advanceTo(later);
    expect(
      userUrls(await resolver.renewUserImageUiMessages([uiImage(renewed)])),
    ).toEqual([third]);
    expect(
      userUrls(await resolver.renewProviderMessages([userImages(original)])),
    ).toEqual([third]);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(summaries.at(-1)?.surface).toBe("auxiliary_vision");
  });

  it("keeps file-tool lookups independent of registered user image URLs", async () => {
    const sign = jest.fn(async () => renewed);
    const { resolver } = userSetup(sign);
    resolver.rememberUserImage("file-up", original);

    await expect(resolver.resolve("file-up")).resolves.toBe(renewed);
    expect(sign).toHaveBeenCalledWith("file-up");
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it("does not look up fresh, unregistered, inline, tool or non-user images", async () => {
    const sign = jest.fn(async () => renewed);
    const { resolver, summaries, advanceTo } = userSetup(sign);
    resolver.rememberUserImage("file-up", original);

    const fresh = [userImages(original)];
    expect(await resolver.renewProviderMessages(fresh)).toBe(fresh);
    const freshUi = [uiImage(original)];
    expect(await resolver.renewUserImageUiMessages(freshUi)).toBe(freshUi);

    advanceTo(afterExpiry);
    // Same object, older signature: a pair reconstructed from history.
    const imported = signed(T0 - 60_000, { path: UPLOAD, sig: "old" });
    const untouched: ModelMessage[] = [
      userImages(imported, "data:image/png;base64,iVBORw0KGgo="),
      // A user-image alias inside a file tool result is not a user image.
      toolImage(original),
      { role: "assistant", content: [{ type: "image", image: original }] },
    ];
    expect(await resolver.renewProviderMessages(untouched)).toBe(untouched);
    // An inbound UI part pairing a known fileId with a URL this run never
    // obtained is not authority to re-sign.
    const importedUi = [uiImage(imported, "file-up")];
    expect(await resolver.renewUserImageUiMessages(importedUi)).toBe(
      importedUi,
    );
    expect(sign).not.toHaveBeenCalled();
    expect(summaries).toEqual([]);
  });

  it.each([
    ["HTTP", signed(T0, { origin: "http://cdn.test", path: UPLOAD })],
    ["internal-address", signed(T0, { origin: "https://169.254.169.254" })],
    ["unparseable", "not a url"],
  ])("never registers an %s user image URL", async (_label, url) => {
    const sign = jest.fn(async () => renewed);
    const { resolver, advanceTo } = userSetup(sign);
    resolver.rememberUserImage("file-up", url);
    advanceTo(afterExpiry);
    const held = [userImages(url)];

    expect(await resolver.renewProviderMessages(held)).toBe(held);
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([
    ["a different object path", signed(afterExpiry, { path: "/user-2/x.png" })],
    [
      "a different origin",
      signed(afterExpiry, { origin: "https://attacker.example", path: UPLOAD }),
    ],
    ["an already-expired URL", signed(T0, { path: UPLOAD, sig: "z" })],
    ["a malformed URL", "https://"],
  ])("keeps the original user image after %s", async (_label, replacement) => {
    const sign = jest.fn(async () => replacement);
    const { resolver, summaries, advanceTo } = userSetup(sign);
    resolver.rememberUserImage("file-up", original);
    advanceTo(afterExpiry);
    const held = [userImages(original)];
    const ui = [uiImage(original)];

    expect(await resolver.renewProviderMessages(held)).toBe(held);
    expect(await resolver.renewUserImageUiMessages(ui)).toBe(ui);
    // A rejected replacement is memoized for this expired generation.
    advanceTo(afterExpiry + 120_000);
    expect(await resolver.renewProviderMessages(held)).toBe(held);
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

  it("returns the existing request when the signer is unavailable and bounds retries per generation", async () => {
    const sign = jest.fn().mockRejectedValue(new Error("convex unavailable"));
    const { resolver, advanceTo } = userSetup(sign);
    resolver.rememberUserImage("file-up", original);
    advanceTo(afterExpiry);
    const held = [userImages(original)];
    const ui = [uiImage(original)];

    await expect(resolver.renewProviderMessages(held)).resolves.toBe(held);
    await expect(resolver.renewUserImageUiMessages(ui)).resolves.toBe(ui);
    expect(sign).toHaveBeenCalledTimes(1);

    advanceTo(afterExpiry + 30_000);
    await expect(resolver.renewProviderMessages(held)).resolves.toBe(held);
    advanceTo(afterExpiry + 120_000);
    await expect(resolver.renewProviderMessages(held)).resolves.toBe(held);
    await expect(resolver.renewUserImageUiMessages(ui)).resolves.toBe(ui);
    expect(sign).toHaveBeenCalledTimes(2);
  });
});

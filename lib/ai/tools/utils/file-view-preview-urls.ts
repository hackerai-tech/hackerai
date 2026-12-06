import type { ModelMessage, UIMessage } from "ai";
import { imageUrlExpiryHint } from "@/lib/ai/provider-request-media";
import { validateDownloadUrl } from "./path-validation";

/** Count-only summary of a call that started at least one signer lookup. */
export type FileViewPreviewUrlRenewalSummary = {
  surface: "model_output" | "provider_request" | "auxiliary_vision";
  /** Expired run-minted aliases encountered by this call. */
  expired: number;
  /** Expired aliases replaced with a fresh URL. */
  renewed: number;
  /** Of `renewed`, aliases whose fresh generation already existed (no lookup). */
  reused: number;
  /** Expired aliases left unchanged because renewal failed or was rejected. */
  failed: number;
  /** Owner-scoped signer calls this call started. */
  lookups: number;
};

export type FileViewPreviewUrlResolver = {
  /** Record a URL the file tool accepted from an owner-scoped signer. */
  remember(fileId: string, url: string): void;
  /**
   * Record a user image URL that the owner-checked attachment lookup
   * (`processMessageFiles`) placed in this run's input. Never call this with
   * a fileId/URL pair read from serialized history or inbound messages.
   */
  rememberUserImage(fileId: string, url: string): void;
  /**
   * Model-output URL for a preview: the current alias while it is not
   * definitively expired. One later lookup can recover an unavailable signer.
   * Resolves undefined when no usable URL exists; never rejects.
   */
  resolve(fileId: string): Promise<string | undefined>;
  /**
   * Copy-on-write provider projection. Replaces only expired `file` tool
   * `image-url` blocks whose URL this resolver itself minted, and expired user
   * image parts recorded by `rememberUserImage`. Unknown URLs, fresh aliases
   * and failed renewals are returned unchanged.
   */
  renewProviderMessages(messages: ModelMessage[]): Promise<ModelMessage[]>;
  /**
   * The same user-image projection for UI messages that a caller hands to
   * another image consumer (auxiliary vision). Copy-on-write.
   */
  renewUserImageUiMessages(messages: UIMessage[]): Promise<UIMessage[]>;
};

type PreviewRenewal = {
  from: string;
  attempts: number;
  result: Promise<string | undefined>;
  retryAfter?: number;
};

type PreviewEntry = {
  fileId: string;
  origin: string;
  pathname: string;
  current: string;
  aliases: Map<string, PreviewEntry>;
  renewal?: PreviewRenewal;
};

const FILE_VIEW_TOOL_NAME = "file";
const RENEWAL_RETRY_DELAY_MS = 30_000;
const MAX_RENEWAL_ATTEMPTS = 2;

const parseUrl = (value: string): URL | undefined => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};

/** URL of a user image part, as `convertToModelMessages` or the UI carries it. */
const userImageUrl = (part: unknown): string | undefined => {
  if (typeof part !== "object" || part === null) return undefined;
  const record = part as Record<string, unknown>;
  const value =
    record.type === "image"
      ? record.image
      : record.type === "file" &&
          typeof record.mediaType === "string" &&
          /^image\//i.test(record.mediaType)
        ? (record.data ?? record.url)
        : undefined;
  return typeof value === "string"
    ? value
    : value instanceof URL
      ? value.href
      : undefined;
};

/** Same representation (string or URL) as the value it replaces. */
const withUserImageUrl = <T extends object>(part: T, url: string): T => {
  const record = part as Record<string, unknown>;
  const key =
    record.type === "image" ? "image" : record.data != null ? "data" : "url";
  return {
    ...part,
    [key]: record[key] instanceof URL ? new URL(url) : url,
  };
};

/**
 * Per-Agent-run memory of signed file-view preview URLs and owner-checked user
 * image URLs. Provenance comes only from the file tool's own signer results and
 * the run's attachment lookup; serialized history, tool JSON and model output
 * are never trusted as renewal input. Holds no URLs beyond the run and logs
 * nothing itself.
 */
export function createFileViewPreviewUrlResolver(options: {
  /** Owner-scoped signer, e.g. getSandboxUploadedFileUrl for the run's user. */
  sign: (fileId: string) => Promise<string | undefined>;
  now?: () => number;
  onRenewal?: (summary: FileViewPreviewUrlRenewalSummary) => void;
  /** Count-only summary for user image renewals. */
  onUserImageRenewal?: (summary: FileViewPreviewUrlRenewalSummary) => void;
}): FileViewPreviewUrlResolver {
  const now = options.now ?? Date.now;
  const entries = new Map<string, PreviewEntry>();
  const aliases = new Map<string, PreviewEntry>();
  // Kept apart from file-view aliases: each is only replaced in its own
  // message position (user parts vs `file` tool results).
  const userImageEntries = new Map<string, PreviewEntry>();
  const userImageAliases = new Map<string, PreviewEntry>();
  const initialLookups = new Map<string, Promise<string | undefined>>();

  const isDefinitelyExpired = (url: string) =>
    parseUrl(url)?.protocol === "https:" &&
    imageUrlExpiryHint(url, now()) === "expired";

  const acceptsReplacement = (entry: PreviewEntry, url: unknown) => {
    if (typeof url !== "string") return false;
    const parsed = parseUrl(url);
    if (
      parsed?.protocol !== "https:" ||
      parsed.origin !== entry.origin ||
      parsed.pathname !== entry.pathname
    ) {
      return false;
    }
    try {
      validateDownloadUrl(url);
    } catch {
      return false;
    }
    const hint = imageUrlExpiryHint(url, now());
    return hint === "near" || hint === "later";
  };

  const register = (
    fileId: string,
    url: string,
    entriesByFileId: Map<string, PreviewEntry>,
    aliasMap: Map<string, PreviewEntry>,
  ): void => {
    const parsed = parseUrl(url);
    if (!parsed) return;
    const existing = entriesByFileId.get(fileId);
    if (existing) {
      // The same object keeps one origin/path; ignore anything else.
      if (
        parsed.origin !== existing.origin ||
        parsed.pathname !== existing.pathname
      ) {
        return;
      }
      existing.current = url;
      aliasMap.set(url, existing);
      return;
    }
    const entry: PreviewEntry = {
      fileId,
      origin: parsed.origin,
      pathname: parsed.pathname,
      current: url,
      aliases: aliasMap,
    };
    entriesByFileId.set(fileId, entry);
    aliasMap.set(url, entry);
  };

  const remember = (fileId: string, url: string) => {
    register(fileId, url, entries, aliases);
  };

  const rememberUserImage = (fileId: string, url: string) => {
    // No lookup here: only a later request carrying this exact expired URL
    // starts one.
    if (parseUrl(url)?.protocol !== "https:") return;
    try {
      validateDownloadUrl(url);
    } catch {
      return;
    }
    register(fileId, url, userImageEntries, userImageAliases);
  };

  /** Fresh URL for an entry whose current generation is expired. */
  const renew = (
    entry: PreviewEntry,
    counters: { lookups: number },
  ): Promise<string | undefined> => {
    const from = entry.current;
    const previous = entry.renewal?.from === from ? entry.renewal : undefined;
    if (
      previous &&
      (previous.attempts >= MAX_RENEWAL_ATTEMPTS ||
        previous.retryAfter === undefined ||
        now() < previous.retryAfter)
    ) {
      return previous.result;
    }
    counters.lookups++;
    const attempt: PreviewRenewal = {
      from,
      attempts: (previous?.attempts ?? 0) + 1,
      result: Promise.resolve().then(async () => {
        let url: string | undefined;
        try {
          url = await options.sign(entry.fileId);
        } catch {
          // An unavailable signer has the same retry policy as an empty result.
        }
        if (url === undefined) {
          attempt.retryAfter = now() + RENEWAL_RETRY_DELAY_MS;
          return undefined;
        }
        if (!acceptsReplacement(entry, url)) return undefined;
        // A concurrent remember() may have advanced the generation already.
        if (entry.current === from) entry.current = url;
        entry.aliases.set(url, entry);
        return url;
      }),
    };
    entry.renewal = attempt;
    return attempt.result;
  };

  // One event per renewal attempt: held responses keep old aliases for the
  // rest of a run, so pure reuse or a memoized failure is not reported again.
  const report = (
    summary: FileViewPreviewUrlRenewalSummary,
    listener: typeof options.onRenewal,
  ) => {
    if (summary.lookups === 0) return;
    try {
      listener?.(summary);
    } catch {
      // Telemetry must never affect the model request.
    }
  };

  /** Fresh URLs for expired aliases; counts are reported once per call. */
  const renewAliases = async (
    expired: Map<string, PreviewEntry>,
    surface: FileViewPreviewUrlRenewalSummary["surface"],
    listener: typeof options.onRenewal,
  ): Promise<Map<string, string>> => {
    const replacements = new Map<string, string>();
    if (expired.size === 0) return replacements;
    const counters = { lookups: 0 };
    let reused = 0;
    await Promise.all(
      [...expired].map(async ([alias, entry]) => {
        if (!isDefinitelyExpired(entry.current)) {
          replacements.set(alias, entry.current);
          reused++;
          return;
        }
        const url = await renew(entry, counters);
        if (url) replacements.set(alias, url);
      }),
    );
    report(
      {
        surface,
        expired: expired.size,
        renewed: replacements.size,
        reused,
        failed: expired.size - replacements.size,
        lookups: counters.lookups,
      },
      listener,
    );
    return replacements;
  };

  const findExpiredUserImages = (
    messages: ReadonlyArray<ModelMessage | UIMessage>,
  ) => {
    const expired = new Map<string, PreviewEntry>();
    if (userImageAliases.size === 0) return expired;
    for (const message of messages) {
      if (message.role !== "user") continue;
      const parts = "parts" in message ? message.parts : message.content;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        const url = userImageUrl(part);
        if (url === undefined) continue;
        const entry = userImageAliases.get(url);
        if (entry && isDefinitelyExpired(url)) expired.set(url, entry);
      }
    }
    return expired;
  };

  /** Copy-on-write replacement of user image parts only. */
  const replaceUserImages = <T extends ModelMessage | UIMessage>(
    message: T,
    replacements: Map<string, string>,
  ): T => {
    if (replacements.size === 0 || message.role !== "user") return message;
    const key = "parts" in message ? "parts" : "content";
    const parts = (message as Record<string, unknown>)[key];
    if (!Array.isArray(parts)) return message;
    let changed = false;
    const next = parts.map((part: object) => {
      const url = userImageUrl(part);
      const replacement = url === undefined ? undefined : replacements.get(url);
      if (!replacement) return part;
      changed = true;
      return withUserImageUrl(part, replacement);
    });
    return changed ? { ...message, [key]: next } : message;
  };

  const resolve = async (fileId: string): Promise<string | undefined> => {
    const entry = entries.get(fileId);
    if (!entry) {
      // Historical result from before this run: establish provenance with the
      // same owner-scoped lookup the tool already used.
      let pending = initialLookups.get(fileId);
      if (!pending) {
        pending = (async () => {
          try {
            const url = await options.sign(fileId);
            if (!url) return undefined;
            validateDownloadUrl(url);
            remember(fileId, url);
            return url;
          } catch {
            return undefined;
          } finally {
            initialLookups.delete(fileId);
          }
        })();
        initialLookups.set(fileId, pending);
      }
      return pending;
    }
    if (!isDefinitelyExpired(entry.current)) return entry.current;
    const counters = { lookups: 0 };
    const url = await renew(entry, counters);
    report(
      {
        surface: "model_output",
        expired: 1,
        renewed: url ? 1 : 0,
        reused: 0,
        failed: url ? 0 : 1,
        lookups: counters.lookups,
      },
      options.onRenewal,
    );
    return url;
  };

  const renewProviderMessages = async (
    messages: ModelMessage[],
  ): Promise<ModelMessage[]> => {
    try {
      // First pass: find expired aliases without copying anything.
      const expired = new Map<string, PreviewEntry>();
      for (const message of messages) {
        if (message.role !== "tool" || !Array.isArray(message.content)) {
          continue;
        }
        for (const part of message.content) {
          if (
            part.type !== "tool-result" ||
            part.toolName !== FILE_VIEW_TOOL_NAME ||
            part.output.type !== "content"
          ) {
            continue;
          }
          for (const block of part.output.value) {
            if (block.type !== "image-url") continue;
            const entry = aliases.get(block.url);
            if (entry && isDefinitelyExpired(block.url)) {
              expired.set(block.url, entry);
            }
          }
        }
      }
      const [replacements, userReplacements] = await Promise.all([
        renewAliases(expired, "provider_request", options.onRenewal),
        renewAliases(
          findExpiredUserImages(messages),
          "provider_request",
          options.onUserImageRenewal,
        ),
      ]);
      if (replacements.size === 0 && userReplacements.size === 0) {
        return messages;
      }

      return messages.map((message) => {
        if (message.role === "user") {
          return replaceUserImages(message, userReplacements);
        }
        if (message.role !== "tool" || !Array.isArray(message.content)) {
          return message;
        }
        let changed = false;
        const content = message.content.map((part) => {
          if (
            part.type !== "tool-result" ||
            part.toolName !== FILE_VIEW_TOOL_NAME ||
            part.output.type !== "content"
          ) {
            return part;
          }
          let partChanged = false;
          const value = part.output.value.map((block) => {
            if (block.type !== "image-url") return block;
            const url = replacements.get(block.url);
            if (!url) return block;
            partChanged = true;
            return { ...block, url };
          });
          if (!partChanged) return part;
          changed = true;
          return { ...part, output: { ...part.output, value } };
        });
        return changed ? { ...message, content } : message;
      });
    } catch {
      // Preserve existing provider behavior for any unexpected shape.
      return messages;
    }
  };

  const renewUserImageUiMessages = async (
    messages: UIMessage[],
  ): Promise<UIMessage[]> => {
    try {
      const replacements = await renewAliases(
        findExpiredUserImages(messages),
        "auxiliary_vision",
        options.onUserImageRenewal,
      );
      if (replacements.size === 0) return messages;
      return messages.map((message) =>
        replaceUserImages(message, replacements),
      );
    } catch {
      return messages;
    }
  };

  return {
    remember,
    rememberUserImage,
    resolve,
    renewProviderMessages,
    renewUserImageUiMessages,
  };
}

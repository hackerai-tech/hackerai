import type { ModelMessage } from "ai";
import { imageUrlExpiryHint } from "@/lib/ai/provider-request-media";
import { validateDownloadUrl } from "./path-validation";

/** Count-only summary of a call that started at least one signer lookup. */
export type FileViewPreviewUrlRenewalSummary = {
  surface: "model_output" | "provider_request";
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
   * Model-output URL for a preview: the current alias while it is not
   * definitively expired. One later lookup can recover an unavailable signer.
   * Resolves undefined when no usable URL exists; never rejects.
   */
  resolve(fileId: string): Promise<string | undefined>;
  /**
   * Copy-on-write provider projection. Replaces only expired `file` tool
   * `image-url` blocks whose URL this resolver itself minted. Unknown URLs,
   * fresh aliases and failed renewals are returned unchanged.
   */
  renewProviderMessages(messages: ModelMessage[]): Promise<ModelMessage[]>;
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

/**
 * Per-Agent-run memory of signed file-view preview URLs. Provenance comes only
 * from the file tool's own signer results; serialized history, tool JSON and
 * model output are never trusted as renewal input. Holds no URLs beyond the
 * run and logs nothing itself.
 */
export function createFileViewPreviewUrlResolver(options: {
  /** Owner-scoped signer, e.g. getSandboxUploadedFileUrl for the run's user. */
  sign: (fileId: string) => Promise<string | undefined>;
  now?: () => number;
  onRenewal?: (summary: FileViewPreviewUrlRenewalSummary) => void;
}): FileViewPreviewUrlResolver {
  const now = options.now ?? Date.now;
  const entries = new Map<string, PreviewEntry>();
  const aliases = new Map<string, PreviewEntry>();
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

  const remember = (fileId: string, url: string) => {
    const parsed = parseUrl(url);
    if (!parsed) return;
    const existing = entries.get(fileId);
    if (existing) {
      // The same object keeps one origin/path; ignore anything else.
      if (
        parsed.origin !== existing.origin ||
        parsed.pathname !== existing.pathname
      ) {
        return;
      }
      existing.current = url;
      aliases.set(url, existing);
      return;
    }
    const entry: PreviewEntry = {
      fileId,
      origin: parsed.origin,
      pathname: parsed.pathname,
      current: url,
    };
    entries.set(fileId, entry);
    aliases.set(url, entry);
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
        aliases.set(url, entry);
        return url;
      }),
    };
    entry.renewal = attempt;
    return attempt.result;
  };

  // One event per renewal attempt: held responses keep old aliases for the
  // rest of a run, so pure reuse or a memoized failure is not reported again.
  const report = (summary: FileViewPreviewUrlRenewalSummary) => {
    if (summary.lookups === 0) return;
    try {
      options.onRenewal?.(summary);
    } catch {
      // Telemetry must never affect the model request.
    }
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
    report({
      surface: "model_output",
      expired: 1,
      renewed: url ? 1 : 0,
      reused: 0,
      failed: url ? 0 : 1,
      lookups: counters.lookups,
    });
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
      if (expired.size === 0) return messages;

      const counters = { lookups: 0 };
      const replacements = new Map<string, string>();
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
      report({
        surface: "provider_request",
        expired: expired.size,
        renewed: replacements.size,
        reused,
        failed: expired.size - replacements.size,
        lookups: counters.lookups,
      });
      if (replacements.size === 0) return messages;

      return messages.map((message) => {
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

  return { remember, resolve, renewProviderMessages };
}

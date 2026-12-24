/**
 * Masks the exact values of the run's saved logins wherever text leaves the
 * worker: tool inputs and results, terminal streams and the UI stream.
 * Values live in worker memory only and are never logged or serialized.
 * Short values are masked everywhere in the run; that is safe and visible.
 */
export const SAVED_LOGIN_REDACTION = "[saved login value]";

/** Shorter values match too much ordinary text to be worth masking. */
const MIN_VALUE_LENGTH = 4;

/**
 * Values up to this length compile into bounded RegExp chunks; longer values
 * use native indexOf + KMP tail matching so neither V8 regex compilation nor
 * long near-matches can stall the worker.
 */
const SHORT_VALUE_MAX_LENGTH = 512;
const MAX_REGEX_CHUNK_CHARS = 32_768;

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Lone UTF-16 surrogates as U+FFFD, which is how UTF-8 output carries them. */
const wellFormed = (value: string) =>
  value.replace(
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
    "\ufffd",
  );

/** Every form in which output can carry the value. Never throws. */
const valueForms = (value: string) => {
  const safe = wellFormed(value);
  const json1 = JSON.stringify(value).slice(1, -1);
  const json2 = JSON.stringify(json1).slice(1, -1);
  return [value, safe, encodeURIComponent(safe), json1, json2];
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

type LongValue = {
  value: string;
  lps?: Int32Array;
};

type MatchCursor = {
  chunkMatches: Array<{ start: number; end: number } | null | undefined>;
  longMatches: Array<number | undefined>;
};

const computeKmpLps = (pattern: string): Int32Array => {
  const lps = new Int32Array(pattern.length);
  let length = 0;
  for (let i = 1; i < pattern.length;) {
    if (pattern.charCodeAt(i) === pattern.charCodeAt(length)) {
      lps[i++] = ++length;
    } else if (length > 0) {
      length = lps[length - 1];
    } else {
      lps[i++] = 0;
    }
  }
  return lps;
};

/**
 * Longest proper prefix of `entry.value` that matches a suffix of `text`,
 * computed in O(min(text.length, entry.value.length)) via KMP.
 */
const longestPrefixMatchingSuffix = (
  text: string,
  entry: LongValue,
): number => {
  const pattern = entry.value;
  if (!text.length || pattern.length <= 1) return 0;
  const lps = (entry.lps ??= computeKmpLps(pattern));
  const start = Math.max(0, text.length - (pattern.length - 1));
  let matched = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    while (matched > 0 && pattern.charCodeAt(matched) !== ch) {
      matched = lps[matched - 1];
    }
    if (pattern.charCodeAt(matched) === ch) {
      matched++;
      if (matched === pattern.length) {
        matched = lps[matched - 1];
      }
    }
  }
  return matched;
};

export type RedactionStream = {
  push(chunk: string): string;
  flush(): string;
};

export class SavedLoginRedactor {
  private readonly values = new Set<string>();
  private readonly shortValues: string[] = [];
  private readonly shortByPrefix = new Map<string, string[]>();
  private readonly shortPrefixes = new Set<string>();
  private readonly longValues: LongValue[] = [];
  private maxShortLength = 0;
  private compiled = false;
  private regexChunks: RegExp[] = [];
  private effectiveLongValues: LongValue[] = [];

  get active() {
    return this.values.size > 0;
  }

  add(values: Iterable<string>) {
    const changedShort = new Set<string[]>();
    let addedAny = false;
    for (const value of values) {
      // The floor applies to the value itself: a short value is skipped in
      // every form, even when an encoded form would be long enough.
      if (value.length < MIN_VALUE_LENGTH) continue;
      for (const form of valueForms(value)) {
        if (this.values.has(form)) continue;
        this.values.add(form);
        addedAny = true;
        if (form.length <= SHORT_VALUE_MAX_LENGTH) {
          this.shortValues.push(form);
          this.maxShortLength = Math.max(this.maxShortLength, form.length);
          for (let length = 1; length < MIN_VALUE_LENGTH; length++)
            this.shortPrefixes.add(form.slice(0, length));
          const prefix = form.slice(0, MIN_VALUE_LENGTH);
          const bucket = this.shortByPrefix.get(prefix) ?? [];
          bucket.push(form);
          this.shortByPrefix.set(prefix, bucket);
          changedShort.add(bucket);
        } else {
          this.longValues.push({ value: form });
        }
      }
    }
    if (!addedAny) return;
    for (const bucket of changedShort)
      bucket.sort((a, b) => b.length - a.length);
    this.compiled = false;
  }

  /**
   * Compiles short values into bounded RegExp chunks so V8 never throws
   * "Regular expression too large" (whose message would quote every value).
   */
  private ensureCompiled() {
    if (this.compiled) return;
    this.compiled = true;
    const chunks: RegExp[] = [];
    const fallbackLong: LongValue[] = [];
    if (this.shortValues.length) {
      const sorted = [...this.shortValues].sort((a, b) => b.length - a.length);
      let rawBatch: string[] = [];
      let escapedBatch: string[] = [];
      let batchChars = 0;
      const flushBatch = () => {
        if (!escapedBatch.length) return;
        try {
          chunks.push(new RegExp(escapedBatch.join("|"), "g"));
        } catch {
          for (const item of rawBatch) fallbackLong.push({ value: item });
        }
        rawBatch = [];
        escapedBatch = [];
        batchChars = 0;
      };
      for (const item of sorted) {
        const escaped = escapeRegExp(item);
        const addedChars = escaped.length + (escapedBatch.length ? 1 : 0);
        if (
          escapedBatch.length &&
          batchChars + addedChars > MAX_REGEX_CHUNK_CHARS
        ) {
          flushBatch();
        }
        rawBatch.push(item);
        escapedBatch.push(escaped);
        batchChars += escaped.length + (escapedBatch.length > 1 ? 1 : 0);
      }
      flushBatch();
    }
    this.regexChunks = chunks;
    this.effectiveLongValues = fallbackLong.length
      ? [...this.longValues, ...fallbackLong]
      : this.longValues;
  }

  private createCursor(): MatchCursor {
    this.ensureCompiled();
    return {
      chunkMatches: new Array(this.regexChunks.length),
      longMatches: new Array(this.effectiveLongValues.length),
    };
  }

  /**
   * Finds the earliest match at or after `from` across all bounded RegExp
   * chunks and native indexOf lookups, then merges any overlapping saved
   * values starting inside it so partially overlapping values mask as one span.
   */
  private nextMergedMatch(
    text: string,
    from: number,
    cursor: MatchCursor,
  ): { start: number; end: number } | null {
    let start = -1;
    let end = -1;

    for (let i = 0; i < this.regexChunks.length; i++) {
      let cached = cursor.chunkMatches[i];
      if (cached === undefined || (cached !== null && cached.start < from)) {
        const chunk = this.regexChunks[i];
        chunk.lastIndex = from;
        const match = chunk.exec(text);
        cached = match
          ? { start: match.index, end: match.index + match[0].length }
          : null;
        cursor.chunkMatches[i] = cached;
      }
      if (
        cached &&
        (start === -1 ||
          cached.start < start ||
          (cached.start === start && cached.end > end))
      ) {
        start = cached.start;
        end = cached.end;
      }
    }

    for (let i = 0; i < this.effectiveLongValues.length; i++) {
      const value = this.effectiveLongValues[i].value;
      let index = cursor.longMatches[i];
      if (index === undefined || (index !== -1 && index < from)) {
        index = text.indexOf(value, from);
        cursor.longMatches[i] = index;
      }
      if (index !== -1) {
        const candidateEnd = index + value.length;
        if (
          start === -1 ||
          index < start ||
          (index === start && candidateEnd > end)
        ) {
          start = index;
          end = candidateEnd;
        }
      }
    }

    if (start === -1) return null;

    let extended = true;
    while (extended) {
      extended = false;
      if (this.maxShortLength > 0) {
        const scanStart = Math.max(start + 1, end - this.maxShortLength + 1);
        for (let j = scanStart; j < end; j++) {
          const candidates = this.shortByPrefix.get(
            text.slice(j, j + MIN_VALUE_LENGTH),
          );
          if (!candidates) continue;
          for (const value of candidates) {
            if (j + value.length <= end) break;
            if (text.startsWith(value, j)) {
              end = j + value.length;
              extended = true;
              break;
            }
          }
        }
      }
      for (let i = 0; i < this.effectiveLongValues.length; i++) {
        const cached = cursor.longMatches[i];
        if (cached === -1 || cached === undefined || cached >= end) continue;
        const entry = this.effectiveLongValues[i];
        const pattern = entry.value;
        const minOverlapStart = Math.max(start + 1, end - pattern.length + 1);
        const scanStart = Math.max(cached, minOverlapStart);
        if (scanStart >= end) continue;
        const lps = (entry.lps ??= computeKmpLps(pattern));
        let matched = 0;
        let nextEnd = end;
        for (let k = scanStart; k < text.length; k++) {
          if (k - matched >= nextEnd) break;
          const ch = text.charCodeAt(k);
          while (matched > 0 && pattern.charCodeAt(matched) !== ch) {
            matched = lps[matched - 1];
          }
          if (pattern.charCodeAt(matched) === ch) {
            matched++;
            if (matched === pattern.length) {
              if (k + 1 > nextEnd) nextEnd = k + 1;
              matched = lps[matched - 1];
            }
          }
        }
        if (nextEnd > end) {
          end = nextEnd;
          extended = true;
        }
      }
    }

    return { start, end };
  }

  redact(text: string): string {
    if (!this.active) return text;
    const cursor = this.createCursor();
    let match = this.nextMergedMatch(text, 0, cursor);
    if (!match) return text;
    let out = "";
    let position = 0;
    while (match) {
      out += text.slice(position, match.start) + SAVED_LOGIN_REDACTION;
      position = match.end;
      match = this.nextMergedMatch(text, position, cursor);
    }
    return out + text.slice(position);
  }

  /**
   * Masks every string value inside plain and null-prototype objects and
   * arrays while keeping field names intact; other values pass through.
   */
  redactValue<T>(value: T): T {
    if (!this.active) return value;
    if (typeof value === "string") return this.redact(value) as T;
    if (Array.isArray(value))
      return value.map((item) => this.redactValue(item)) as T;
    if (isPlainObject(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          this.redactValue(item),
        ]),
      ) as T;
    }
    return value;
  }

  /** True when `text.slice(index)` is a strict prefix of at least one short saved value. */
  private hasShortLongerPrefix(text: string, index: number): boolean {
    const remaining = text.length - index;
    if (remaining <= 0 || remaining >= this.maxShortLength) return false;
    const suffix = text.slice(index);
    if (remaining < MIN_VALUE_LENGTH) return this.shortPrefixes.has(suffix);
    for (const value of this.shortByPrefix.get(
      text.slice(index, index + MIN_VALUE_LENGTH),
    ) ?? []) {
      if (value.length > remaining && value.startsWith(suffix)) return true;
    }
    return false;
  }

  /**
   * Length of the longest non-empty trailing suffix of `text` that could still
   * complete a known saved value on a later chunk.
   */
  private trailingPrefixLength(text: string): number {
    this.ensureCompiled();
    let hold = 0;
    if (this.maxShortLength > 1) {
      const maxShortHold = Math.min(text.length, this.maxShortLength - 1);
      const start = text.length - maxShortHold;
      for (let index = start; index < text.length; index++) {
        if (this.hasShortLongerPrefix(text, index)) {
          hold = text.length - index;
          break;
        }
      }
    }
    for (const entry of this.effectiveLongValues) {
      if (entry.value.length - 1 <= hold) continue;
      const matched = longestPrefixMatchingSuffix(text, entry);
      if (matched > hold) hold = matched;
    }
    return hold;
  }

  /**
   * One per output stream. Holds back only the longest trailing suffix that
   * could still complete a saved value across chunks so unrelated output
   * streams promptly while overlapping values never leak; flush() at end.
   */
  stream(): RedactionStream {
    let carry = "";
    // A match can extend into the undecided suffix. Emit its marker once
    // and remember how far it covers the suffix, even across many chunks.
    let maskedPrefix = 0;
    const consume = (text: string, cut: number) => {
      let out = "";
      let position = maskedPrefix;
      let scan = 0;
      const cursor = this.createCursor();
      while (scan < cut) {
        const match = this.nextMergedMatch(text, scan, cursor);
        if (!match || match.start >= cut) break;
        if (match.start >= position) {
          out += text.slice(position, match.start) + SAVED_LOGIN_REDACTION;
        }
        position = Math.max(position, match.end);
        scan = match.end;
      }
      carry = text.slice(cut);
      maskedPrefix = Math.max(0, position - cut);
      return out + text.slice(position, cut);
    };
    return {
      push: (chunk) => {
        if (!this.active) return chunk;
        const text = carry + chunk;
        return consume(text, text.length - this.trailingPrefixLength(text));
      },
      flush: () => consume(carry, carry.length),
    };
  }
}

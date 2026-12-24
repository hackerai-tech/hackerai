/**
 * Masks the exact values of the run's saved logins wherever text leaves the
 * worker: tool inputs and results, terminal streams and the UI stream.
 * Values live in worker memory only and are never logged or serialized.
 * Short values are masked everywhere in the run; that is safe and visible.
 */
export const SAVED_LOGIN_REDACTION = "[saved login value]";

/** Shorter values match too much ordinary text to be worth masking. */
const MIN_VALUE_LENGTH = 4;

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

export type RedactionStream = {
  push(chunk: string): string;
  flush(): string;
};

export class SavedLoginRedactor {
  private readonly values = new Set<string>();
  /**
   * Values by their first characters, longest first. A run can hold megabytes
   * of browser storage, and one pattern over it would stop compiling: V8 then
   * throws an error whose message quotes every value.
   */
  private readonly byPrefix = new Map<string, string[]>();
  /** The first one to three characters, for the end of a stream chunk. */
  private readonly shortPrefixes = new Set<string>();
  private longest = 0;

  get active() {
    return this.values.size > 0;
  }

  add(values: Iterable<string>) {
    const changed = new Set<string[]>();
    for (const value of values) {
      // The floor applies to the value itself: a short value is skipped in
      // every form, even when an encoded form would be long enough.
      if (value.length < MIN_VALUE_LENGTH) continue;
      for (const form of valueForms(value)) {
        if (this.values.has(form)) continue;
        this.values.add(form);
        this.longest = Math.max(this.longest, form.length);
        for (let length = 1; length < MIN_VALUE_LENGTH; length++)
          this.shortPrefixes.add(form.slice(0, length));
        const prefix = form.slice(0, MIN_VALUE_LENGTH);
        const bucket = this.byPrefix.get(prefix) ?? [];
        bucket.push(form);
        this.byPrefix.set(prefix, bucket);
        changed.add(bucket);
      }
    }
    for (const bucket of changed) bucket.sort((a, b) => b.length - a.length);
  }

  /** The values that could start at `index`, longest first. */
  private candidates(text: string, index: number) {
    return this.byPrefix.get(text.slice(index, index + MIN_VALUE_LENGTH));
  }

  /**
   * Finds the earliest match at or after `from` and merges any saved values
   * starting inside it that extend further, so partially overlapping values
   * mask as one span without leaking either tail.
   */
  private nextMergedMatch(
    text: string,
    from: number,
  ): { start: number; end: number } | null {
    let start = from;
    let first: string | undefined;
    for (; start <= text.length - MIN_VALUE_LENGTH; start++) {
      first = this.candidates(text, start)?.find((value) =>
        text.startsWith(value, start),
      );
      if (first) break;
    }
    if (!first) return null;
    let end = start + first.length;
    for (let j = start + 1; j < end; j++) {
      for (const value of this.candidates(text, j) ?? []) {
        if (j + value.length <= end) break;
        if (text.startsWith(value, j)) {
          end = j + value.length;
          break;
        }
      }
    }
    return { start, end };
  }

  redact(text: string): string {
    if (!this.active) return text;
    let match = this.nextMergedMatch(text, 0);
    if (!match) return text;
    let out = "";
    let position = 0;
    while (match) {
      out += text.slice(position, match.start) + SAVED_LOGIN_REDACTION;
      position = match.end;
      match = this.nextMergedMatch(text, position);
    }
    return out + text.slice(position);
  }

  /**
   * Masks every string, keys included, inside plain and null-prototype
   * objects and arrays; other values pass through.
   */
  redactValue<T>(value: T): T {
    if (!this.active) return value;
    if (typeof value === "string") return this.redact(value) as T;
    if (Array.isArray(value))
      return value.map((item) => this.redactValue(item)) as T;
    if (isPlainObject(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          this.redact(key),
          this.redactValue(item),
        ]),
      ) as T;
    }
    return value;
  }

  /** True when `text.slice(index)` is a strict prefix of at least one saved value. */
  private hasLongerPrefix(text: string, index: number): boolean {
    const remaining = text.length - index;
    if (remaining <= 0 || remaining >= this.longest) return false;
    const suffix = text.slice(index);
    if (remaining < MIN_VALUE_LENGTH) return this.shortPrefixes.has(suffix);
    for (const value of this.candidates(text, index) ?? []) {
      if (value.length > remaining && value.startsWith(suffix)) return true;
    }
    return false;
  }

  /**
   * Length of the longest non-empty trailing suffix of `text` that could still
   * complete a known saved value on a later chunk (at most `longest - 1`).
   */
  private trailingPrefixLength(text: string): number {
    const maxHold = Math.min(text.length, this.longest - 1);
    const start = text.length - maxHold;
    for (let index = start; index < text.length; index++) {
      if (this.hasLongerPrefix(text, index)) {
        return text.length - index;
      }
    }
    return 0;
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
      while (scan < cut) {
        const match = this.nextMergedMatch(text, scan);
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

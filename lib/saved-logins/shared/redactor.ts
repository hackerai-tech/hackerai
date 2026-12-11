/**
 * Masks the exact values of the run's saved logins wherever text leaves the
 * worker: tool inputs and results, terminal streams and the UI stream.
 * Values live in worker memory only and are never logged or serialized.
 * Short values are masked everywhere in the run; that is safe and visible.
 */
export const SAVED_LOGIN_REDACTION = "[saved login value]";

/** Shorter values match too much ordinary text to be worth masking. */
const MIN_VALUE_LENGTH = 4;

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

export type RedactionStream = {
  push(chunk: string): string;
  flush(): string;
};

export class SavedLoginRedactor {
  private readonly values = new Set<string>();
  private readonly byFirstChar = new Map<string, string[]>();
  private pattern?: RegExp;
  private longest = 0;

  get active() {
    return this.pattern !== undefined;
  }

  add(values: Iterable<string>) {
    const before = this.values.size;
    for (const value of values) {
      // The floor applies to the value itself: a short value is skipped in
      // every form, even when an encoded form would be long enough.
      if (value.length < MIN_VALUE_LENGTH) continue;
      for (const form of valueForms(value)) this.values.add(form);
    }
    if (this.values.size === before) return;
    const sorted = [...this.values].sort((a, b) => b.length - a.length);
    this.longest = sorted[0].length;
    this.byFirstChar.clear();
    for (const item of sorted) {
      const first = item[0];
      if (!first) continue;
      const bucket = this.byFirstChar.get(first);
      if (bucket) bucket.push(item);
      else this.byFirstChar.set(first, [item]);
    }
    this.pattern = new RegExp(sorted.map(escapeRegExp).join("|"), "g");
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
    const pattern = this.pattern;
    if (!pattern) return null;
    pattern.lastIndex = from;
    const match = pattern.exec(text);
    if (!match) return null;
    const start = match.index;
    let end = start + match[0].length;
    for (let j = start + 1; j < end; j++) {
      const candidates = this.byFirstChar.get(text[j]);
      if (!candidates) continue;
      for (const value of candidates) {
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
    if (!this.pattern) return text;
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
    if (!this.pattern) return value;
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
    const candidates = this.byFirstChar.get(text[index]);
    if (!candidates) return false;
    const suffix = text.slice(index);
    for (const value of candidates) {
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
    return {
      push: (chunk) => {
        const pattern = this.pattern;
        if (!pattern) {
          const out = carry + chunk;
          carry = "";
          return out;
        }
        const text = carry + chunk;
        // No suffix starting before `cut` is a strict prefix of any saved value.
        // A merged match ending at or before `cut` cannot grow or overlap a
        // value completing in later chunks; a match extending past `cut` stays
        // in `carry` until its overlap resolves or flush() runs.
        const cut = text.length - this.trailingPrefixLength(text);
        let out = "";
        let position = 0;
        while (position < cut) {
          const match = this.nextMergedMatch(text, position);
          if (!match || match.start >= cut) break;
          if (match.end > cut) {
            out += text.slice(position, match.start);
            carry = text.slice(match.start);
            return out;
          }
          out += text.slice(position, match.start) + SAVED_LOGIN_REDACTION;
          position = match.end;
        }
        if (position < cut) {
          out += text.slice(position, cut);
          position = cut;
        }
        carry = text.slice(position);
        return out;
      },
      flush: () => {
        const out = this.redact(carry);
        carry = "";
        return out;
      },
    };
  }
}

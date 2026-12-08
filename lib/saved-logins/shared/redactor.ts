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
  return [
    value,
    safe,
    encodeURIComponent(safe),
    JSON.stringify(value).slice(1, -1),
  ];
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
    this.pattern = new RegExp(sorted.map(escapeRegExp).join("|"), "g");
  }

  redact(text: string): string {
    return this.pattern
      ? text.replace(this.pattern, SAVED_LOGIN_REDACTION)
      : text;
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

  /**
   * One per output stream. Holds back up to longest-1 characters so a value
   * split across chunks is still masked; flush() at the end of the stream.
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
        // A partial value at the end is at most longest-1 characters, so it
        // starts at or after the cut and stays in the carry.
        const cut = Math.max(0, text.length - (this.longest - 1));
        let out = "";
        let position = 0;
        for (const match of text.matchAll(pattern)) {
          if (match.index >= cut) break;
          out += text.slice(position, match.index) + SAVED_LOGIN_REDACTION;
          position = match.index + match[0].length;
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

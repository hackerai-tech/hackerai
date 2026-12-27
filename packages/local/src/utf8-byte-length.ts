const NON_ASCII_RE = /[^\x00-\x7f]/;

/**
 * Compute exact UTF-8 byte length matching `new TextEncoder().encode(str).byteLength`
 * without allocating a Uint8Array. Safe in both Node and browser WebViews.
 */
export function utf8ByteLength(str: string): number {
  if (!str) return 0;
  if (typeof Buffer === "function" && typeof Buffer.byteLength === "function") {
    return Buffer.byteLength(str, "utf8");
  }
  if (!NON_ASCII_RE.test(str)) {
    return str.length;
  }
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      // Unpaired high surrogate encodes as U+FFFD (3 UTF-8 bytes).
      bytes += 3;
    } else {
      // BMP >= 0x800 or unpaired low surrogate (U+FFFD -> 3 UTF-8 bytes).
      bytes += 3;
    }
  }
  return bytes;
}

import type JSZip from "jszip";

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
// One pass, so an escaped "&amp;#38;" stays "&#38;" instead of decoding twice.
const decodeXml = (text: string) =>
  text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (ref, hex, dec, name) => {
    const code = hex ? parseInt(hex, 16) : Number(dec);
    if (name) return NAMED[name] ?? ref;
    return code <= 0x10ffff ? String.fromCodePoint(code) : ref;
  });
// Separator and continuation notes are page furniture, not note content.
const FURNITURE = /w:type\s*=\s*["'](?:separator|continuation)/;
const TEXT_PART =
  /<w:t(?:\s[^>]*)?>([^<]*)|<w:(tab)\s*\/>|<w:(?:br|cr)\b|<\/w:p>/g;
const noteText = (body = "") =>
  [...body.matchAll(TEXT_PART)]
    .map((m) => (m[1] !== undefined ? decodeXml(m[1]) : m[2] ? "\t" : "\n"))
    .join("")
    // Collapse spaces around breaks but keep tabs; start each match at the
    // run's first character so long runs stay linear.
    .replace(/(?<![ \n])[ \n]*\n[ \n]*/g, "\n")
    .trim();

/** Mammoth's extractRawText skips footnotes and endnotes; append their text. */
export async function withDocxNotes(text: string, zip: JSZip): Promise<string> {
  const sections = [text.trimEnd()];
  for (const title of ["Footnotes", "Endnotes"]) {
    const part = zip.file(`word/${title.toLowerCase()}.xml`);
    const xml = (await part?.async("string")) ?? "";
    const tag = `w:${title.slice(0, -1).toLowerCase()}`;
    const noteRe = new RegExp(
      `<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`,
      "g",
    );
    const notes = [...xml.matchAll(noteRe)]
      .filter(([, attrs]) => !FURNITURE.test(attrs))
      .map(([, , body]) => noteText(body))
      .filter(Boolean)
      .map((note, i) => `${i + 1}. ${note}`);
    if (notes.length) sections.push(`${title}:\n${notes.join("\n")}`);
  }
  return sections.length > 1 ? sections.join("\n\n") : text;
}

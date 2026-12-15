import type JSZip from "jszip";

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
// One pass, so an escaped "&amp;#38;" stays "&#38;" instead of decoding twice.
const decodeXml = (text: string) =>
  text.replace(
    /&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi,
    (ref, hex, dec, name) => {
      const code = hex ? parseInt(hex, 16) : Number(dec);
      if (name) return NAMED[name as keyof typeof NAMED] ?? ref;
      return code <= 0x10ffff ? String.fromCodePoint(code) : ref;
    },
  );
// Separator and continuation notes are page furniture, not note content.
const FURNITURE = /(?:^|\s)w:type\s*=\s*["'](?:separator|continuation)/;
const MARKS: Record<string, string> = { tab: "\t", noBreakHyphen: "-" };
// Tags and attributes never span a "<", so an unclosed tag stops scanning at
// the next one and a part full of them stays linear.
const TEXT_PART =
  /<w:t(?:\s[^<>]*)?>([^<]*)|<w:(tab|noBreakHyphen)\s*\/>|<w:(?:br|cr)\b|<\/w:p>/g;
const noteText = (body = "") =>
  [...body.matchAll(TEXT_PART)]
    .map((m) => (m[1] !== undefined ? decodeXml(m[1]) : (MARKS[m[2]] ?? "\n")))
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
    // Notes cannot nest, so a note's body never scans past the next note.
    const noteRe = new RegExp(
      `<${tag}\\b([^<>]*?)(?:/>|>((?:(?!<${tag}\\b)[\\s\\S])*?)</${tag}>)`,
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

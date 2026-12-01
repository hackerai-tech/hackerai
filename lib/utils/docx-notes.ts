import type JSZip from "jszip";

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decodeXml = (text: string) =>
  text.replace(
    /&(amp|lt|gt|quot|apos);/g,
    (_, name: keyof typeof ENTITIES) => ENTITIES[name],
  );

/** Mammoth's extractRawText skips footnotes and endnotes; append their text. */
export async function withDocxNotes(text: string, zip: JSZip): Promise<string> {
  const sections = [text.trimEnd()];
  for (const title of ["Footnotes", "Endnotes"]) {
    const part = zip.file(`word/${title.toLowerCase()}.xml`);
    const xml = (await part?.async("string")) ?? "";
    const tag = `w:${title.slice(0, -1).toLowerCase()}`;
    const noteRe = new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, "g");
    const notes = [...xml.matchAll(noteRe)]
      // Separator and continuation notes are page furniture, not note content.
      .filter(([, attrs]) => !/w:type="(?:separator|continuation)/.test(attrs))
      .map(([, , body]) =>
        [...body.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)|<\/w:p>/g)]
          .map((m) => m[1] ?? "\n")
          .join("")
          .replace(/\s*\n\s*/g, "\n")
          .trim(),
      )
      .filter(Boolean)
      .map((note, i) => `${i + 1}. ${note}`);
    if (notes.length)
      sections.push(decodeXml(`${title}:\n${notes.join("\n")}`));
  }
  return sections.length > 1 ? sections.join("\n\n") : text;
}

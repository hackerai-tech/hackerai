import type JSZip from "jszip";

// w:ruby cannot nest; never scan past the next one, so an unclosed tag stays linear.
const RUBY = /<w:ruby\b[^<>]*(?<!\/)>((?:(?!<w:ruby\b)[\s\S])*?)<\/w:ruby>/g;
const PART =
  /<w:(rt|rubyBase)\b[^<>]*(?<!\/)>((?:(?!<w:(?:rt|rubyBase)\b)[\s\S])*?)<\/w:\1>/g;
const TEXT = /<w:t(?:\s[^<>]*)?>([^<]*)<\/w:t>/g;
// Mammoth matches this exact type and resolves any namespace prefix.
const OFFICE_DOCUMENT =
  /\bType\s*=\s*["']http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships\/officeDocument["']/;
const text = (xml: string) => [...xml.matchAll(TEXT)].map((m) => m[1]).join("");

/** Mammoth drops phonetic guides (w:ruby) with their base text; inline each as "base(reading)". */
export async function inlineDocxRuby(zip: JSZip): Promise<boolean> {
  let changed = false;
  // Only the parts mammoth and withDocxNotes already expand: the main part
  // mammoth resolves (first related part that exists, else word/document.xml) and the notes.
  const rels = (await zip.file("_rels/.rels")?.async("string")) ?? "";
  const main =
    [...rels.matchAll(/<(?:[\w.-]+:)?Relationship\b[^<>]*>/g)]
      .filter(([el]) => OFFICE_DOCUMENT.test(el))
      .map(([el]) => /\bTarget\s*=\s*["']\/?([^"']+)["']/.exec(el)?.[1])
      .find((target) => target && zip.file(target)) ?? "word/document.xml";
  for (const name of [main, "word/footnotes.xml", "word/endnotes.xml"]) {
    const part = zip.file(name);
    const xml = (await part?.async("string")) ?? "";
    if (!xml.includes("<w:ruby")) continue;
    zip.file(
      name,
      xml.replace(RUBY, (_, inner: string) => {
        const { rt, rubyBase = "" } = Object.fromEntries(
          [...inner.matchAll(PART)].map((m) => [m[1], text(m[2])]),
        );
        return `<w:t xml:space="preserve">${rubyBase}${rt ? `(${rt})` : ""}</w:t>`;
      }),
    );
    changed = true;
  }
  return changed;
}

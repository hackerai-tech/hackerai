import type JSZip from "jszip";

// w:ruby cannot nest; never scan past the next one, so an unclosed tag stays linear.
const RUBY = /<w:ruby\b[^>]*(?<!\/)>((?:(?!<w:ruby\b)[\s\S])*?)<\/w:ruby>/g;
const PART = /<w:(rt|rubyBase)\b[^>]*(?<!\/)>([\s\S]*?)<\/w:\1>/g;
const TEXT = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
const text = (xml: string) => [...xml.matchAll(TEXT)].map((m) => m[1]).join("");

/** Mammoth drops phonetic guides (w:ruby) with their base text; inline each as "base(reading)". */
export async function inlineDocxRuby(zip: JSZip): Promise<boolean> {
  let changed = false;
  // Only the parts mammoth and withDocxNotes already expand: main body and notes.
  for (const part of zip.file(
    /^word\/(?:document\d*|footnotes|endnotes)\.xml$/,
  )) {
    const xml = await part.async("string");
    if (!xml.includes("<w:ruby")) continue;
    zip.file(
      part.name,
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

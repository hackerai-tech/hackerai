import JSZip from "jszip";
import { withDocxNotes } from "../docx-notes";

const w = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
const footnotes = (notes: string) => {
  const zip = new JSZip();
  zip.file("word/footnotes.xml", `<w:footnotes ${w}>${notes}</w:footnotes>`);
  return zip;
};
const note = (id: number, runs: string, attrs = "") =>
  `<w:footnote w:id="${id}"${attrs}><w:p>${runs}</w:p></w:footnote>`;

it("decodes numeric character references once", async () => {
  const zip = footnotes(
    note(1, "<w:r><w:t>Caf&#233; Caf&#xE9; &amp;#38; &lt;b&gt;</w:t></w:r>"),
  );
  await expect(withDocxNotes("Body", zip)).resolves.toBe(
    "Body\n\nFootnotes:\n1. Café Café &#38; <b>",
  );
});

it("keeps the note after a self-closing separator note", async () => {
  const zip = footnotes(
    `<w:footnote w:type="separator" w:id="-1"/>` +
      note(1, "<w:r><w:t>Source: internal audit</w:t></w:r>"),
  );
  await expect(withDocxNotes("Body", zip)).resolves.toBe(
    "Body\n\nFootnotes:\n1. Source: internal audit",
  );
});

it("skips continuation notices whatever the attribute quoting", async () => {
  const zip = footnotes(
    note(
      0,
      "<w:r><w:t>Continued</w:t></w:r>",
      ` w:type = 'continuationNotice'`,
    ) + note(1, "<w:r><w:t>Real note</w:t></w:r>"),
  );
  await expect(withDocxNotes("Body", zip)).resolves.toBe(
    "Body\n\nFootnotes:\n1. Real note",
  );
});

it("keeps line breaks and tabs inside a note", async () => {
  const zip = footnotes(
    note(
      1,
      "<w:r><w:t>Allow</w:t><w:br/><w:t>listed</w:t><w:tab/><w:t>hosts</w:t><w:br/><w:tab/><w:t>B</w:t></w:r>",
    ),
  );
  await expect(withDocxNotes("Body", zip)).resolves.toBe(
    "Body\n\nFootnotes:\n1. Allow\nlisted\thosts\n\tB",
  );
});

it("normalizes a long whitespace run in linear time", async () => {
  const spaces = " ".repeat(200_000);
  const zip = footnotes(
    note(1, `<w:r><w:t xml:space="preserve">a${spaces}b</w:t></w:r>`),
  );
  const started = Date.now();
  await expect(withDocxNotes("Body", zip)).resolves.toBe(
    `Body\n\nFootnotes:\n1. a${spaces}b`,
  );
  expect(Date.now() - started).toBeLessThan(1000);
});

it("keeps nonbreaking hyphens and ignores extension attributes", async () => {
  const zip = footnotes(
    note(
      1,
      "<w:r><w:t>client</w:t><w:noBreakHyphen/><w:t>side</w:t></w:r>",
      ` new:type="separator"`,
    ) + note(2, "<w:r><w:t>&constructor;</w:t></w:r>"),
  );
  await expect(withDocxNotes("Body", zip)).resolves.toBe(
    "Body\n\nFootnotes:\n1. client-side\n2. &constructor;",
  );
});

it("reads notes past unclosed note and text tags in linear time", async () => {
  // Each part compresses to a few kilobytes; quadratic matching took seconds.
  const realNote = note(1, "<w:r><w:t>Real note</w:t></w:r>");
  const malformedParts = [
    realNote + "<w:footnote>".repeat(50_000),
    realNote + "<w:footnote ".repeat(50_000),
    `<w:footnote w:id="1"><w:p><w:r><w:t>Real note</w:t></w:r></w:p>${"<w:t ".repeat(50_000)}</w:footnote>`,
  ];
  for (const notes of malformedParts) {
    const started = Date.now();
    await expect(withDocxNotes("Body", footnotes(notes))).resolves.toBe(
      "Body\n\nFootnotes:\n1. Real note",
    );
    expect(Date.now() - started).toBeLessThan(1000);
  }
});

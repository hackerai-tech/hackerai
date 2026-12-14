import JSZip from "jszip";
import { extractDocxPreview } from "../docx-preview";
import { inlineDocxRuby } from "../docx-ruby";

// Exercise Mammoth's actual browser adapter, as selected by the frontend bundler.
jest.mock("mammoth/lib/unzip", () =>
  jest.requireActual("mammoth/browser/unzip"),
);

const documentXml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Local café 日本語</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cedar</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>3</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>&lt;script&gt;not executable&lt;/script&gt;</w:t></w:r></w:p></w:body></w:document>`;

function documentZip() {
  const zip = new JSZip();
  zip.file("word/document.xml", documentXml);
  return zip;
}

it("extracts real DOCX paragraphs, Unicode and table cells as text", async () => {
  const bytes = await documentZip().generateAsync({ type: "arraybuffer" });
  const text = await extractDocxPreview(bytes);
  expect(text).toContain("Local café 日本語");
  expect(text).toContain("Cedar");
  expect(text).toContain("3");
  expect(text).toContain("<script>not executable</script>");
});

it("extracts a DOCX whose package relationship names another main part", async () => {
  // Word for the web saves the main part as word/document2.xml.
  const zip = new JSZip();
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/word/document2.xml"/></Relationships>`,
  );
  zip.file("word/document2.xml", documentXml);
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  await expect(extractDocxPreview(bytes)).resolves.toContain(
    "Local café 日本語",
  );
});

it("appends footnote and endnote text, skipping separator notes", async () => {
  const w = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
  const rel = (id: string, kind: string) =>
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${kind}" Target="${kind}.xml"/>`;
  const zip = new JSZip();
  zip.file(
    "word/document.xml",
    `<?xml version="1.0"?><w:document ${w}><w:body><w:p><w:r><w:t>Findings</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p></w:body></w:document>`,
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel("rId1", "footnotes")}${rel("rId2", "endnotes")}</Relationships>`,
  );
  zip.file(
    "word/footnotes.xml",
    `<?xml version="1.0"?><w:footnotes ${w}><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote><w:footnote w:type="continuationNotice" w:id="1"><w:p><w:r><w:t>Continued on next page</w:t></w:r></w:p></w:footnote><w:footnote w:id="2"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> Source: internal audit</w:t></w:r></w:p></w:footnote></w:footnotes>`,
  );
  zip.file(
    "word/endnotes.xml",
    `<?xml version="1.0"?><w:endnotes ${w}><w:endnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:endnote><w:endnote w:id="1"><w:p><w:r><w:t>Scope excludes R&amp;D hosts</w:t></w:r></w:p></w:endnote></w:endnotes>`,
  );
  const text = await extractDocxPreview(
    await zip.generateAsync({ type: "arraybuffer" }),
  );
  expect(text).toContain("Findings");
  expect(text).toContain("Footnotes:\n1. Source: internal audit");
  expect(text).toContain("Endnotes:\n1. Scope excludes R&D hosts");
  expect(text).not.toContain("Continued on next page");
});

it("keeps phonetic-guide base text with its reading in parentheses", async () => {
  const w = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
  const run = (text: string) =>
    `<w:r><w:rPr><w:sz w:val="12"/></w:rPr><w:t>${text}</w:t></w:r>`;
  const ruby = (reading: string, ...base: string[]) =>
    `<w:r><w:ruby><w:rubyPr><w:rubyAlign w:val="distributeSpace"/></w:rubyPr><w:rt>${reading}</w:rt><w:rubyBase>${base.map(run).join("")}</w:rubyBase></w:ruby></w:r>`;
  const zip = new JSZip();
  zip.file(
    "word/document.xml",
    `<?xml version="1.0"?><w:document ${w}><w:body><w:p><w:r><w:t xml:space="preserve">Before </w:t></w:r>${ruby(run("かんじ"), "漢", "字")}<w:r><w:t xml:space="preserve"> and </w:t></w:r>${ruby("", "R&amp;D")}<w:r><w:t xml:space="preserve"> after</w:t></w:r></w:p></w:body></w:document>`,
  );
  zip.file(
    "word/footnotes.xml",
    `<?xml version="1.0"?><w:footnotes ${w}><w:footnote w:id="1"><w:p>${ruby(run("Běijīng"), "北京")}</w:p></w:footnote></w:footnotes>`,
  );
  const text = await extractDocxPreview(
    await zip.generateAsync({ type: "arraybuffer" }),
  );
  expect(text).toContain("Before 漢字(かんじ) and R&D after");
  expect(text).toContain("Footnotes:\n1. 北京(Běijīng)");
});

it("keeps phonetic-guide text in a main part the package relationship renames", async () => {
  const w = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
  const zip = new JSZip();
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target = "/word/content.xml" Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"/></Relationships>`,
  );
  zip.file(
    "word/content.xml",
    `<?xml version="1.0"?><w:document ${w}><w:body><w:p><w:r><w:ruby><w:rt><w:r><w:t>かんじ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>漢字</w:t></w:r></w:rubyBase></w:ruby></w:r></w:p></w:body></w:document>`,
  );
  await expect(
    extractDocxPreview(await zip.generateAsync({ type: "arraybuffer" })),
  ).resolves.toContain("漢字(かんじ)");
});

it("falls back to word/document.xml for phonetic guides when the related main part is missing", async () => {
  const w = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
  const zip = new JSZip();
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/word/missing.xml"/></Relationships>`,
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0"?><w:document ${w}><w:body><w:p><w:r><w:ruby><w:rt><w:r><w:t>かんじ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>漢字</w:t></w:r></w:rubyBase></w:ruby></w:r></w:p></w:body></w:document>`,
  );
  await expect(
    extractDocxPreview(await zip.generateAsync({ type: "arraybuffer" })),
  ).resolves.toContain("漢字(かんじ)");
});

it("finds the phonetic-guide main part by its exact, possibly prefixed relationship", async () => {
  const w = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
  const doc = (body: string) =>
    `<?xml version="1.0"?><w:document ${w}><w:body><w:p>${body}</w:p></w:body></w:document>`;
  const zip = new JSZip();
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0"?><rel:Relationships xmlns:rel="http://schemas.openxmlformats.org/package/2006/relationships"><rel:Relationship Id="rId9" Type="urn:example/officeDocument" Target="/word/decoy.xml"/><rel:Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/word/content.xml"/></rel:Relationships>`,
  );
  zip.file("word/decoy.xml", doc("<w:r><w:t>decoy</w:t></w:r>"));
  zip.file(
    "word/content.xml",
    doc(
      "<w:r><w:ruby><w:rt><w:r><w:t>かんじ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>漢字</w:t></w:r></w:rubyBase></w:ruby></w:r>",
    ),
  );
  await expect(
    extractDocxPreview(await zip.generateAsync({ type: "arraybuffer" })),
  ).resolves.toContain("漢字(かんじ)");
});

it("rejects malformed documents", async () => {
  await expect(extractDocxPreview(new ArrayBuffer(10))).rejects.toThrow();
});

it("rejects an archive without a main document part", async () => {
  const zip = new JSZip();
  zip.file("word/styles.xml", "<w:styles/>");
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  await expect(extractDocxPreview(bytes)).rejects.toThrow();
});

it("keeps the complete phonetic guide after an unclosed one", async () => {
  const zip = documentZip();
  zip.file(
    "word/footnotes.xml",
    "<w:ruby " +
      "<w:ruby><w:rt><w:t>reading</w:t></w:rt><w:rubyBase><w:t>base</w:t></w:rubyBase></w:ruby>",
  );
  await inlineDocxRuby(zip);
  expect(await zip.file("word/footnotes.xml")!.async("string")).toBe(
    '<w:ruby <w:t xml:space="preserve">base(reading)</w:t>',
  );
});

it("rejects a small compressed archive that expands beyond the preview budget", async () => {
  const zip = documentZip();
  // Each part fits by itself. The document and its notes share the budget.
  zip.file("word/footnotes.xml", "x".repeat(11 * 1024 * 1024));
  zip.file("word/endnotes.xml", "y".repeat(10 * 1024 * 1024));
  const bytes = await zip.generateAsync({
    type: "arraybuffer",
    compression: "DEFLATE",
  });
  expect(bytes.byteLength).toBeLessThan(100_000);
  await expect(extractDocxPreview(bytes)).rejects.toThrow(
    "too large to preview",
  );
});

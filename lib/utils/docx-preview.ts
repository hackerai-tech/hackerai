import { assertDocxArchiveFits } from "./docx-archive";
import { withDocxNotes } from "./docx-notes";
import { inlineDocxRuby } from "./docx-ruby";

/** Extract document text only: no document HTML, scripts, or external resources. */
export async function extractDocxPreview(buffer: ArrayBuffer): Promise<string> {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(buffer);
  await assertDocxArchiveFits(zip, "preview");
  const { extractRawText } = await import("mammoth");
  const source = (await inlineDocxRuby(zip))
    ? await zip.generateAsync({ type: "arraybuffer" })
    : buffer;
  const result = await extractRawText({ arrayBuffer: source });
  return withDocxNotes(result.value, zip);
}

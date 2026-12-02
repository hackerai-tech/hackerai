import type JSZip from "jszip";

const MAX_DOCX_ENTRIES = 512;
const MAX_DOCX_EXPANDED_BYTES = 20 * 1024 * 1024;

export class DocxArchiveLimitError extends Error {}

export async function assertDocxArchiveFits(
  zip: JSZip,
  operation: "preview" | "process",
): Promise<void> {
  const entries = Object.values(zip.files).filter((entry) => !entry.dir);
  if (entries.length > MAX_DOCX_ENTRIES) {
    throw new DocxArchiveLimitError("Invalid or oversized document");
  }

  // Count actual output before buffering any XML or rebuilding the archive.
  let expandedBytes = 0;
  for (const entry of entries) {
    await new Promise<void>((resolve, reject) => {
      // JSZip documents internalStream but omits it from JSZipObject's types.
      const stream = (
        entry as typeof entry & {
          internalStream(
            type: "uint8array",
          ): JSZip.JSZipStreamHelper<Uint8Array>;
        }
      ).internalStream("uint8array");
      stream.on("data", (chunk: Uint8Array) => {
        // A pause can still leave callbacks from the current compressed block.
        if (expandedBytes > MAX_DOCX_EXPANDED_BYTES) return;
        expandedBytes += chunk.length;
        if (expandedBytes > MAX_DOCX_EXPANDED_BYTES) {
          stream.pause();
          reject(
            new DocxArchiveLimitError(`Document is too large to ${operation}`),
          );
        }
      });
      stream.on("error", reject);
      stream.on("end", resolve);
      stream.resume();
    });
  }
}

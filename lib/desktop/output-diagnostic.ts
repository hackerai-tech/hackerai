import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { CentrifugoSandbox } from "@/lib/ai/tools/utils/centrifugo-sandbox";
import { saveTruncatedOutput } from "@/lib/ai/tools/utils/terminal-output-saver";
import { createTerminalHandler } from "@/lib/utils/terminal-executor";
import {
  FULL_OUTPUT_SAVED_MESSAGE,
  TRUNCATION_MESSAGE,
} from "@/lib/token-utils";

// The fixture nonce makes an old file with the right length fail verification.
// Only these two identifiers survive a reload. No client-supplied path or text.
export const outputReceipt = z
  .object({
    id: z.string().regex(/^[a-f0-9]{24}$/),
    file: z
      .string()
      .regex(/^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d_\d{3}Z(?:_\d+b)?\.txt$/),
  })
  .strict();
type Receipt = z.infer<typeof outputReceipt>;

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const fixture = (id: string) =>
  Array.from(
    { length: 3000 },
    (_, i) => `QA-${String(i + 1).padStart(5, "0")} blue sky ${id}\r\n`,
  ).join("");

function location(sandbox: CentrifugoSandbox, receipt: Receipt) {
  const scope = sha256(receipt.id).slice(0, 16);
  const relative = `.hackerai/terminal_full_output/chat-${scope}/${receipt.file}`;
  const root = sandbox.getWorkingDirectory()!;
  return { relative, path: root.replaceAll("\\", "/") + "/" + relative };
}

export async function saveDiagnosticOutput(
  sandbox: CentrifugoSandbox,
): Promise<Receipt> {
  const id = randomBytes(12).toString("hex");
  const text = fixture(id);
  let truncated = false;
  const handler = createTerminalHandler((chunk) => {
    if (chunk === TRUNCATION_MESSAGE) truncated = true;
  });
  try {
    for (let i = 0; i < text.length; i += 4096) {
      handler.stdout(text.slice(i, i + 4096));
      await Promise.resolve();
    }
    if (!truncated || !handler.wasTruncated() || handler.wasFullOutputCapped())
      throw new Error("Truncation check failed");
    const notices: string[] = [];
    let saved = "";
    await saveTruncatedOutput({
      handler,
      sandbox,
      scopeId: id,
      terminalWriter: async (notice) => {
        notices.push(notice);
      },
      onSavedPath: (path) => {
        saved = path;
      },
    });
    const receipt = outputReceipt.parse({ id, file: saved.split("/").at(-1) });
    if (
      saved !== location(sandbox, receipt).path ||
      notices.length !== 1 ||
      notices[0] !== FULL_OUTPUT_SAVED_MESSAGE(saved, text.length)
    )
      throw new Error("Missing automatic save notice");
    return receipt;
  } finally {
    handler.cleanup();
  }
}

export async function verifyDiagnosticOutput(
  sandbox: CentrifugoSandbox,
  receipt: Receipt,
) {
  const { relative, path } = location(sandbox, receipt);
  const expected = fixture(receipt.id);
  const bytes = Buffer.byteLength(expected);
  const file = await sandbox.files.readText(path, {
    maxFullBytes: bytes,
    maxResultBytes: bytes,
    timeoutMs: 15_000,
  });
  if (
    file.path.replaceAll("\\", "/") !== path ||
    file.tooLarge ||
    file.truncated ||
    file.sizeBytes !== bytes ||
    file.totalLines !== 3000 ||
    file.content !== expected
  )
    throw new Error("Output readback failed");
  return {
    id: receipt.id,
    notice: FULL_OUTPUT_SAVED_MESSAGE(relative, bytes).trim(),
    bytes,
    lines: file.totalLines,
    sha256: sha256(file.content),
  };
}

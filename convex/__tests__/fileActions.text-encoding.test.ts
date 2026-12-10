/**
 * @jest-environment node
 */
import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import JSZip from "jszip";
import { EventEmitter } from "node:events";

jest.mock("../lib/serviceFunctions", () => ({
  action: jest.fn((config: any) => config),
}));

jest.mock("convex/values", () => ({
  v: {
    id: jest.fn(() => "id"),
    string: jest.fn(() => "string"),
    number: jest.fn(() => "number"),
    boolean: jest.fn(() => "boolean"),
    optional: jest.fn(() => "optional"),
    object: jest.fn(() => "object"),
    union: jest.fn(() => "union"),
    literal: jest.fn(() => "literal"),
    null: jest.fn(() => "null"),
  },
  ConvexError: class ConvexError extends Error {
    data: unknown;
    constructor(data: unknown) {
      super(
        typeof data === "string" ? data : (data as { message: string }).message,
      );
      this.data = data;
      this.name = "ConvexError";
    }
  },
}));

jest.mock("../_generated/api", () => ({
  internal: {
    fileStorage: {
      saveFileToDb: "internal.fileStorage.saveFileToDb",
      getFileByS3Key: "internal.fileStorage.getFileByS3Key",
    },
    s3Cleanup: {
      deleteS3ObjectAction: "internal.s3Cleanup.deleteS3ObjectAction",
    },
  },
}));

jest.mock("../s3Utils", () => ({
  generateS3DownloadUrl: jest.fn(),
  getS3ObjectMetadataFailure: jest.fn(),
  getS3ObjectSizeBytes: jest.fn(),
  getStoredS3Location: jest.fn(),
}));

jest.mock("pdfjs-serverless", () => ({
  getDocument: jest.fn(),
}));

jest.mock("isbinaryfile", () => ({
  isBinaryFile: jest.fn(async () => false),
}));

jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));

const TEXT = "Name    Status\r\nsmb     open\r\n";

const utf16le = (text: string) =>
  new Uint8Array([0xff, 0xfe, ...Buffer.from(text, "utf16le")]);

const utf16be = (text: string) => {
  const le = Buffer.from(text, "utf16le");
  const be = new Uint8Array(le.length);
  for (let i = 0; i < le.length; i += 2) {
    be[i] = le[i + 1];
    be[i + 1] = le[i];
  }
  return new Uint8Array([0xfe, 0xff, ...be]);
};

const utf8WithBom = (text: string) =>
  new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from(text, "utf8")]);

const makeCtx = () =>
  ({
    auth: {
      getUserIdentity: jest.fn(async () => ({
        subject: "user123",
        entitlements: ["pro-plan"],
      })),
    },
    scheduler: { runAfter: jest.fn(async () => undefined) },
    runQuery: jest.fn(async () => ({ user_id: "user123" })),
    runMutation: jest.fn(async () => "file_123"),
  }) as any;

const saveAskFile = async (
  bytes: Uint8Array,
  name: string,
  mediaType: string,
  ctx = makeCtx(),
) => {
  const { saveFile } = await import("../fileActions");
  global.fetch = jest.fn(async () => ({
    ok: true,
    blob: async () => new Blob([bytes as Uint8Array<ArrayBuffer>]),
  })) as any;

  await (saveFile as any).handler(ctx, {
    s3Key: `users/user123/${name}`,
    name,
    mediaType,
    size: bytes.length,
    mode: "ask",
  });

  const saveCall = ctx.runMutation.mock.calls.find(
    ([fn]: [string]) => fn === "internal.fileStorage.saveFileToDb",
  );
  return saveCall?.[1].content as string | undefined;
};

beforeEach(async () => {
  jest.clearAllMocks();
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  const { generateS3DownloadUrl, getS3ObjectSizeBytes, getStoredS3Location } =
    await import("../s3Utils");
  (getStoredS3Location as jest.Mock<any>).mockReturnValue(undefined);
  (generateS3DownloadUrl as jest.Mock<any>).mockResolvedValue(
    "https://s3.example/download",
  );
  (getS3ObjectSizeBytes as jest.Mock<any>).mockResolvedValue(1024);
});

describe("Ask text attachments with a byte order mark", () => {
  it.each([
    ["UTF-16LE", utf16le(TEXT)],
    ["UTF-16BE", utf16be(TEXT)],
    ["UTF-8 with BOM", utf8WithBom(TEXT)],
  ])("saves the readable text of a %s .txt file", async (_label, bytes) => {
    await expect(saveAskFile(bytes, "scan.txt", "text/plain")).resolves.toBe(
      TEXT,
    );
  });

  it("saves the readable text of a UTF-16LE file without a known extension", async () => {
    await expect(
      saveAskFile(utf16le(TEXT), "scan.out", "application/octet-stream"),
    ).resolves.toBe(TEXT);
  });

  it("parses a UTF-16LE .json file", async () => {
    await expect(
      saveAskFile(
        utf16le('{"host":"10.0.0.5"}'),
        "hosts.json",
        "application/json",
      ),
    ).resolves.toBe(JSON.stringify({ host: "10.0.0.5" }, null, 2));
  });

  it("reads the cells of a UTF-16LE .csv file", async () => {
    const content = await saveAskFile(
      utf16le("host,port\r\n10.0.0.5,445\r\n"),
      "ports.csv",
      "text/csv",
    );
    expect(content).toBe("host: 10.0.0.5\nport: 445");
    expect(content).not.toContain("\u0000");
  });

  it("parses quoted commas, escaped quotes, and multiline cells in a .csv file", async () => {
    const csv =
      'host,notes\r\n10.0.0.5,"open, ""smb""\r\nverified"\r\n10.0.0.6,closed\r\n';
    const content = await saveAskFile(
      Buffer.from(csv, "utf8"),
      "findings.csv",
      "text/csv",
    );
    expect(content).toBe(
      'host: 10.0.0.5\nnotes: open, "smb"\r\nverified host: 10.0.0.6\nnotes: closed',
    );
  });

  it("preserves a trailing quoted empty record in a single-column .csv file", async () => {
    const content = await saveAskFile(
      Buffer.from('host\r\n""\r\n', "utf8"),
      "empty-record.csv",
      "text/csv",
    );
    expect(content).toBe("host: ");
  });
});

it("includes footnote text in a saved .docx attachment", async () => {
  const w = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
  const zip = new JSZip();
  zip.file(
    "word/document.xml",
    `<w:document ${w}><w:body><w:p><w:r><w:t>Findings</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p></w:body></w:document>`,
  );
  zip.file(
    "word/footnotes.xml",
    `<w:footnotes ${w}><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:id="1"><w:p><w:r><w:t>Source: internal audit</w:t></w:r></w:p></w:footnote></w:footnotes>`,
  );
  const content = await saveAskFile(
    await zip.generateAsync({ type: "uint8array" }),
    "report.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  expect(content).toContain("Findings");
  expect(content).toContain("Footnotes:\n1. Source: internal audit");
});

function makeRubyDocx() {
  const w = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
  const zip = new JSZip();
  zip.file(
    "word/document.xml",
    `<w:document ${w}><w:body><w:p><w:r><w:t xml:space="preserve">Before </w:t></w:r><w:r><w:ruby><w:rubyPr/><w:rt><w:r><w:t>かんじ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>漢字</w:t></w:r></w:rubyBase></w:ruby></w:r><w:r><w:t xml:space="preserve"> after</w:t></w:r></w:p></w:body></w:document>`,
  );
  return zip;
}

const DOCX_MEDIA_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

it("keeps phonetic-guide base text in a saved .docx attachment", async () => {
  const content = await saveAskFile(
    await makeRubyDocx().generateAsync({ type: "uint8array" }),
    "glossary.docx",
    DOCX_MEDIA_TYPE,
  );
  expect(content).toContain("Before 漢字(かんじ) after");
});

it("stops an Ask DOCX over the aggregate expanded-byte budget before rewriting it", async () => {
  const ctx = makeCtx();
  const fixture = makeRubyDocx();
  fixture.file("docProps/custom.xml", "<Properties/>");
  const bytes = await fixture.generateAsync({ type: "uint8array" });
  const zip = await JSZip.loadAsync(bytes);
  const member = zip.file("docProps/custom.xml") as JSZip.JSZipObject & {
    internalStream(type: "uint8array"): JSZip.JSZipStreamHelper<Uint8Array>;
  };
  const emitter = new EventEmitter();
  const pause = jest.fn();
  const stream = Object.assign(emitter, {
    pause,
    resume() {
      // Simulate 20 MiB of expansion in addition to the real main part.
      const chunk = new Uint8Array(1024 * 1024);
      for (let index = 0; index < 20; index++) emitter.emit("data", chunk);
      if (!pause.mock.calls.length) emitter.emit("end");
    },
  }) as unknown as JSZip.JSZipStreamHelper<Uint8Array>;
  const load = jest.spyOn(JSZip, "loadAsync").mockResolvedValueOnce(zip);
  const read = jest.spyOn(member, "internalStream").mockReturnValueOnce(stream);
  const rewrite = jest.spyOn(zip, "generateAsync");

  try {
    await expect(
      saveAskFile(bytes, "glossary.docx", DOCX_MEDIA_TYPE, ctx),
    ).rejects.toMatchObject({
      data: {
        code: "FILE_SIZE_EXCEEDED",
        message: expect.stringContaining("Document is too large to process"),
      },
    });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(rewrite).not.toHaveBeenCalled();
    expect(ctx.runMutation).not.toHaveBeenCalled();
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "internal.s3Cleanup.deleteS3ObjectAction",
      { s3Key: "users/user123/glossary.docx" },
    );
  } finally {
    load.mockRestore();
    read.mockRestore();
    rewrite.mockRestore();
  }
});

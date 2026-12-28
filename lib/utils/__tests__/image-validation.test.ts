import { deflateSync, crc32 as zlibCrc32 } from "node:zlib";
import { validateImageBytes } from "../image-validation";

const makeChunk = (type: string, data: Uint8Array): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcInput = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlibCrc32(crcInput) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crc]);
};

const makeValidPng = (
  idatPayloads: Uint8Array[],
  trailing = Buffer.alloc(0),
): Buffer => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const chunks = [
    sig,
    makeChunk("IHDR", ihdr),
    ...idatPayloads.map((p) => makeChunk("IDAT", p)),
    makeChunk("IEND", Buffer.alloc(0)),
    trailing,
  ];
  return Buffer.concat(chunks);
};

describe("validateImageBytes PNG fast path", () => {
  const compressedPixel = deflateSync(Buffer.from([0, 255, 0, 0]));

  it("validates single-IDAT PNG without calling Buffer.concat and handles non-zero byteOffset views", () => {
    const png = makeValidPng([compressedPixel]);
    const padded = Buffer.concat([
      Buffer.alloc(17, 0xaa),
      png,
      Buffer.alloc(9, 0xbb),
    ]);
    const sliced = padded.subarray(17, 17 + png.length);

    const concatSpy = jest.spyOn(Buffer, "concat");
    try {
      expect(validateImageBytes(sliced, "image/png", 1024 * 1024)).toEqual({
        valid: true,
        mediaType: "image/png",
      });
      expect(concatSpy).not.toHaveBeenCalled();
    } finally {
      concatSpy.mockRestore();
    }
  });

  it("validates multi-IDAT PNGs, rejects corrupt CRC and non-zero trailing data, and allows zero padding", () => {
    const splitAt = Math.floor(compressedPixel.length / 2);
    const multiIdat = makeValidPng([
      compressedPixel.subarray(0, splitAt),
      compressedPixel.subarray(splitAt),
    ]);
    expect(validateImageBytes(multiIdat, "image/png", 1024 * 1024)).toEqual({
      valid: true,
      mediaType: "image/png",
    });

    const zeroPadded = makeValidPng([compressedPixel], Buffer.alloc(8, 0));
    expect(validateImageBytes(zeroPadded, "image/png", 1024 * 1024)).toEqual({
      valid: true,
      mediaType: "image/png",
    });

    const trailingGarbage = makeValidPng(
      [compressedPixel],
      Buffer.from([0, 1]),
    );
    expect(
      validateImageBytes(trailingGarbage, "image/png", 1024 * 1024),
    ).toMatchObject({
      valid: false,
      reason: "unexpected_png_trailing_data",
    });

    const badCrc = Buffer.from(makeValidPng([compressedPixel]));
    badCrc[badCrc.length - 17] ^= 0xff; // flip byte inside IDAT chunk
    expect(validateImageBytes(badCrc, "image/png", 1024 * 1024)).toMatchObject({
      valid: false,
      reason: "invalid_png_IDAT_crc",
    });
  });
});

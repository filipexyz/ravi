/**
 * A minimal WebP file for tests: the RIFF container header the sticker checks look at, a body of the requested size.
 * It is not a decodable image; the checks under test read the header and the size only.
 */
export function tinyWebp(totalBytes = 64): Buffer {
  const size = Math.max(totalBytes, 16);
  const buffer = Buffer.alloc(size, 0x20);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(size - 8, 4);
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8L", 12, "ascii");
  return buffer;
}

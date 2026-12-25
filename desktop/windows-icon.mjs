/** The Windows icon, drawn from the brand's vector logo so that the small sizes stay sharp. */
import fs from 'node:fs';

export const ICON_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const HEADER_BYTES = 6;
const ENTRY_BYTES = 16;
const VIEW_BOX = 512;
const POINTS_PER_INCH = 72;

/** An .ico file with one PNG image for each size. */
export async function createIcon(logo) {
  const { default: sharp } = await import('sharp');
  const source = fs.readFileSync(logo);
  const images = await Promise.all(ICON_SIZES.map((size) => sharp(source, { density: POINTS_PER_INCH * Math.max(1, size / VIEW_BOX) })
    .resize(size, size).ensureAlpha().png().toBuffer()));
  const directory = Buffer.alloc(HEADER_BYTES + ENTRY_BYTES * images.length);
  directory.writeUInt16LE(1, 2); // 1 is an icon, 2 would be a cursor.
  directory.writeUInt16LE(images.length, 4);
  let offset = directory.length;
  images.forEach((bytes, index) => {
    const entry = HEADER_BYTES + ENTRY_BYTES * index;
    directory.writeUInt8(ICON_SIZES[index] % 256, entry); // The format writes 256 as 0.
    directory.writeUInt8(ICON_SIZES[index] % 256, entry + 1);
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(bytes.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += bytes.length;
  });
  return Buffer.concat([directory, ...images]);
}

/** The images of an .ico file; a program that uses the icon holds the same bytes. */
export function iconImages(icon) {
  return Array.from({ length: icon.readUInt16LE(4) }, (_, index) => {
    const entry = HEADER_BYTES + ENTRY_BYTES * index;
    const offset = icon.readUInt32LE(entry + 12);
    return { size: icon.readUInt8(entry) || 256, bytes: icon.subarray(offset, offset + icon.readUInt32LE(entry + 8)) };
  });
}

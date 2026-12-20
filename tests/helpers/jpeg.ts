/** Synthetic JPEG fixtures for tests. No real photos are ever used. */

import type { PhotoClassificationConfig } from "../../src/policy/classification.ts";

export function segment(marker: number, payload: Buffer<ArrayBufferLike>): Buffer<ArrayBufferLike> {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(0xff00 | marker, 0);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

export function exifPayload(orientation: number): Buffer<ArrayBufferLike> {
  const tiff = Buffer.alloc(26);
  tiff.write("II", 0, "latin1");
  tiff.writeUInt16LE(0x2a, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  tiff.writeUInt32LE(0, 22);
  return Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
}

export function xmpPayload(label: string): Buffer<ArrayBufferLike> {
  const xml = `<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Label="${label}"/></rdf:RDF></x:xmpmeta>`;
  return Buffer.concat([Buffer.from("http://ns.adobe.com/xap/1.0/\0", "latin1"), Buffer.from(xml)]);
}

export function jpegFixture(
  options: { orientation?: number; label?: string; width?: number; height?: number; trailing?: boolean } = {},
): Buffer<ArrayBufferLike> {
  const width = options.width ?? 1440;
  const height = options.height ?? 960;
  const parts: Buffer<ArrayBufferLike>[] = [Buffer.from([0xff, 0xd8])];
  parts.push(segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1")));
  if (options.label) parts.push(segment(0xe1, xmpPayload(options.label)));
  if (options.orientation) parts.push(segment(0xe1, exifPayload(options.orientation)));
  parts.push(segment(0xed, Buffer.from("Photoshop 3.0\0 secret iptc", "latin1")));
  parts.push(segment(0xfe, Buffer.from("private comment")));
  const sof = Buffer.alloc(15);
  sof.writeUInt8(8, 0);
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof.writeUInt8(3, 5);
  parts.push(segment(0xc0, sof));
  parts.push(segment(0xda, Buffer.from([3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0])));
  parts.push(Buffer.from([0x12, 0x34, 0x56, 0x78]));
  parts.push(Buffer.from([0xff, 0xd9]));
  if (options.trailing) parts.push(Buffer.from("EMBEDDED-PREVIEW-DATA"));
  return Buffer.concat(parts);
}

export const testClassification: PhotoClassificationConfig = {
  forbidden: { filename: ["Rot", "Red"], lightroomLabel: ["Red", "Rot"] },
  anonymous: { filename: ["Gelb", "Yellow"], lightroomLabel: ["Yellow", "Gelb"] },
};

/**
 * Dependency-free JPEG segment inspection and sanitizing.
 *
 * The sanitizer rebuilds the file from an allowlist of structural segments
 * (JFIF APP0, ICC colour APP2, Adobe APP14, DQT/SOF/DHT/DRI/SOS) and drops
 * everything else: EXIF, XMP, IPTC/Photoshop (APP13), comments, other APPn
 * and any trailing data after EOI (which can contain embedded previews).
 *
 * If the EXIF orientation is not 1, a minimal EXIF segment containing only
 * the orientation tag is re-inserted, because dropping it would display the
 * photo rotated. Everything else from EXIF stays out.
 */

export interface JpegInfo {
  width: number | null;
  height: number | null;
  orientation: number;
  xmpLabels: string[];
  hadExif: boolean;
  hadXmp: boolean;
  hadIptc: boolean;
  hadComment: boolean;
}

interface Segment {
  marker: number;
  start: number;
  /** End offset (exclusive) of the segment including marker and length. */
  end: number;
  payload: Buffer<ArrayBufferLike>;
}

function readSegments(data: Buffer<ArrayBufferLike>): { segments: Segment[]; sosPayloadEnd: number; eoiEnd: number } | null {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  const segments: Segment[] = [];
  let pos = 2;
  while (pos + 1 < data.length) {
    if (data[pos] !== 0xff) return null;
    let markerPos = pos;
    while (data[pos + 1] === 0xff) pos++;
    const marker = data[pos + 1] as number;
    pos += 2;
    if (marker === 0xd9) return { segments, sosPayloadEnd: pos, eoiEnd: pos };
    if (marker >= 0xd0 && marker <= 0xd7) continue;
    if (pos + 2 > data.length) return null;
    const length = data.readUInt16BE(pos);
    if (length < 2 || pos + length > data.length) return null;
    const payload = data.subarray(pos + 2, pos + length);
    segments.push({ marker, start: markerPos, end: pos + length, payload });
    pos += length;
    if (marker === 0xda) {
      // Entropy-coded data follows; find the terminating EOI.
      let scan = pos;
      while (scan + 1 < data.length) {
        if (data[scan] === 0xff && data[scan + 1] === 0xd9) {
          return { segments, sosPayloadEnd: pos, eoiEnd: scan + 2 };
        }
        scan++;
      }
      return null;
    }
  }
  return null;
}

function parseOrientation(exifPayload: Buffer): number {
  // payload starts with "Exif\0\0"
  const tiff = exifPayload.subarray(6);
  if (tiff.length < 8) return 1;
  const byteOrder = tiff.subarray(0, 2).toString("latin1");
  const le = byteOrder === "II";
  if (!le && byteOrder !== "MM") return 1;
  const u16 = (offset: number): number => (le ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
  const u32 = (offset: number): number => (le ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));
  if (u16(2) !== 0x2a) return 1;
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return 1;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.length) break;
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function parseXmpLabels(xmp: string): string[] {
  const labels: string[] = [];
  for (const match of xmp.matchAll(/xmp:Label\s*=\s*["']([^"']*)["']/g)) {
    if (match[1]) labels.push(match[1]);
  }
  for (const match of xmp.matchAll(/<xmp:Label>([^<]*)<\/xmp:Label>/g)) {
    if (match[1]) labels.push(match[1]);
  }
  return labels;
}

export function inspectJpeg(data: Buffer<ArrayBufferLike>): JpegInfo {
  const info: JpegInfo = {
    width: null, height: null, orientation: 1, xmpLabels: [],
    hadExif: false, hadXmp: false, hadIptc: false, hadComment: false,
  };
  const parsed = readSegments(data);
  if (!parsed) return info;
  for (const segment of parsed.segments) {
    if (segment.marker === 0xe1) {
      const payload = segment.payload;
      if (payload.subarray(0, 6).toString("latin1") === "Exif\0\0") {
        info.hadExif = true;
        info.orientation = parseOrientation(payload);
      } else if (payload.subarray(0, 29).toString("latin1").startsWith("http://ns.adobe.com/xap/1.0/")) {
        info.hadXmp = true;
        const xml = payload.subarray(29).toString("utf8");
        info.xmpLabels.push(...parseXmpLabels(xml));
      }
    } else if (segment.marker === 0xed) {
      info.hadIptc = true;
    } else if (segment.marker === 0xfe) {
      info.hadComment = true;
    } else if (segment.marker >= 0xc0 && segment.marker <= 0xcf && segment.marker !== 0xc4 && segment.marker !== 0xc8 && segment.marker !== 0xcc) {
      if (segment.payload.length >= 5) {
        info.height = segment.payload.readUInt16BE(1);
        info.width = segment.payload.readUInt16BE(3);
      }
    }
  }
  return info;
}

function minimalOrientationExif(orientation: number): Buffer<ArrayBufferLike> {
  const tiff = Buffer.alloc(26);
  tiff.write("II", 0, "latin1");
  tiff.writeUInt16LE(0x2a, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8); // one IFD entry
  tiff.writeUInt16LE(0x0112, 10); // orientation
  tiff.writeUInt16LE(3, 12); // SHORT
  tiff.writeUInt32LE(1, 14); // count
  tiff.writeUInt16LE(orientation, 18);
  tiff.writeUInt32LE(0, 22); // no next IFD
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const header = Buffer.alloc(4);
  header.writeUInt16BE(0xffe1, 0);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

export interface SanitizeResult {
  data: Buffer<ArrayBufferLike>;
  info: JpegInfo;
  removed: string[];
}

/**
 * Rebuild the JPEG from allowlisted segments. Throws on malformed input;
 * callers must treat that as `unknown` and hold the asset.
 */
export function sanitizeJpeg(data: Buffer<ArrayBufferLike>): SanitizeResult {
  const parsed = readSegments(data);
  if (!parsed) throw new Error("malformed JPEG");
  const info = inspectJpeg(data);
  const removed: string[] = [];
  const kept: Buffer[] = [Buffer.from([0xff, 0xd8])];

  let orientationInserted = false;
  let scanCopied = false;
  for (const segment of parsed.segments) {
    const { marker, payload } = segment;
    if (marker === 0xe0) {
      if (payload.subarray(0, 5).toString("latin1") === "JFIF\0") {
        kept.push(data.subarray(segment.start, segment.end));
      } else {
        removed.push("app0-non-jfif");
      }
    } else if (marker === 0xe1) {
      removed.push(payload.subarray(0, 6).toString("latin1") === "Exif\0\0" ? "exif" : "app1");
    } else if (marker === 0xe2) {
      if (payload.subarray(0, 12).toString("latin1") === "ICC_PROFILE\0") {
        kept.push(data.subarray(segment.start, segment.end));
      } else {
        removed.push("app2-non-icc");
      }
    } else if (marker === 0xee) {
      if (payload.subarray(0, 5).toString("latin1") === "Adobe") {
        kept.push(data.subarray(segment.start, segment.end));
      } else {
        removed.push("app14-non-adobe");
      }
    } else if (marker >= 0xe0 && marker <= 0xef) {
      removed.push(`app${marker - 0xe0}`);
    } else if (marker === 0xfe) {
      removed.push("comment");
    } else if (marker === 0xda) {
      // Preserve orientation before the scan data if it matters.
      if (info.orientation !== 1 && !orientationInserted) {
        kept.push(minimalOrientationExif(info.orientation));
        orientationInserted = true;
      }
      kept.push(data.subarray(segment.start, parsed.eoiEnd));
      scanCopied = true;
      break;
    } else {
      kept.push(data.subarray(segment.start, segment.end));
    }
  }
  if (!scanCopied) kept.push(Buffer.from([0xff, 0xd9]));
  return { data: Buffer.concat(kept), info, removed };
}

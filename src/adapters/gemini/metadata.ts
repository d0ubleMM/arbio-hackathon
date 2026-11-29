/**
 * Photo metadata that must not reach the model provider. A guest's phone writes the GPS position, the
 * device, the capture time, serial numbers, sometimes the owner's name and a thumbnail of the uncropped
 * original into a photo; none of it helps to judge a stain, and all of it is personal data (security.ts,
 * rule 1).
 *
 * Every stripper here rebuilds the file from an allow-list: only the parts a decoder needs are copied
 * (the picture, its colour description and, as one freshly written field, the orientation, so that the
 * model sees the picture upright and its boxes match what the case view shows). Everything else is left
 * out, known or not: EXIF with GPS, device, time and thumbnail, XMP, IPTC, comments, vendor blocks, text
 * chunks and whatever follows the end of the picture (secondary pictures such as gain maps carry their
 * own metadata).
 *
 * They fail closed. A file that cannot be followed to the end of its structure gives undefined, and the
 * caller must not send it: passing an unread remainder on is how a location gets out.
 *
 * Formats: JPEG, PNG and WebP (still pictures). HEIC and HEIF have no stripper here; they are re-encoded
 * to JPEG first (transcode.ts) and then pass through the JPEG stripper like any other picture.
 */

export interface StripOptions {
  /**
   * Default true: an EXIF orientation of 2..8 is written back as the only EXIF field. False for a picture
   * whose pixels are already upright (the output of a converter that applied the rotation itself).
   */
  keepOrientation?: boolean
}

const STRIPPERS: Record<string, (bytes: Uint8Array, options?: StripOptions) => Uint8Array | undefined> = {
  'image/jpeg': stripJpegMetadata,
  'image/png': stripPngMetadata,
  'image/webp': stripWebpMetadata,
}

/** True for the image types that stripImageMetadata can clean. `mime` is a lower-case base type. */
export function hasStripper(mime: string): boolean {
  return Object.hasOwn(STRIPPERS, mime)
}

/**
 * The picture without metadata, or undefined if the type has no stripper or the bytes are not a readable
 * file of that type. Undefined means: do not send, store for others or forward these bytes as they are.
 */
export function stripImageMetadata(bytes: Uint8Array, mime: string, options?: StripOptions): Uint8Array | undefined {
  const strip = Object.hasOwn(STRIPPERS, mime) ? STRIPPERS[mime] : undefined
  return strip?.(bytes, options)
}

// ---------------------------------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------------------------------

const SOI = 0xd8
const EOI = 0xd9
const SOS = 0xda
const APP0 = 0xe0
const APP1 = 0xe1
const APP2 = 0xe2
const APP14 = 0xee

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]
const JFIF_HEADER = [0x4a, 0x46, 0x49, 0x46, 0x00]
const ICC_HEADER = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00]
const ADOBE_HEADER = [0x41, 0x64, 0x6f, 0x62, 0x65]
/** Version, density unit and densities of JFIF: what precedes the thumbnail size. */
const JFIF_FIXED_BYTES = 12
/** "Adobe", version, two flag words and the colour transform. */
const ADOBE_BYTES = 12

const EOI_BYTES = new Uint8Array([0xff, EOI])

/**
 * Walks the whole marker structure: header segments, every scan with its entropy-coded data, and the
 * segments between scans. Kept: quantisation and Huffman tables, frame and scan headers, restart
 * intervals, the picture data, JFIF without its thumbnail, the ICC colour profile, Adobe's colour
 * transform and the orientation. Left out: every other APPn segment, comments and reserved markers.
 * Undefined for anything that is not a JPEG with a frame and a scan, or whose structure breaks off (a
 * byte that is not a marker where one is due, a segment that runs past the end).
 */
export function stripJpegMetadata(bytes: Uint8Array, options: StripOptions = {}): Uint8Array | undefined {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== SOI) return undefined
  const kept: Uint8Array[] = [bytes.subarray(0, 2)]
  let position = 2
  let sawFrame = false
  let sawScan = false
  let sawExif = false
  while (position < bytes.byteLength) {
    if (bytes[position] !== 0xff) return undefined
    const marker = bytes[position + 1]
    if (marker === undefined) return undefined
    // Fill bytes before a marker.
    if (marker === 0xff) {
      position += 1
      continue
    }
    if (marker === EOI) return sawScan ? concat([...kept, EOI_BYTES]) : undefined
    // A second start of image, or a stuffed zero outside a scan: not a structure this reader follows.
    if (marker === SOI || marker === 0x00) return undefined
    // Markers without a length (TEM, restart) have no place between segments; they carry nothing.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      position += 2
      continue
    }
    const high = bytes[position + 2]
    const low = bytes[position + 3]
    if (high === undefined || low === undefined) return undefined
    const length = (high << 8) | low
    const end = position + 2 + length
    if (length < 2 || end > bytes.byteLength) return undefined
    const segment = bytes.subarray(position, end)
    if (marker === SOS) {
      if (!sawFrame) return undefined
      sawScan = true
      const scan = endOfScan(bytes, end)
      kept.push(segment, bytes.subarray(end, scan.dataEnd))
      position = scan.next
      continue
    }
    if (isFrameHeader(marker)) sawFrame = true
    if (marker === APP1 && startsWith(segment.subarray(4), EXIF_HEADER)) {
      // Only the first EXIF block counts, and only its orientation, written anew.
      const orientation = sawExif || options.keepOrientation === false ? undefined : readOrientation(segment.subarray(4 + EXIF_HEADER.length))
      sawExif = true
      if (orientation !== undefined) kept.push(jpegSegment(APP1, [...EXIF_HEADER, ...orientationTiff(orientation)]))
    } else {
      const keptSegment = filterJpegSegment(marker, segment)
      if (keptSegment !== undefined) kept.push(keptSegment)
    }
    position = end
  }
  // The data ended inside or right after a scan: a cut-off picture. Everything kept is picture data.
  return sawScan ? concat([...kept, EOI_BYTES]) : undefined
}

/** SOF0..SOF15 without the three codes in that range that are tables or reserved. */
function isFrameHeader(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
}

/** Width and height from the frame header of a JPEG, as stored (before any orientation is applied). */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  for (let at = 2; at + 9 < bytes.byteLength; ) {
    const marker = bytes[at + 1] ?? 0
    if (bytes[at] !== 0xff) return undefined
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0)
    if (isFrameHeader(marker)) {
      return { height: ((bytes[at + 5] ?? 0) << 8) | (bytes[at + 6] ?? 0), width: ((bytes[at + 7] ?? 0) << 8) | (bytes[at + 8] ?? 0) }
    }
    at += 2 + length
  }
  return undefined
}

/** The segment as it should be sent, or undefined to leave it out. `segment` starts with 0xFF and the marker. */
function filterJpegSegment(marker: number, segment: Uint8Array): Uint8Array | undefined {
  const payload = segment.subarray(4)
  if (marker === APP0) {
    // JFIF may carry an uncompressed thumbnail after its fixed part: the fixed part is kept, with no thumbnail.
    if (!startsWith(payload, JFIF_HEADER) || payload.byteLength < JFIF_FIXED_BYTES) return undefined
    return jpegSegment(APP0, [...payload.subarray(0, JFIF_FIXED_BYTES), 0, 0])
  }
  if (marker === APP2) return startsWith(payload, ICC_HEADER) ? segment : undefined
  if (marker === APP14) {
    if (!startsWith(payload, ADOBE_HEADER) || payload.byteLength < ADOBE_BYTES) return undefined
    return jpegSegment(APP14, [...payload.subarray(0, ADOBE_BYTES)])
  }
  // Frame headers and Huffman or arithmetic tables (0xC0..0xCF without the reserved 0xC8), quantisation
  // tables, number of lines, restart interval, hierarchical markers. Nothing else is needed to decode.
  if ((marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8) || (marker >= 0xdb && marker <= 0xdf)) return segment
  return undefined
}

function jpegSegment(marker: number, payload: number[]): Uint8Array {
  const length = payload.length + 2
  return new Uint8Array([0xff, marker, length >> 8, length & 0xff, ...payload])
}

/**
 * Entropy-coded data runs until the first marker that is neither a stuffed zero nor a restart marker.
 * dataEnd: where the data ends; next: where reading goes on (the marker, or the end of the file).
 */
function endOfScan(bytes: Uint8Array, start: number): { dataEnd: number; next: number } {
  let index = start
  for (;;) {
    index = bytes.indexOf(0xff, index)
    if (index === -1) return { dataEnd: bytes.byteLength, next: bytes.byteLength }
    const marker = bytes[index + 1]
    // A lone 0xFF as the last byte: the file was cut off there.
    if (marker === undefined) return { dataEnd: index, next: bytes.byteLength }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) index += 2
    else if (marker === 0xff) index += 1
    else return { dataEnd: index, next: index }
  }
}

// ---------------------------------------------------------------------------------------------------
// EXIF orientation: the one field that is read, and written back as a block of its own
// ---------------------------------------------------------------------------------------------------

const TAG_ORIENTATION = 0x0112
const TYPE_SHORT = 3

/**
 * The orientation from the first directory of a TIFF block, if it says that the picture has to be turned
 * or mirrored (2..8). Undefined for upright pictures and for a block that cannot be read.
 */
export function readOrientation(tiffBytes: Uint8Array): number | undefined {
  const tiff = new DataView(tiffBytes.buffer, tiffBytes.byteOffset, tiffBytes.byteLength)
  if (tiff.byteLength < 8) return undefined
  const order = tiff.getUint16(0)
  if (order !== 0x4949 && order !== 0x4d4d) return undefined
  const little = order === 0x4949
  if (tiff.getUint16(2, little) !== 42) return undefined
  const ifd = tiff.getUint32(4, little)
  if (ifd + 2 > tiff.byteLength) return undefined
  const count = tiff.getUint16(ifd, little)
  if (ifd + 2 + count * 12 > tiff.byteLength) return undefined
  for (let entry = ifd + 2; entry < ifd + 2 + count * 12; entry += 12) {
    if (tiff.getUint16(entry, little) !== TAG_ORIENTATION) continue
    if (tiff.getUint16(entry + 2, little) !== TYPE_SHORT || tiff.getUint32(entry + 4, little) !== 1) return undefined
    const value = tiff.getUint16(entry + 8, little)
    return value >= 2 && value <= 8 ? value : undefined
  }
  return undefined
}

/** A complete little-endian TIFF block with one directory and one field: the orientation. */
function orientationTiff(orientation: number): number[] {
  return [
    ...[0x49, 0x49, 0x2a, 0x00], // "II", 42
    ...[0x08, 0x00, 0x00, 0x00], // the directory follows at once
    ...[0x01, 0x00], // one field
    ...[0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, orientation, 0x00, 0x00, 0x00],
    ...[0x00, 0x00, 0x00, 0x00], // no further directory (no thumbnail)
  ]
}

/** EXIF in PNG and WebP is the bare TIFF block; some writers put the JPEG prefix "Exif\0\0" in front. */
function orientationOfExifChunk(payload: Uint8Array): number | undefined {
  return readOrientation(startsWith(payload, EXIF_HEADER) ? payload.subarray(EXIF_HEADER.length) : payload)
}

// ---------------------------------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
/**
 * Chunks a decoder needs: header, palette, picture data, transparency, the colour description and the
 * pixel density, and the three chunks of an animated PNG. Text chunks (tEXt, zTXt, iTXt, where XMP
 * lives), eXIf, the modification time and every chunk not listed here are left out.
 */
const PNG_KEPT = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'cICP', 'mDCV', 'cLLI', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT'])
const PNG_HEADER_BYTES = 13

/** Undefined for anything that is not a PNG with a header, picture data and an end chunk, all within the file. */
export function stripPngMetadata(bytes: Uint8Array, options: StripOptions = {}): Uint8Array | undefined {
  if (!startsWith(bytes, PNG_SIGNATURE)) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kept: Uint8Array[] = []
  let orientation: number | undefined
  let sawData = false
  let position = PNG_SIGNATURE.length
  // Length (4), type (4), data, CRC (4).
  while (position + 12 <= bytes.byteLength) {
    const length = view.getUint32(position)
    const end = position + 12 + length
    if (end > bytes.byteLength) return undefined
    const type = fourCc(bytes, position + 4)
    const first = position === PNG_SIGNATURE.length
    if (first !== (type === 'IHDR') || (first && length !== PNG_HEADER_BYTES)) return undefined
    if (type === 'IDAT') sawData = true
    if (type === 'eXIf') orientation ??= orientationOfExifChunk(bytes.subarray(position + 8, position + 8 + length))
    if (PNG_KEPT.has(type)) kept.push(bytes.subarray(position, end))
    if (type === 'IEND') {
      const [header, ...rest] = kept
      if (header === undefined || !sawData) return undefined
      const exif = orientation === undefined || options.keepOrientation === false ? [] : [pngChunk('eXIf', orientationTiff(orientation))]
      // Whatever follows the end chunk is not part of the picture and is left out.
      return concat([bytes.subarray(0, PNG_SIGNATURE.length), header, ...exif, ...rest])
    }
    position = end
  }
  return undefined
}

function pngChunk(type: string, data: number[]): Uint8Array {
  const chunk = new Uint8Array(12 + data.length)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, data.length)
  for (let index = 0; index < 4; index += 1) chunk[4 + index] = type.charCodeAt(index)
  chunk.set(data, 8)
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)))
  return chunk
}

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

// ---------------------------------------------------------------------------------------------------
// WebP
// ---------------------------------------------------------------------------------------------------

/** Picture data (lossy, lossless), the extended header, the alpha plane and the colour profile. */
const WEBP_KEPT = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ICCP'])
/** Flag bits of the extended header. */
const WEBP_FLAG_ANIMATION = 0x02
const WEBP_FLAG_XMP = 0x04
const WEBP_FLAG_EXIF = 0x08
const WEBP_EXTENDED_BYTES = 10

/**
 * Still pictures only. EXIF, XMP and unknown chunks are left out and the flags of the extended header are
 * corrected. Undefined for anything that is not a complete WebP file with picture data, and for an animated
 * one: its frames are containers of their own, and no guest photo is animated.
 */
export function stripWebpMetadata(bytes: Uint8Array, options: StripOptions = {}): Uint8Array | undefined {
  if (bytes.byteLength < 12 || fourCc(bytes, 0) !== 'RIFF' || fourCc(bytes, 8) !== 'WEBP') return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const limit = 8 + view.getUint32(4, true)
  if (limit > bytes.byteLength) return undefined
  const kept: Uint8Array[] = []
  let orientation: number | undefined
  let extended: Uint8Array | undefined
  let sawData = false
  let position = 12
  // Type (4), length (4, little-endian), data, one padding byte after an odd length.
  while (position + 8 <= limit) {
    const type = fourCc(bytes, position)
    const length = view.getUint32(position + 4, true)
    const dataEnd = position + 8 + length
    if (dataEnd > limit) return undefined
    const data = bytes.subarray(position + 8, dataEnd)
    if (type === 'ANIM' || type === 'ANMF') return undefined
    if (type === 'VP8 ' || type === 'VP8L') sawData = true
    if (type === 'EXIF') orientation ??= orientationOfExifChunk(data)
    if (type === 'VP8X') {
      if (extended !== undefined || length !== WEBP_EXTENDED_BYTES || position !== 12) return undefined
      extended = new Uint8Array(data)
      if (((extended[0] ?? 0) & WEBP_FLAG_ANIMATION) !== 0) return undefined
    } else if (WEBP_KEPT.has(type)) {
      kept.push(riffChunk(type, data))
    }
    position = dataEnd + (length % 2)
  }
  if (!sawData) return undefined
  if (extended !== undefined) {
    // EXIF is only announced, and only possible, in the extended format. The header leads the file.
    const exif = options.keepOrientation === false || orientation === undefined ? undefined : riffChunk('EXIF', new Uint8Array(orientationTiff(orientation)))
    extended[0] = ((extended[0] ?? 0) & ~(WEBP_FLAG_EXIF | WEBP_FLAG_XMP)) | (exif === undefined ? 0 : WEBP_FLAG_EXIF)
    kept.unshift(riffChunk('VP8X', extended))
    if (exif !== undefined) kept.push(exif)
  }
  const body = concat(kept)
  const header = new Uint8Array(12)
  header.set([0x52, 0x49, 0x46, 0x46], 0)
  new DataView(header.buffer).setUint32(4, 4 + body.byteLength, true)
  header.set([0x57, 0x45, 0x42, 0x50], 8)
  return concat([header, body])
}

/** A chunk with its header and the padding byte after an odd length. */
function riffChunk(type: string, data: Uint8Array): Uint8Array {
  const head = new Uint8Array(8)
  for (let index = 0; index < 4; index += 1) head[index] = type.charCodeAt(index)
  new DataView(head.buffer).setUint32(4, data.byteLength, true)
  return data.byteLength % 2 === 0 ? concat([head, data]) : concat([head, data, new Uint8Array(1)])
}

// ---------------------------------------------------------------------------------------------------

function fourCc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0)
}

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  return prefix.every((value, index) => bytes[index] === value)
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

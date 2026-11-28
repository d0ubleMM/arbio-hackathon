/**
 * Photo metadata that must not reach the model provider. A guest's phone writes the GPS position, the
 * camera's serial numbers and sometimes the owner's name into every JPEG; none of it helps to judge a
 * stain, and all of it is personal data (security.ts, rule 1).
 *
 * What is removed: the GPS block of EXIF, identifying EXIF fields (owner, author, serial numbers, unique
 * id, maker note, free-text comments), XMP, IPTC/Photoshop, comment segments, unknown APPn segments, and
 * everything after the end of the main picture (multi-picture secondaries such as gain maps carry their
 * own metadata). What is kept: the picture, JFIF, the ICC colour profile, Adobe colour info and the rest
 * of EXIF, in particular the orientation, so that the model sees the picture upright and its boxes match
 * what the case view shows.
 *
 * Input that is not a JPEG is returned as it is. An EXIF block that cannot be read safely is dropped
 * whole: losing the orientation is better than passing a location on.
 */

const SOI = 0xd8
const EOI = 0xd9
const SOS = 0xda
const APP0 = 0xe0
const APP1 = 0xe1
const APP2 = 0xe2
const APP14 = 0xee

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]
const ICC_HEADER = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00]

const TAG_EXIF_IFD = 0x8769
const TAG_GPS_IFD = 0x8825
/** Fields whose values are blanked wherever they appear in IFD0 or the Exif IFD. */
const IDENTIFYING_TAGS = new Set([
  0x010e, // ImageDescription
  0x013b, // Artist
  0x8298, // Copyright
  0x9286, // UserComment
  0x927c, // MakerNote
  0x9c9b, // XPTitle
  0x9c9c, // XPComment
  0x9c9d, // XPAuthor
  0x9c9e, // XPKeywords
  0x9c9f, // XPSubject
  0xa420, // ImageUniqueID
  0xa430, // CameraOwnerName
  0xa431, // BodySerialNumber
  0xa435, // LensSerialNumber
])

/** Byte size of one value per TIFF field type; undefined for a type this reader does not know. */
const TYPE_SIZES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 }

class UnreadableExif extends Error {}

export function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== SOI) return bytes
  const kept: Uint8Array[] = [bytes.subarray(0, 2)]
  let position = 2
  while (position < bytes.byteLength) {
    if (bytes[position] !== 0xff) break
    const marker = bytes[position + 1]
    if (marker === undefined) break
    // Fill bytes before a marker.
    if (marker === 0xff) {
      position += 1
      continue
    }
    if (marker === EOI) {
      kept.push(bytes.subarray(position, position + 2))
      return concat(kept)
    }
    if (marker === SOS) {
      kept.push(bytes.subarray(position, endOfPicture(bytes, position)))
      return concat(kept)
    }
    const high = bytes[position + 2]
    const low = bytes[position + 3]
    if (high === undefined || low === undefined) break
    const end = position + 2 + ((high << 8) | low)
    if (end > bytes.byteLength || end < position + 4) break
    const keptSegment = filterSegment(marker, bytes.subarray(position, end))
    if (keptSegment !== undefined) kept.push(keptSegment)
    position = end
  }
  // A header this reader cannot follow: what was read is cleaned, the rest is passed as it is (it is
  // entropy-coded data or garbage that the provider will refuse to decode either way).
  kept.push(bytes.subarray(position))
  return concat(kept)
}

/** The segment as it should be sent, or undefined to drop it. `segment` starts with 0xFF and the marker. */
function filterSegment(marker: number, segment: Uint8Array): Uint8Array | undefined {
  const payload = segment.subarray(4)
  if (marker === APP1) return startsWith(payload, EXIF_HEADER) ? sanitizeExifSegment(segment) : undefined
  if (marker === APP2) return startsWith(payload, ICC_HEADER) ? segment : undefined
  if (marker === APP0 || marker === APP14) return segment
  // Other application segments (IPTC, vendor data) and comments go; tables and frame headers stay.
  if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) return undefined
  return segment
}

/** From the start of the scan to the first end-of-image marker, inclusive; to the end if there is none. */
function endOfPicture(bytes: Uint8Array, scanStart: number): number {
  for (let index = scanStart + 2; index + 1 < bytes.byteLength; index += 1) {
    if (bytes[index] === 0xff && bytes[index + 1] === EOI) return index + 2
  }
  return bytes.byteLength
}

function sanitizeExifSegment(segment: Uint8Array): Uint8Array | undefined {
  const copy = new Uint8Array(segment)
  const tiffStart = 4 + EXIF_HEADER.length
  const tiff = new DataView(copy.buffer, copy.byteOffset + tiffStart, copy.byteLength - tiffStart)
  try {
    sanitizeTiff(tiff)
    return copy
  } catch (error) {
    if (error instanceof UnreadableExif || error instanceof RangeError) return undefined
    throw error
  }
}

function sanitizeTiff(tiff: DataView): void {
  if (tiff.byteLength < 8) throw new UnreadableExif()
  const order = tiff.getUint16(0)
  if (order !== 0x4949 && order !== 0x4d4d) throw new UnreadableExif()
  const little = order === 0x4949
  if (tiff.getUint16(2, little) !== 42) throw new UnreadableExif()
  const ifd0 = tiff.getUint32(4, little)
  for (const entry of entriesOf(tiff, ifd0, little)) {
    const tag = tiff.getUint16(entry, little)
    if (tag === TAG_GPS_IFD) clearIfd(tiff, tiff.getUint32(entry + 8, little), little)
    else if (tag === TAG_EXIF_IFD) blankIdentifying(tiff, tiff.getUint32(entry + 8, little), little)
    else if (IDENTIFYING_TAGS.has(tag)) blankValue(tiff, entry, little)
  }
}

/** Offsets of the 12-byte entries of the IFD at `offset`; throws if the IFD does not fit. */
function entriesOf(tiff: DataView, offset: number, little: boolean): number[] {
  if (offset + 2 > tiff.byteLength) throw new UnreadableExif()
  const count = tiff.getUint16(offset, little)
  if (offset + 2 + count * 12 > tiff.byteLength) throw new UnreadableExif()
  return Array.from({ length: count }, (_, index) => offset + 2 + index * 12)
}

function blankIdentifying(tiff: DataView, offset: number, little: boolean): void {
  for (const entry of entriesOf(tiff, offset, little)) {
    if (IDENTIFYING_TAGS.has(tiff.getUint16(entry, little))) blankValue(tiff, entry, little)
  }
}

/** Zeroes every value of the IFD and leaves it with no entries: a valid, empty GPS block. */
function clearIfd(tiff: DataView, offset: number, little: boolean): void {
  const entries = entriesOf(tiff, offset, little)
  for (const entry of entries) {
    blankValue(tiff, entry, little)
    for (let index = 0; index < 12; index += 1) tiff.setUint8(entry + index, 0)
  }
  tiff.setUint16(offset, 0, little)
}

/** Zeroes the value of one entry, whether it sits inside the entry or elsewhere in the block. */
function blankValue(tiff: DataView, entry: number, little: boolean): void {
  const size = TYPE_SIZES[tiff.getUint16(entry + 2, little)]
  if (size === undefined) throw new UnreadableExif()
  const length = size * tiff.getUint32(entry + 4, little)
  const start = length <= 4 ? entry + 8 : tiff.getUint32(entry + 8, little)
  const end = length <= 4 ? entry + 12 : start + length
  if (end > tiff.byteLength) throw new UnreadableExif()
  for (let index = start; index < end; index += 1) tiff.setUint8(index, 0)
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

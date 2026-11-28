import { createFfmpegTranscoder } from '../../../adapters/gemini/transcode'

/**
 * Photos are stored without the data a camera writes next to the picture: position, device, capture time,
 * owner name, embedded thumbnail, comments. Everyone who later reads the stored file (the back office, the
 * craftsman on the job card, a model provider) gets the picture and nothing about where and with what it
 * was taken.
 *
 * - JPEG: only the picture, JFIF, the colour profile and Adobe colour info stay. EXIF is replaced by a block
 *   that holds the orientation alone, so that a phone photo is still shown upright.
 * - PNG: text, EXIF and time chunks go.
 * - WebP: the EXIF and XMP chunks go.
 * - HEIC/HEIF cannot be cleaned without decoding and are returned as they are (see cleanable()).
 *
 * A file this reader cannot follow is returned unchanged from the point where it stops: that is entropy-coded
 * data or garbage no viewer decodes.
 */

const CLEANABLE = new Set(['image/jpeg', 'image/png', 'image/webp'])

/** Whether withoutPhotoMetadata removes the metadata of this type. */
export function cleanable(mime: string): boolean {
  return CLEANABLE.has(mime)
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  return bytes.byteLength >= offset + signature.length && signature.every((value, index) => bytes[offset + index] === value)
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length))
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
const COM = 0xfe
const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]
const ICC_HEADER = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00]
const TAG_ORIENTATION = 0x0112
const MAX_IFD_ENTRIES = 512

/** The EXIF orientation (2 to 8) of an APP1 payload, or undefined if there is none or it cannot be read. */
function orientationOf(payload: Uint8Array): number | undefined {
  try {
    const tiff = new DataView(payload.buffer, payload.byteOffset + EXIF_HEADER.length, payload.byteLength - EXIF_HEADER.length)
    const order = tiff.getUint16(0)
    if (order !== 0x4949 && order !== 0x4d4d) return undefined
    const little = order === 0x4949
    if (tiff.getUint16(2, little) !== 42) return undefined
    const ifd = tiff.getUint32(4, little)
    const count = Math.min(tiff.getUint16(ifd, little), MAX_IFD_ENTRIES)
    for (let index = 0; index < count; index += 1) {
      const entry = ifd + 2 + index * 12
      if (tiff.getUint16(entry, little) !== TAG_ORIENTATION) continue
      const value = tiff.getUint16(entry + 8, little)
      return tiff.getUint16(entry + 2, little) === 3 && value >= 2 && value <= 8 ? value : undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

/** An APP1 segment whose EXIF holds one field: the orientation. */
function orientationSegment(orientation: number): Uint8Array {
  const tiff = [0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]
  const length = 2 + EXIF_HEADER.length + tiff.length
  return new Uint8Array([0xff, APP1, length >> 8, length & 0xff, ...EXIF_HEADER, ...tiff])
}

function keptJpegSegment(marker: number, segment: Uint8Array): Uint8Array | undefined {
  const payload = segment.subarray(4)
  if (marker === APP1) {
    const orientation = startsWith(payload, EXIF_HEADER) ? orientationOf(payload) : undefined
    return orientation === undefined ? undefined : orientationSegment(orientation)
  }
  if (marker === APP2) return startsWith(payload, ICC_HEADER) ? segment : undefined
  if (marker === APP0 || marker === APP14) return segment
  // Other application segments (XMP, IPTC, vendor data, content credentials) and comments go.
  if ((marker >= 0xe0 && marker <= 0xef) || marker === COM) return undefined
  return segment
}

/** From the start of the scan to the first end-of-image marker, inclusive; to the end if there is none. */
function endOfPicture(bytes: Uint8Array, scanStart: number): number {
  for (let index = scanStart + 2; index + 1 < bytes.byteLength; index += 1) {
    if (bytes[index] === 0xff && bytes[index + 1] === EOI) return index + 2
  }
  return bytes.byteLength
}

function cleanJpeg(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== SOI) return bytes
  const kept: Uint8Array[] = [bytes.subarray(0, 2)]
  let position = 2
  while (position < bytes.byteLength) {
    if (bytes[position] !== 0xff) break
    const marker = bytes[position + 1]
    if (marker === undefined) break
    if (marker === 0xff) {
      position += 1
      continue
    }
    if (marker === EOI) return concat([...kept, bytes.subarray(position, position + 2)])
    // Everything after the end of the main picture goes (secondary pictures carry their own metadata).
    if (marker === SOS) return concat([...kept, bytes.subarray(position, endOfPicture(bytes, position))])
    const high = bytes[position + 2]
    const low = bytes[position + 3]
    if (high === undefined || low === undefined) break
    const end = position + 2 + ((high << 8) | low)
    if (end > bytes.byteLength || end < position + 4) break
    const segment = keptJpegSegment(marker, bytes.subarray(position, end))
    if (segment !== undefined) kept.push(segment)
    position = end
  }
  return concat([...kept, bytes.subarray(position)])
}

// ---------------------------------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_DROPPED = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME'])

function cleanPng(bytes: Uint8Array): Uint8Array {
  if (!startsWith(bytes, PNG_SIGNATURE)) return bytes
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kept: Uint8Array[] = [bytes.subarray(0, 8)]
  let position = 8
  while (position + 12 <= bytes.byteLength) {
    const end = position + 12 + view.getUint32(position)
    if (end > bytes.byteLength) break
    const type = ascii(bytes, position + 4, 4)
    if (!PNG_DROPPED.has(type)) kept.push(bytes.subarray(position, end))
    position = end
    // Nothing after the end chunk belongs to the picture.
    if (type === 'IEND') return concat(kept)
  }
  return concat([...kept, bytes.subarray(position)])
}

// ---------------------------------------------------------------------------------------------------
// WebP
// ---------------------------------------------------------------------------------------------------

const WEBP_DROPPED = new Set(['EXIF', 'XMP '])
const VP8X_EXIF_AND_XMP = 0x08 | 0x04

function cleanWebp(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 12 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return bytes
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kept: Uint8Array[] = []
  let position = 12
  while (position + 8 <= bytes.byteLength) {
    const size = view.getUint32(position + 4, true)
    const end = position + 8 + size + (size % 2)
    if (end > bytes.byteLength + 1) return bytes
    const type = ascii(bytes, position, 4)
    const chunk = new Uint8Array(bytes.subarray(position, Math.min(end, bytes.byteLength)))
    // The extended header says which chunks follow: it must not announce the two that are removed.
    if (type === 'VP8X' && chunk.byteLength > 8) chunk[8] = (chunk[8] ?? 0) & ~VP8X_EXIF_AND_XMP
    if (!WEBP_DROPPED.has(type)) kept.push(chunk)
    position = end
  }
  const body = concat(kept)
  const header = new Uint8Array(12)
  header.set(bytes.subarray(0, 12))
  new DataView(header.buffer).setUint32(4, body.byteLength + 4, true)
  return concat([header, body])
}

// ---------------------------------------------------------------------------------------------------

/** The photo without camera metadata. Types that cannot be cleaned here come back unchanged. */
export function withoutPhotoMetadata(bytes: Uint8Array, mime: string): Uint8Array {
  try {
    if (mime === 'image/jpeg') return cleanJpeg(bytes)
    if (mime === 'image/png') return cleanPng(bytes)
    if (mime === 'image/webp') return cleanWebp(bytes)
    return bytes
  } catch {
    // A file that breaks the reader is stored as it came; the validator has accepted its type already.
    return bytes
  }
}

/**
 * Whether a stored photo carries no camera metadata: a type that is cleaned here and bytes that cleaning would
 * not change. False for HEIC/HEIF and for a file stored before uploads were cleaned.
 */
export function isCleanPhoto(bytes: Uint8Array, mime: string): boolean {
  if (!cleanable(mime)) return false
  const cleaned = withoutPhotoMetadata(bytes, mime)
  return cleaned.byteLength === bytes.byteLength && cleaned.every((value, index) => value === bytes[index])
}


const convertPhoto = createFfmpegTranscoder()

/** All three intake paths store only the display image; the original HEIF container stays out of the store. */
export async function prepareStoredPhoto(bytes: Uint8Array, mime: string) {
  if (mime === 'image/heic' || mime === 'image/heif') {
    try {
      const jpeg = await convertPhoto({bytes, mime}, AbortSignal.timeout(15_000))
      return {bytes: withoutPhotoMetadata(jpeg.bytes, jpeg.mime), mime: jpeg.mime}
    } catch {
      return undefined
    }
  }
  return {bytes: withoutPhotoMetadata(bytes, mime), mime}
}

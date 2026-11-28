import type { UploadValidator } from '@core/contracts'

/**
 * Upload validation by content. The declared type and the file name are claims of the sender; what counts
 * is what the first bytes say the file is. Anything that is not one of the known photo, video or audio
 * formats is refused, which keeps scripts, HTML and SVG out of the media store whatever they are called.
 */

type Kind = 'photo' | 'video' | 'audio'
type Family = 'image' | 'video' | 'audio'
type Refusal = 'too_large' | 'type_not_allowed' | 'type_mismatch' | 'empty'

/**
 * What the bytes are. MP4, WebM and Matroska are containers: the same first bytes hold a video or only a
 * sound track (a voice note recorded in a browser is audio/webm or audio/mp4), so they carry both types and
 * the kind of the upload picks one.
 */
type Detected = { family: Family; mime: string } | { family: 'container'; video: string; audio: string }

const FAMILY_OF_KIND: Record<Kind, Family> = { photo: 'image', video: 'video', audio: 'audio' }
/** Declarations that say nothing about the type. */
const UNDECLARED = new Set(['', 'application/octet-stream', 'binary/octet-stream'])

const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs'])
const HEIF_BRANDS = new Set(['mif1', 'msf1'])
const AVIF_BRANDS = new Set(['avif', 'avis'])
const M4A_BRANDS = new Set(['M4A ', 'M4B ', 'M4P '])
const QUICKTIME_BRAND = 'qt  '
const MP4_BRANDS = new Set([
  ...['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9'],
  ...['mp41', 'mp42', 'mp71', 'avc1', 'hvc1', 'hev1', 'dash', 'cmfc', 'cmf2', 'mmp4'],
  ...['M4V ', 'M4VH', 'M4VP', 'MSNV', 'f4v '],
])
const MAX_COMPATIBLE_BRANDS = 32

const MP4: Detected = { family: 'container', video: 'video/mp4', audio: 'audio/mp4' }
const WEBM: Detected = { family: 'container', video: 'video/webm', audio: 'audio/webm' }
const MATROSKA: Detected = { family: 'container', video: 'video/x-matroska', audio: 'audio/x-matroska' }

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false
  return signature.every((value, index) => bytes[offset + index] === value)
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length))
}

function indexOf(bytes: Uint8Array, signature: readonly number[], limit: number): number {
  const last = Math.min(bytes.length, limit) - signature.length
  for (let offset = 0; offset <= last; offset += 1) {
    if (startsWith(bytes, signature, offset)) return offset
  }
  return -1
}

function uint32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset)
}

/** Boxes some cameras write before "ftyp"; they carry nothing. */
const PADDING_BOXES = new Set(['wide', 'free', 'skip'])
const MAX_PADDING_BOXES = 2
const BOX_HEADER = 8

/** Where the "ftyp" box starts: at the beginning, or after a few empty padding boxes. */
function ftypOffset(bytes: Uint8Array): number | undefined {
  let offset = 0
  for (let skipped = 0; skipped <= MAX_PADDING_BOXES; skipped += 1) {
    if (bytes.length < offset + 12) return undefined
    const type = ascii(bytes, offset + 4, 4)
    if (type === 'ftyp') return offset
    const size = uint32(bytes, offset)
    if (!PADDING_BOXES.has(type) || size < BOX_HEADER || size > 64) return undefined
    offset += size
  }
  return undefined
}

/** ISO base media files (MP4, MOV, HEIC, M4A) start with an "ftyp" box that lists what the file is. */
function detectIsoMedia(bytes: Uint8Array): Detected | undefined {
  const start = ftypOffset(bytes)
  if (start === undefined) return undefined
  const boxSize = uint32(bytes, start)
  const end = Math.min(boxSize >= 16 ? start + boxSize : bytes.length, bytes.length, start + 16 + MAX_COMPATIBLE_BRANDS * 4)
  const major = ascii(bytes, start + 8, 4)
  const compatible: string[] = []
  for (let offset = start + 16; offset + 4 <= end; offset += 4) compatible.push(ascii(bytes, offset, 4))
  const has = (brands: ReadonlySet<string>): boolean => compatible.some((brand) => brands.has(brand))

  if (AVIF_BRANDS.has(major)) return undefined
  if (HEIC_BRANDS.has(major)) return { family: 'image', mime: 'image/heic' }
  if (HEIF_BRANDS.has(major)) {
    if (has(HEIC_BRANDS)) return { family: 'image', mime: 'image/heic' }
    return has(AVIF_BRANDS) ? undefined : { family: 'image', mime: 'image/heif' }
  }
  if (major === QUICKTIME_BRAND) return { family: 'video', mime: 'video/quicktime' }
  if (M4A_BRANDS.has(major)) return { family: 'audio', mime: 'audio/mp4' }
  if (MP4_BRANDS.has(major)) return MP4
  // An unknown major brand that declares itself compatible with plain MP4 and nothing image-like.
  return has(MP4_BRANDS) && !has(HEIC_BRANDS) && !has(HEIF_BRANDS) && !has(AVIF_BRANDS) ? MP4 : undefined
}

const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3]
const EBML_DOC_TYPE = 0x4282
const MAX_EBML_HEADER = 256

/** An EBML variable-length number: the count of leading zero bits of the first byte gives its length. */
function readVint(bytes: Uint8Array, offset: number, keepMarker: boolean): { length: number; value: number } | undefined {
  const first = bytes[offset]
  if (first === undefined || first === 0) return undefined
  const length = Math.clz32(first) - 23
  if (length > 8 || offset + length > bytes.length) return undefined
  let value = keepMarker ? first : first & (0xff >> length)
  for (let index = 1; index < length; index += 1) value = value * 256 + (bytes[offset + index] ?? 0)
  return { length, value }
}

/** The DocType of the EBML header, found by walking its elements (id, size, data). */
function ebmlDocType(bytes: Uint8Array): string | undefined {
  if (!startsWith(bytes, EBML_MAGIC)) return undefined
  const headerSize = readVint(bytes, EBML_MAGIC.length, false)
  if (headerSize === undefined) return undefined
  const start = EBML_MAGIC.length + headerSize.length
  const end = Math.min(start + headerSize.value, bytes.length, MAX_EBML_HEADER)
  let offset = start
  while (offset < end) {
    const id = readVint(bytes, offset, true)
    const size = id === undefined ? undefined : readVint(bytes, offset + id.length, false)
    if (id === undefined || size === undefined) return undefined
    const dataStart = offset + id.length + size.length
    if (id.value === EBML_DOC_TYPE) return ascii(bytes, dataStart, Math.min(size.value, 16)).replace(/\0+$/u, '')
    offset = dataStart + size.value
  }
  return undefined
}

/** WebM and Matroska share the EBML header; its DocType tells them apart. */
function detectEbml(bytes: Uint8Array): Detected | undefined {
  const docType = ebmlDocType(bytes)
  if (docType === 'webm') return WEBM
  return docType === 'matroska' ? MATROSKA : undefined
}

function detectRiff(bytes: Uint8Array): Detected | undefined {
  if (bytes.length < 12 || ascii(bytes, 0, 4) !== 'RIFF') return undefined
  const form = ascii(bytes, 8, 4)
  if (form === 'WEBP') return { family: 'image', mime: 'image/webp' }
  return form === 'WAVE' ? { family: 'audio', mime: 'audio/wav' } : undefined
}

/** Ogg carries Opus or Vorbis sound (voice notes). An Ogg file with a Theora picture stream is not accepted. */
function detectOgg(bytes: Uint8Array): Detected | undefined {
  if (ascii(bytes, 0, 4) !== 'OggS') return undefined
  const theora = [0x74, 0x68, 0x65, 0x6f, 0x72, 0x61]
  return indexOf(bytes, theora, 96) >= 0 ? undefined : { family: 'audio', mime: 'audio/ogg' }
}

/**
 * MP3 starts with an ID3 tag or directly with a frame: eleven set bits, then version, layer III, bit rate
 * and sample rate, none of them a reserved value. The layer check also rules out UTF-16 text, whose byte
 * order mark FF FE would otherwise pass as a frame start.
 */
function detectMp3(bytes: Uint8Array): Detected | undefined {
  const mp3: Detected = { family: 'audio', mime: 'audio/mpeg' }
  if (bytes.length >= 10 && ascii(bytes, 0, 3) === 'ID3' && bytes[3] < 0xff && bytes[4] < 0xff) return mp3
  if (bytes.length < 4 || bytes[0] !== 0xff) return undefined
  const [, second, third] = bytes
  const frameSync = (second & 0xe0) === 0xe0
  const versionReserved = ((second >> 3) & 0x03) === 0x01
  const layerThree = ((second >> 1) & 0x03) === 0x01
  const bitRate = third >> 4
  const sampleRateReserved = ((third >> 2) & 0x03) === 0x03
  const valid = frameSync && !versionReserved && layerThree && bitRate !== 0x00 && bitRate !== 0x0f && !sampleRateReserved
  return valid ? mp3 : undefined
}

function detect(bytes: Uint8Array): Detected | undefined {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { family: 'image', mime: 'image/jpeg' }
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { family: 'image', mime: 'image/png' }
  return detectRiff(bytes) ?? detectIsoMedia(bytes) ?? detectEbml(bytes) ?? detectOgg(bytes) ?? detectMp3(bytes)
}

/** "Audio/WebM; codecs=opus" -> "audio/webm" */
function essence(declaredMime: string): string {
  return (typeof declaredMime === 'string' ? declaredMime : '').split(';')[0].trim().toLowerCase()
}

function mimeFor(detected: Detected, wanted: Family): string | undefined {
  if (detected.family === 'container') return wanted === 'video' ? detected.video : wanted === 'audio' ? detected.audio : undefined
  return detected.family === wanted ? detected.mime : undefined
}

export function createUploadValidator(options: { maxUploadBytes: number }): UploadValidator {
  const { maxUploadBytes } = options
  if (!Number.isFinite(maxUploadBytes) || maxUploadBytes <= 0) throw new RangeError('maxUploadBytes must be a positive number')
  const refuse = (reason: Refusal): { ok: false; reason: Refusal } => ({ ok: false, reason })

  return {
    validate(input: { bytes: Uint8Array; declaredMime: string; kind: Kind }): { ok: true; mime: string } | { ok: false; reason: Refusal } {
      const { bytes } = input
      if (!(bytes instanceof Uint8Array) || bytes.length === 0) return refuse('empty')
      if (bytes.length > maxUploadBytes) return refuse('too_large')
      const wanted = Object.hasOwn(FAMILY_OF_KIND, input.kind) ? FAMILY_OF_KIND[input.kind] : undefined
      const detected = detect(bytes)
      const mime = detected === undefined || wanted === undefined ? undefined : mimeFor(detected, wanted)
      if (mime === undefined || wanted === undefined) return refuse('type_not_allowed')
      // The declaration is not trusted for anything, but one that contradicts the content marks a client
      // that is confused or lying, and neither should store a file.
      const declared = essence(input.declaredMime)
      if (!UNDECLARED.has(declared) && declared.split('/')[0] !== wanted) return refuse('type_mismatch')
      return { ok: true, mime }
    },
  }
}

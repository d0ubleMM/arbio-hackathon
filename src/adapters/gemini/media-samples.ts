/**
 * Small real pictures for the tests of this directory, one per photo format a guest can upload. They are
 * what the tools wrote, byte for byte, so the tests check the strippers against real files and not only
 * against hand-built ones. Not part of the adapter and not imported by production code.
 *
 * How they were made (2026-11-28, ffmpeg 8.1.1, cwebp 1.6.0, sips of macOS):
 * - JPEG, PNG: ffmpeg -f lavfi -i testsrc=size=32x16:rate=1 -frames:v 1 -fflags +bitexact (JPEG with -q:v 8)
 * - WebP: cwebp -q 40 of that PNG (lossy, simple format), and cwebp -lossless
 * - HEIC: a 64x32 JPEG from ffmpeg, given an EXIF block by hand (orientation 6, maker "ACMEPHONE-MAKE",
 *   model "ACME-MODEL-9000", GPS 52 deg 31 min 12.35 s N, 13 deg 25 min 16.54 s E), converted with
 *   "sips -s format heic". sips keeps the EXIF block as an item of the file and writes the rotation into
 *   the container as well, like a phone does.
 */

function decode(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, 'base64'))
}

/** Small, complete JPEG without camera metadata for upload and byte-range fixtures. */
export const CLEAN_TINY_JPEG = Uint8Array.from(Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxD/2Q==', 'base64',
))

/** 32x16, JFIF, one comment segment written by the encoder, no EXIF. */
export const SAMPLE_JPEG: Uint8Array = decode(
  [
    '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMQD/2wBDAAgQEBMQExYWFhYWFhoYGhsbGxoaGhobGxsdHR0iIiIdHR0bGx0dIC',
    'AiIiUmJSMjIiMmJigoKDAwLi44ODpFRVP/xACIAAEBAQAAAAAAAAAAAAAAAAAGBQcBAQADAQEBAAAAAAAAAAAAAAYFBwMIAQQQAAAEBAIHCQEA',
    'AAAAAAAAAAECAxEEACESBSLBEwYxQYJDMpGhgWJxYUIUUREAAQMDAwAIBQUBAAAAAAAAAQIDEQQSAAUhMYETwVEiQcJDQhRhg6GjUmLTIxX/wA',
    'ARCAAQACADARIAAhIAAxIA/9oADAMBAAIRAxEAPwABs8iVZdQDVAoAZh4s4N3i8qcAhYdExz/rSMJygWzKAu9PuO/2n1DSXXkXbhIUqO/gds4f',
    'OoO07oIpXHJBSIKhMkfwPdmdXXu0GnVKmSUrdcZZC0mCiQ4oqGx3ISUiIImQZGfbqmmpepHG0PBaUOIeU4lNwSG0ODxQqAIUTJO0YYxHp82iUs',
    'XAoKCUDRaZGdhG2rt/VAnoml+Lo7cBUOrVayQdNfTMbm/b9EYi132PuejBWrapVOlsK095u26Cb/FNvEtDiPrzmqYj0+bRJvFI1YpiAEKoIA9c',
    '1d3onmil+Lo7csqk0SiIUf8ArUw42/z/AL8Pa77H3PRmVSo1/VdcPk4ujrPObf3WcR+cs7NLGUTXIaur1bD8DdTyaTWDRC8GRUycKrEApZ2bst',
    't3ECGd38JlGHVLRYd7OD9D5dEZKqo26VJUh9L13FoHl3QpWWpqtA1TVRqGwE/MjxpAgFaCZc5iVhYmANxJknEFWWK4pQt9thbU3oUpJUm8Ai4F',
    'SSnYSJG+f//Z',
  ].join(''),
)

/** 32x16, no metadata chunks. */
export const SAMPLE_PNG: Uint8Array = decode(
  [
    'iVBORw0KGgoAAAANSUhEUgAAACAAAAAQCAIAAAD4YuoOAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAp0lEQVR4nGNkQAL/GbDzGJFF/zNiF2dkYP',
    'z/H9McFgZsAKj0PyNWGXzgPyMj3A58FmAqosQO7D6gIkC3gBLnQwDQEwxIhtDdB6MWjFpAhgWgFGuAQP8/Mj7gZ7jAwNDwH0QC0UMGAWQVwEQO',
    'lYAhhY8giUaYCnmGDwyMB+DSwyCIQIUmxDewYlaBgUERtTRFL64hYQETfwBG68EccEkj8J/BgQGEQAAAxvo8JkzGXkwAAAAASUVORK5CYII=',
  ].join(''),
)

/** 32x16, lossy, simple format (one VP8 chunk). */
export const SAMPLE_WEBP: Uint8Array = decode(
  [
    'UklGRgoBAABXRUJQVlA4IP4AAAAQBwCdASogABAAPu1oqk6ppiQiMAgBMB2JbACdMoR3N6TTAfKTo/90g9QDnlvYl/af9gPaIuzL5mBwpp2HZO',
    'qCAAD+9CvN5CRMK32uibQQN1Xm5u6g3oBYlozbPDCtu8jPN8rLHlenkGq+mEiXJp+mEr7AZlc79f/0amfCmb8CDT9+nWvZbHmfzPamRbZrMK34',
    'vWVl20uIjlyjqHP+EksNxfuo0nz7zcyd7XYMis0rPe0Lmg58O+358D6s/ur1vLBud91PIb/7//GVb2pGi/5ObQO4623b/gRUc2b/i5F+l/b71T',
    'buF7D7p8Ty6n+rwB43y3+5ta/EU88D+/4AAA==',
  ].join(''),
)

/** 32x16, lossless, simple format (one VP8L chunk). */
export const SAMPLE_WEBP_LOSSLESS: Uint8Array = decode(
  [
    'UklGRpwAAABXRUJQVlA4TJAAAAAvH8ADAAZHkSRLVTvACg6wggOs4AArOMAKDurE35drNYNItoJsE2gEjaCRNtImx5C2tjAPIZMUMkkhkxRmMo',
    'WZDOH2PyI1pSZqUKm2qG0KWtL2Ag94Gx7ylfCg/9Gx5lprr7P44okTK0YYWDh48MHBxsLEQKZsufLKL/3pTTftNN8fqSmFRA0q1Ra1TQklbQE=',
  ].join(''),
)

/** Stored 64x32, shown 32x64 (turned by the container). Carries the EXIF block described above. */
export const SAMPLE_HEIC: Uint8Array = decode(
  [
    'AAAAJGZ0eXBoZWljAAAAAG1pZjFNaVBybWlhZk1pSEJoZWljAAABw21ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAA',
    'AAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAA4aWluZgAAAAAAAgAAABVpbmZlAgAAAAABAABodmMx',
    'AAAAABVpbmZlAgAAAQACAABFeGlmAAAAABppcmVmAAAAAAAAAA5jZHNjAAIAAQABAAAA5mlwcnAAAADFaXBjbwAAABNjb2xybmNseAACAAIABo',
    'AAAAAMY2xsaQDLAEAAAAAUaXNwZQAAAAAAAABAAAAAIAAAAAlpcm90AwAAABBwaXhpAAAAAAMICAgAAABxaHZjQwEDcAAAALAAAAAAAB7wAPz9',
    '+PgAAAsDoAABABdAAQwB//8DcAAAAwCwAAADAAADAB5wJKEAAQAjQgEBA3AAAAMAsAAAAwAAAwAeoBQgQcGMI4h7kWVTcCAgYAiiAAEACUQBwG',
    'FyyERTZAAAABlpcG1hAAAAAAAAAAEAAQaBAgMFhoQAAAAsaWxvYwAAAABEAAACAAEAAAABAAACxQAAAl0AAgAAAAEAAAH3AAAAzgAAAAFtZGF0',
    'AAAAAAAAAzsAAAAGRXhpZgAATU0AKgAAAAgABAEPAAIAAAAPAAAAPgEQAAIAAAAQAAAATgESAAMAAAABAAYAAIglAAQAAAABAAAAXgAAAABBQ0',
    '1FUEhPTkUtTUFLRQAAQUNNRS1NT0RFTC05MDAwAAAEAAEAAgAAAAJOAAAAAAIABQAAAAMAAACUAAMAAgAAAAJFAAAAAAQABQAAAAMAAACsAAAA',
    'AAAAADQAAAABAAAAHwAAAAEAAATTAAAAZAAAAA0AAAABAAAAGQAAAAEAAAZ2AAAAZAAAAlkoAa+hUgwa9F+/8azdB8z0XEQAc8PLYSxHoHksY2',
    'kLPDNknNvnVfVFVXj0DPqBqhfi5bWTOWiuEvybN+rXhfg5N9rwQx9HMb4o3/Bqy1tPFzzTo9T84JlnWubBx+uJkDF969dHULlf91Nbw0DS7gzg',
    '/6f+bSr/5Nmr7TNeEl2mx7dqjNOd3dY5erFk0vOZ3cJ/0rScOMNJYh2Hf5r6QGVZJCXUr3gfGzcO17Nl626jMG0u8fha3ygjT5ZJuKt0JllLiD',
    'zGrN4RhELWMRN6vx4Bg5m4ocu5JXf60v/fVpPcT0Ako7+/dmwi1wJZx9mWnHhHPoFN3Tnuukd2sAMbCmR5cghRb7sf3OeGgOTe6HCtFLboiTod',
    'Wby0JHCgTR/TmJKxTPi51DzZc7AP/YmNGpbx/f2L+k8dNBiOSGKTyS58PltSk+V8lQnsLuoG2j5gJwBRqmxgQCJBkb53/IdLKoENYJSkfxYAEn',
    'RZNQAnrQBv/Ve75LbBnyuqdfuBq1DSibKqiufz7WwW0MKW8TViuTid70yuNZ667GHMjioj4A8rGH/JMVSjHTY4EWMqsHcNz9N2QY5z47kO2+84',
    '4SLcLBQimF8s6jEse0H+EJBVkfWCaaZ9XLvVIGqrgXOjGf97Xfv6m1N5of03V7nMCQ6W5spDgdR25CfDHrNM9EAALsRve1RgOyBke4c3q+uzyd',
    'GWTNBNbUtOx2Gzr5whxWi9Q+KFMlFtAm2/ciXx5L/24mvSXzyce+siyvxZwizajMzlv//6aeWmpWQNgEVDUf/UPxjxf3Kn51kxxRHA',
  ].join(''),
)

/** The maker name inside SAMPLE_HEIC. */
export const SAMPLE_HEIC_MAKER = 'ACMEPHONE-MAKE'
/** The seconds of the latitude inside SAMPLE_HEIC as the big-endian rational 1235/100. */
export const SAMPLE_HEIC_LATITUDE = [0x00, 0x00, 0x04, 0xd3, 0x00, 0x00, 0x00, 0x64]

// ---------------------------------------------------------------------------------------------------
// Metadata as a phone writes it, put into the samples above
// ---------------------------------------------------------------------------------------------------

export const MAKER = 'ACMEPHONE-MAKE'
export const MODEL = 'ACME-MODEL-9000'
export const TAKEN = '2026:11:27 21:14:03'
export const SERIAL = 'SERIAL-4711-XYZ'
export const OWNER = 'Jane Guest'
/** Stands for the pixels of the EXIF thumbnail (for an edited picture: of the uncropped original). */
export const THUMBNAIL_MARK = 'THUMBNAIL-OF-THE-UNCROPPED-ORIGINAL'
/** The seconds of the latitude as the little-endian rational 123457/10000: if these bytes leave the server, the location went with them. */
export const LATITUDE_MARK = [0x41, 0xe2, 0x01, 0x00, 0x10, 0x27, 0x00, 0x00]
/** Every recognisable piece of the metadata the builders below put into a file. */
export const PERSONAL_MARKS: (string | number[])[] = [LATITUDE_MARK, MAKER, MODEL, TAKEN, SERIAL, OWNER, THUMBNAIL_MARK, 'xmpmeta']

export function ascii(text: string): number[] {
  return Array.from(text, (char) => char.charCodeAt(0))
}

function u16le(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff]
}

function u32le(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff]
}

function u32be(value: number): number[] {
  return u32le(value).reverse()
}

function field(tag: number, type: number, count: number, value: number[]): number[] {
  return [...u16le(tag), ...u16le(type), ...u32le(count), ...value]
}

function directoryBytes(fields: number): number {
  return 2 + fields * 12 + 4
}

/**
 * A little-endian EXIF block (TIFF) as a phone camera writes it: maker, model, orientation and time in
 * the first directory, the capture time and a serial number in the Exif directory, a full GPS directory,
 * and a second directory with an embedded thumbnail.
 */
export function exifTiff(orientation = 6): number[] {
  const first = 8
  const exif = first + directoryBytes(6)
  const gps = exif + directoryBytes(2)
  const second = gps + directoryBytes(4)
  const dataStart = second + directoryBytes(3)
  const data: number[] = []
  const stored = (bytes: number[]): number[] => {
    const at = dataStart + data.length
    data.push(...bytes)
    return u32le(at)
  }
  const text = (tag: number, value: string): number[] => field(tag, 2, value.length + 1, stored([...ascii(value), 0]))
  const thumbnail = [0xff, 0xd8, ...ascii(THUMBNAIL_MARK), 0xff, 0xd9]
  const rational = (numerator: number, denominator: number): number[] => [...u32le(numerator), ...u32le(denominator)]
  const head = [
    ...ascii('II'),
    ...u16le(42),
    ...u32le(first),
    ...u16le(6),
    ...text(0x010f, MAKER),
    ...text(0x0110, MODEL),
    ...field(0x0112, 3, 1, [orientation, 0, 0, 0]),
    ...text(0x0132, TAKEN),
    ...field(0x8769, 4, 1, u32le(exif)),
    ...field(0x8825, 4, 1, u32le(gps)),
    ...u32le(second),
    ...u16le(2),
    ...text(0x9003, TAKEN),
    ...text(0xa431, SERIAL),
    ...u32le(0),
    ...u16le(4),
    ...field(0x0001, 2, 2, [...ascii('N'), 0, 0, 0]),
    ...field(0x0002, 5, 3, stored([...rational(52, 1), ...rational(31, 1), ...LATITUDE_MARK])),
    ...field(0x0003, 2, 2, [...ascii('E'), 0, 0, 0]),
    ...field(0x0004, 5, 3, stored([...rational(13, 1), ...rational(24, 1), ...rational(765433, 10000)])),
    ...u32le(0),
    ...u16le(3),
    ...field(0x0103, 3, 1, [6, 0, 0, 0]),
    ...field(0x0201, 4, 1, stored(thumbnail)),
    ...field(0x0202, 4, 1, u32le(thumbnail.length)),
    ...u32le(0),
  ]
  return [...head, ...data]
}

const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:Description exif:GPSLatitude="52,31.2N" dc:creator="${OWNER}"/></x:xmpmeta>`

export function jpegSegment(marker: number, payload: number[]): number[] {
  const length = payload.length + 2
  return [0xff, marker, length >> 8, length & 0xff, ...payload]
}

export function exifSegment(orientation = 6): number[] {
  return jpegSegment(0xe1, [...ascii('Exif'), 0, 0, ...exifTiff(orientation)])
}

/** SAMPLE_JPEG split after its JFIF segment: where a camera puts EXIF and everything else. */
export function sampleJpegParts(): { head: Uint8Array; rest: Uint8Array } {
  const afterJfif = 4 + (((SAMPLE_JPEG[4] ?? 0) << 8) | (SAMPLE_JPEG[5] ?? 0))
  return { head: SAMPLE_JPEG.subarray(0, afterJfif), rest: SAMPLE_JPEG.subarray(afterJfif) }
}

/**
 * SAMPLE_JPEG as a phone would have written it: EXIF (GPS, device, time, serial number, thumbnail), XMP,
 * IPTC, a vendor segment, a comment, and a second picture with its own EXIF after the end of the first.
 */
export function jpegWithMetadata(orientation = 6): Uint8Array {
  const { head, rest } = sampleJpegParts()
  return new Uint8Array([
    ...head,
    ...exifSegment(orientation),
    ...jpegSegment(0xe1, [...ascii('http://ns.adobe.com/xap/1.0/'), 0, ...ascii(XMP)]),
    ...jpegSegment(0xe2, [...ascii('MPF'), 0, ...ascii(`second picture of ${OWNER}`)]),
    ...jpegSegment(0xed, [...ascii('Photoshop 3.0'), 0, ...ascii(`IPTC by-line ${OWNER}`)]),
    ...jpegSegment(0xe7, ascii(`vendor block ${SERIAL}`)),
    ...jpegSegment(0xfe, ascii(`taken by ${OWNER}`)),
    ...rest,
    ...[0xff, 0xd8],
    ...exifSegment(orientation),
    ...[0xff, 0xd9],
  ])
}

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})

/** The CRC of a PNG chunk, computed over its type and data. */
export function pngCrc(bytes: Uint8Array | number[]): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

export function pngChunk(type: string, data: number[]): number[] {
  const body = [...ascii(type), ...data]
  return [...u32be(data.length), ...body, ...u32be(pngCrc(body))]
}

/** The chunks of a PNG in order: type, the whole chunk, and whether its CRC is right. */
export function pngChunks(bytes: Uint8Array): { type: string; chunk: Uint8Array; crcOk: boolean }[] {
  const chunks: { type: string; chunk: Uint8Array; crcOk: boolean }[] = []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let at = 8; at + 12 <= bytes.byteLength; ) {
    const length = view.getUint32(at)
    const end = at + 12 + length
    if (end > bytes.byteLength) break
    const type = Buffer.from(bytes.subarray(at + 4, at + 8)).toString('latin1')
    chunks.push({ type, chunk: bytes.subarray(at, end), crcOk: pngCrc(bytes.subarray(at + 4, end - 4)) === view.getUint32(end - 4) })
    at = end
  }
  return chunks
}

/** SAMPLE_PNG with an eXIf chunk (the same EXIF block), text chunks, XMP, a time stamp, a private chunk and data after the end. */
export function pngWithMetadata(orientation = 6): Uint8Array {
  // Signature (8) and the header chunk (12 + 13).
  const afterHeader = 8 + 25
  const end = SAMPLE_PNG.byteLength - 12
  return new Uint8Array([
    ...SAMPLE_PNG.subarray(0, afterHeader),
    ...pngChunk('tEXt', [...ascii('Author'), 0, ...ascii(OWNER)]),
    ...pngChunk('iTXt', [...ascii('XML:com.adobe.xmp'), 0, 0, 0, 0, 0, ...ascii(XMP)]),
    ...pngChunk('tIME', [0x07, 0xea, 11, 27, 21, 14, 3]),
    ...pngChunk('prVt', ascii(`vendor block ${SERIAL}`)),
    ...SAMPLE_PNG.subarray(afterHeader, end),
    // eXIf may stand after the picture data as well.
    ...pngChunk('eXIf', exifTiff(orientation)),
    ...SAMPLE_PNG.subarray(end),
    ...ascii(`appended by ${OWNER}`),
  ])
}

export function riffChunk(type: string, data: number[] | Uint8Array): number[] {
  return [...ascii(type), ...u32le(data.length), ...data, ...(data.length % 2 === 0 ? [] : [0])]
}

export function webpFile(chunks: number[][]): Uint8Array {
  const body = chunks.flat()
  return new Uint8Array([...ascii('RIFF'), ...u32le(4 + body.length), ...ascii('WEBP'), ...body])
}

/** The chunks of a WebP file in order: type and data. */
export function webpChunks(bytes: Uint8Array): { type: string; data: Uint8Array }[] {
  const chunks: { type: string; data: Uint8Array }[] = []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let at = 12; at + 8 <= bytes.byteLength; ) {
    const length = view.getUint32(at + 4, true)
    if (at + 8 + length > bytes.byteLength) break
    chunks.push({ type: Buffer.from(bytes.subarray(at, at + 4)).toString('latin1'), data: bytes.subarray(at + 8, at + 8 + length) })
    at += 8 + length + (length % 2)
  }
  return chunks
}

/**
 * SAMPLE_WEBP in the extended format as a phone or an editor writes it: a header that announces EXIF and
 * XMP, the picture, then an EXIF chunk (the same EXIF block), an XMP chunk and a private chunk. Width and
 * height are those of the sample (32x16), stored minus one in three bytes each.
 */
export function webpWithMetadata(orientation = 6, extraFlags = 0): Uint8Array {
  const picture = webpChunks(SAMPLE_WEBP).find((chunk) => chunk.type === 'VP8 ')?.data ?? new Uint8Array()
  const header = [0x08 | 0x04 | extraFlags, 0, 0, 0, 31, 0, 0, 15, 0, 0]
  return webpFile([
    riffChunk('VP8X', header),
    riffChunk('VP8 ', picture),
    riffChunk('EXIF', exifTiff(orientation)),
    riffChunk('XMP ', ascii(XMP)),
    riffChunk('prVt', ascii(`vendor block ${SERIAL}`)),
  ])
}

export function contains(haystack: Uint8Array, needle: string | number[]): boolean {
  return Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).includes(Buffer.from(typeof needle === 'string' ? ascii(needle) : needle))
}

/** The marks of PERSONAL_MARKS that are found in the bytes. Empty: none of the metadata is left. */
export function marksIn(bytes: Uint8Array): (string | number[])[] {
  return PERSONAL_MARKS.filter((mark) => contains(bytes, mark))
}

/** Width and height from the frame header of a JPEG, as stored (before any orientation is applied). */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  for (let at = 2; at + 9 < bytes.byteLength; ) {
    const marker = bytes[at + 1] ?? 0
    if (bytes[at] !== 0xff) return undefined
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: ((bytes[at + 5] ?? 0) << 8) | (bytes[at + 6] ?? 0), width: ((bytes[at + 7] ?? 0) << 8) | (bytes[at + 8] ?? 0) }
    }
    at += 2 + length
  }
  return undefined
}

/** The markers of the segments of a JPEG up to the first scan, in order. */
export function jpegMarkers(bytes: Uint8Array): number[] {
  const markers: number[] = []
  for (let at = 2; at + 3 < bytes.byteLength && bytes[at] === 0xff; ) {
    const marker = bytes[at + 1] ?? 0
    markers.push(marker)
    if (marker === 0xda) break
    at += 2 + (((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0))
  }
  return markers
}

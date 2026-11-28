import { describe, expect, it } from 'vitest'
import { stripJpegMetadata } from './metadata'
import { createGeminiPerception } from './index'
import { TEST_CONFIG, answer, fakeApi, fakeDeps, mediaId } from './testkit'

/** A recognisable latitude numerator: if these bytes leave the server, the location went with them. */
const LATITUDE_MARK = [0x52, 0x53, 0x54, 0x55]
const SERIAL = 'SERIAL-4711-XYZ'

function segment(marker: number, payload: number[]): number[] {
  const length = payload.length + 2
  return [0xff, marker, length >> 8, length & 0xff, ...payload]
}

function ascii(text: string): number[] {
  return Array.from(text, (char) => char.charCodeAt(0))
}

function u16le(value: number): number[] {
  return [value & 0xff, value >> 8]
}

function u32le(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff]
}

function entry(tag: number, type: number, count: number, value: number[]): number[] {
  return [...u16le(tag), ...u16le(type), ...u32le(count), ...value]
}

/**
 * A little-endian EXIF block: IFD0 with orientation 6, a pointer to the Exif IFD and one to the GPS IFD;
 * the Exif IFD carries a body serial number, the GPS IFD a latitude reference and a latitude.
 */
function exifPayload(): number[] {
  const ifd0 = 8
  const ifd0Size = 2 + 3 * 12 + 4
  const exifIfd = ifd0 + ifd0Size
  const exifIfdSize = 2 + 1 * 12 + 4
  const gpsIfd = exifIfd + exifIfdSize
  const gpsIfdSize = 2 + 2 * 12 + 4
  const serialData = gpsIfd + gpsIfdSize
  const serial = [...ascii(SERIAL), 0]
  const latitudeData = serialData + serial.length
  const tiff = [
    ...ascii('II'),
    ...u16le(42),
    ...u32le(ifd0),
    ...u16le(3),
    ...entry(0x0112, 3, 1, [6, 0, 0, 0]),
    ...entry(0x8769, 4, 1, u32le(exifIfd)),
    ...entry(0x8825, 4, 1, u32le(gpsIfd)),
    ...u32le(0),
    ...u16le(1),
    ...entry(0xa431, 2, serial.length, u32le(serialData)),
    ...u32le(0),
    ...u16le(2),
    ...entry(0x0001, 2, 2, [...ascii('N'), 0, 0, 0]),
    ...entry(0x0002, 5, 3, u32le(latitudeData)),
    ...u32le(0),
    ...serial,
    ...LATITUDE_MARK,
    ...u32le(1),
    ...u32le(31),
    ...u32le(1),
    ...u32le(1234),
    ...u32le(100),
  ]
  return [...ascii('Exif'), 0, 0, ...tiff]
}

const SCAN = [0x12, 0x34, 0xff, 0x00, 0x56]

function jpeg(trailer: number[] = []): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    ...segment(0xe0, [...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...segment(0xe1, exifPayload()),
    ...segment(0xe1, [...ascii('http://ns.adobe.com/xap/1.0/'), 0, ...ascii('<x:xmpmeta>GPSLatitude 52,31.2N</x:xmpmeta>')]),
    ...segment(0xed, [...ascii('Photoshop 3.0'), 0, ...ascii('IPTC by-line Jane Guest')]),
    ...segment(0xfe, ascii('taken by Jane Guest')),
    ...segment(0xdb, [0, 1, 2, 3]),
    ...segment(0xda, [1, 1, 0, 0, 0x3f, 0]),
    ...SCAN,
    0xff,
    0xd9,
    ...trailer,
  ])
}

function contains(haystack: Uint8Array, needle: number[]): boolean {
  outer: for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) if (haystack[start + offset] !== needle[offset]) continue outer
    return true
  }
  return false
}

describe('stripJpegMetadata', () => {
  it('removes the location, serial numbers, XMP, IPTC and comments but keeps the orientation and the picture', () => {
    const original = jpeg()
    expect(contains(original, LATITUDE_MARK)).toBe(true)
    const stripped = stripJpegMetadata(original)
    expect(contains(stripped, LATITUDE_MARK)).toBe(false)
    expect(contains(stripped, ascii(SERIAL))).toBe(false)
    expect(contains(stripped, ascii('xmpmeta'))).toBe(false)
    expect(contains(stripped, ascii('Jane Guest'))).toBe(false)
    // Orientation 6 is still there, so the picture (and every box on it) stays upright.
    expect(contains(stripped, [0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00])).toBe(true)
    expect(contains(stripped, ascii('JFIF'))).toBe(true)
    expect(contains(stripped, [...SCAN, 0xff, 0xd9])).toBe(true)
    expect(Array.from(stripped.subarray(0, 2))).toEqual([0xff, 0xd8])
    expect(Array.from(stripped.subarray(-2))).toEqual([0xff, 0xd9])
  })

  it('drops data appended after the end of the picture (secondary images carry their own metadata)', () => {
    const trailer = [0xff, 0xd8, ...segment(0xe1, exifPayload()), 0xff, 0xd9]
    const stripped = stripJpegMetadata(jpeg(trailer))
    expect(contains(stripped, LATITUDE_MARK)).toBe(false)
    expect(Array.from(stripped.subarray(-2))).toEqual([0xff, 0xd9])
  })

  it('drops an EXIF block it cannot read instead of passing it on', () => {
    const broken = [...ascii('Exif'), 0, 0, ...ascii('XX'), 0, 0, ...LATITUDE_MARK]
    const bytes = new Uint8Array([0xff, 0xd8, ...segment(0xe1, broken), ...segment(0xda, [1, 1, 0, 0, 0x3f, 0]), ...SCAN, 0xff, 0xd9])
    const stripped = stripJpegMetadata(bytes)
    expect(contains(stripped, LATITUDE_MARK)).toBe(false)
    expect(contains(stripped, SCAN)).toBe(true)
  })

  it('leaves anything that is not a JPEG alone', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    expect(stripJpegMetadata(png)).toBe(png)
  })

  it('is applied to every photo before it is sent', async () => {
    const api = fakeApi({ interactions: [answer({ verdict: 'normal', findings: [], open_points: [], suspected_manipulation: false })] })
    const perception = createGeminiPerception(TEST_CONFIG, fakeDeps(), { client: api, transcode: null })
    await perception.analyzeMedia({
      purpose: 'damage',
      submitted: [{ mediaId: mediaId('p'), mime: 'image/jpeg', bytes: jpeg() }],
      reference: [],
      specs: [],
      language: 'en',
    })
    const image = api.interactions[0]?.input.find((part) => part.type === 'image')
    const sent = new Uint8Array(Buffer.from(image?.type === 'image' ? (image.data ?? '') : '', 'base64'))
    expect(sent.byteLength).toBeGreaterThan(0)
    expect(contains(sent, LATITUDE_MARK)).toBe(false)
  })
})

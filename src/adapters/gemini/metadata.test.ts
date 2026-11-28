import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { hasStripper, readOrientation, stripImageMetadata, stripJpegMetadata, stripPngMetadata, stripWebpMetadata } from './metadata'
import {
  LATITUDE_MARK,
  OWNER,
  SAMPLE_HEIC,
  SAMPLE_HEIC_LATITUDE,
  SAMPLE_JPEG,
  SAMPLE_PNG,
  SAMPLE_WEBP,
  SAMPLE_WEBP_LOSSLESS,
  THUMBNAIL_MARK,
  ascii,
  contains,
  exifSegment,
  exifTiff,
  jpegMarkers,
  jpegSegment,
  jpegSize,
  jpegWithMetadata,
  marksIn,
  pngChunk,
  pngChunks,
  pngWithMetadata,
  riffChunk,
  sampleJpegParts,
  webpChunks,
  webpFile,
  webpWithMetadata,
} from './media-samples'
import { createGeminiPerception } from './index'
import { TEST_CONFIG, answer, fakeApi, fakeDeps, mediaId, minimalJpeg } from './testkit'

/** The orientation field as the strippers write it back: tag 0x0112, one SHORT. */
const orientationField = (value: number): number[] => [0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, value, 0x00]

const scratch = mkdtempSync(join(tmpdir(), 'gemini-metadata-test-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const hasFfprobe = spawnSync('ffprobe', ['-hide_banner', '-version'], { stdio: 'ignore' }).status === 0

/** What a real decoder makes of the bytes: "width,height", or the empty string if it cannot read them. */
function decodedSize(bytes: Uint8Array, name: string): string {
  const path = join(scratch, name)
  writeFileSync(path, bytes)
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', path], { encoding: 'utf8' })
  return probe.status === 0 ? probe.stdout.trim().replace(/,$/, '') : ''
}

describe('the fixtures carry what a phone writes', () => {
  it('location, device, time, serial number, owner, thumbnail and XMP are in each file before stripping', () => {
    for (const file of [jpegWithMetadata(), pngWithMetadata(), webpWithMetadata()]) expect(marksIn(file)).toHaveLength(8)
    expect(contains(SAMPLE_HEIC, SAMPLE_HEIC_LATITUDE)).toBe(true)
  })
})

describe('stripJpegMetadata (media-6)', () => {
  it('keeps nothing of EXIF but the orientation: no location, device, capture time, serial number or thumbnail', () => {
    const stripped = stripJpegMetadata(jpegWithMetadata(6))
    expect(stripped).toBeDefined()
    if (!stripped) return
    expect(marksIn(stripped)).toEqual([])
    expect(contains(stripped, THUMBNAIL_MARK)).toBe(false)
    // SOI, JFIF, the rewritten EXIF, then only what the encoder needs: tables, frame header, scan.
    const markers = jpegMarkers(stripped)
    expect(markers.slice(0, 2)).toEqual([0xe0, 0xe1])
    expect(markers.slice(2).every((marker) => marker === 0xdb || marker === 0xc4 || marker === 0xc0 || marker === 0xda)).toBe(true)
    // The EXIF block is 26 bytes of TIFF: a header, one field (orientation 6) and no second directory.
    const exif = stripped.subarray(20, 20 + 4 + 6 + 26)
    expect(Array.from(exif.subarray(0, 10))).toEqual([0xff, 0xe1, 0x00, 0x22, ...ascii('Exif'), 0, 0])
    expect(contains(exif, orientationField(6))).toBe(true)
    expect(readOrientation(exif.subarray(10))).toBe(6)
  })

  it('removes XMP, IPTC, vendor segments, comments and a second picture after the end of the first', () => {
    const stripped = stripJpegMetadata(jpegWithMetadata(1))
    expect(stripped).toBeDefined()
    if (!stripped) return
    expect(marksIn(stripped)).toEqual([])
    expect(contains(stripped, 'Lavc')).toBe(false)
    // An upright picture needs no EXIF block at all.
    expect(jpegMarkers(stripped)).not.toContain(0xe1)
    expect(Array.from(stripped.subarray(-2))).toEqual([0xff, 0xd9])
    // The picture itself is untouched: everything from the first table on is the sample's own bytes.
    const tables = SAMPLE_JPEG.subarray(SAMPLE_JPEG.indexOf(0xdb) - 1)
    expect(Buffer.from(stripped.subarray(-tables.byteLength)).equals(Buffer.from(tables))).toBe(true)
  })

  it('drops the thumbnail a JFIF segment can carry, and JFIF extension segments', () => {
    const { head, rest } = sampleJpegParts()
    const jfifWithThumbnail = jpegSegment(0xe0, [...ascii('JFIF'), 0, 1, 2, 0, 0, 1, 0, 1, 1, 1, ...ascii('RGB')])
    const bytes = new Uint8Array([0xff, 0xd8, ...jfifWithThumbnail, ...jpegSegment(0xe0, [...ascii('JFXX'), 0, 0x10, ...ascii(THUMBNAIL_MARK)]), ...rest])
    expect(head.byteLength).toBe(20)
    const stripped = stripJpegMetadata(bytes)
    expect(stripped && contains(stripped, THUMBNAIL_MARK)).toBe(false)
    expect(stripped && contains(stripped, 'RGB')).toBe(false)
    expect(stripped && Array.from(stripped.subarray(2, 20))).toEqual([0xff, 0xe0, 0x00, 0x10, ...ascii('JFIF'), 0, 1, 2, 0, 0, 1, 0, 1, 0, 0])
  })

  it('keeps the colour profile and Adobe colour information, which decoding needs', () => {
    const { head, rest } = sampleJpegParts()
    const icc = jpegSegment(0xe2, [...ascii('ICC_PROFILE'), 0, 1, 1, ...ascii('display-p3')])
    const adobe = jpegSegment(0xee, [...ascii('Adobe'), 0, 100, 0, 0, 0, 0, 1])
    const stripped = stripJpegMetadata(new Uint8Array([...head, ...icc, ...adobe, ...rest]))
    expect(stripped && contains(stripped, icc)).toBe(true)
    expect(stripped && contains(stripped, adobe)).toBe(true)
  })

  it('fails closed on a stray byte between two header segments instead of passing the rest on', () => {
    const { head, rest } = sampleJpegParts()
    const stray = new Uint8Array([...head, 0x00, ...exifSegment(), ...rest])
    // The file starts like any JPEG (FF D8 FF), which is all the upload check looks at.
    expect(Array.from(stray.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff])
    expect(contains(stray, LATITUDE_MARK)).toBe(true)
    expect(stripJpegMetadata(stray)).toBeUndefined()
  })

  it.each([
    ['a segment that runs past the end of the file', new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x40, 0x00, ...ascii('Exif'), 0, 0, ...LATITUDE_MARK])],
    ['a header that is cut off', new Uint8Array([0xff, 0xd8, 0xff, 0xe0])],
    ['a segment length below two', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xd9])],
    ['a file without a picture (no frame header, no scan)', new Uint8Array([0xff, 0xd8, ...exifSegment(), 0xff, 0xd9])],
    ['a scan without a frame header', new Uint8Array([0xff, 0xd8, ...jpegSegment(0xda, [1, 1, 0, 0, 0x3f, 0]), 1, 2, 0xff, 0xd9])],
    ['a second start of image in the header', new Uint8Array([0xff, 0xd8, 0xff, 0xd8, ...minimalJpeg().subarray(2)])],
    ['something that is not a JPEG', SAMPLE_PNG],
    ['nothing', new Uint8Array()],
  ])('returns nothing for %s', (_name, bytes) => {
    expect(stripJpegMetadata(bytes)).toBeUndefined()
  })

  it('drops an EXIF block it cannot read, and keeps the picture', () => {
    const { head, rest } = sampleJpegParts()
    const broken = jpegSegment(0xe1, [...ascii('Exif'), 0, 0, ...ascii('XX'), 0, 0, ...LATITUDE_MARK])
    const stripped = stripJpegMetadata(new Uint8Array([...head, ...broken, ...rest]))
    expect(stripped && contains(stripped, LATITUDE_MARK)).toBe(false)
    expect(stripped && jpegSize(stripped)).toEqual({ width: 32, height: 16 })
  })

  it('takes the orientation from the first EXIF block only, and none when the caller says the pixels are upright', () => {
    const { head, rest } = sampleJpegParts()
    const twice = new Uint8Array([...head, ...exifSegment(8), ...exifSegment(3), ...rest])
    const stripped = stripJpegMetadata(twice)
    expect(stripped && contains(stripped, orientationField(8))).toBe(true)
    expect(stripped && contains(stripped, orientationField(3))).toBe(false)
    const upright = stripJpegMetadata(twice, { keepOrientation: false })
    expect(upright && jpegMarkers(upright)).not.toContain(0xe1)
  })

  it('follows every scan of a picture and filters the segments between them', () => {
    const frame = jpegSegment(0xc2, [8, 0, 1, 0, 1, 1, 1, 0x11, 0])
    const scan = jpegSegment(0xda, [1, 1, 0, 0, 0x3f, 0])
    const table = jpegSegment(0xc4, [0, 1, 2, 3])
    const bytes = new Uint8Array([
      ...[0xff, 0xd8],
      ...frame,
      ...scan,
      // Picture data: a stuffed 0xFF, a restart marker, and bytes that look like an end marker's second half.
      ...[0x11, 0xff, 0x00, 0xd9, 0xff, 0xd0, 0x22],
      ...jpegSegment(0xfe, ascii(`between scans, by ${OWNER}`)),
      ...table,
      ...scan,
      ...[0x33, 0x44],
      ...[0xff, 0xd9],
      ...ascii(`after the end, by ${OWNER}`),
    ])
    expect(Array.from(stripJpegMetadata(bytes) ?? [])).toEqual([0xff, 0xd8, ...frame, ...scan, 0x11, 0xff, 0x00, 0xd9, 0xff, 0xd0, 0x22, ...table, ...scan, 0x33, 0x44, 0xff, 0xd9])
  })

  it('closes a picture whose data is cut off inside the scan', () => {
    const whole = minimalJpeg(6)
    const cut = stripJpegMetadata(whole.subarray(0, whole.byteLength - 4))
    expect(cut && Array.from(cut.subarray(-4))).toEqual([0x12, 0x12, 0xff, 0xd9])
    const danglingMarker = stripJpegMetadata(whole.subarray(0, whole.byteLength - 1))
    expect(danglingMarker && Array.from(danglingMarker)).toEqual(Array.from(whole))
  })

  it('returns a picture without metadata byte for byte', () => {
    expect(Array.from(stripJpegMetadata(minimalJpeg()) ?? [])).toEqual(Array.from(minimalJpeg()))
  })
})

describe('stripPngMetadata (media-1)', () => {
  it('removes the location and every text, time and private chunk, and keeps the picture and its orientation', () => {
    const stripped = stripPngMetadata(pngWithMetadata(6))
    expect(stripped).toBeDefined()
    if (!stripped) return
    expect(marksIn(stripped)).toEqual([])
    expect(contains(stripped, 'appended')).toBe(false)
    const chunks = pngChunks(stripped)
    expect(chunks.map((chunk) => chunk.type)).toEqual(['IHDR', 'eXIf', ...pngChunks(SAMPLE_PNG).map((chunk) => chunk.type).slice(1)])
    expect(chunks.every((chunk) => chunk.crcOk)).toBe(true)
    // The orientation chunk is 26 bytes of TIFF with the one field.
    const exif = chunks[1]?.chunk ?? new Uint8Array()
    expect(exif.byteLength).toBe(12 + 26)
    expect(readOrientation(exif.subarray(8, 8 + 26))).toBe(6)
    // Header and picture data are the sample's own chunks.
    const kept = chunks.filter((chunk) => chunk.type !== 'eXIf').map((chunk) => Buffer.from(chunk.chunk).toString('hex'))
    expect(kept).toEqual(pngChunks(SAMPLE_PNG).map((chunk) => Buffer.from(chunk.chunk).toString('hex')))
    expect(Array.from(stripped.subarray(-12, -8))).toEqual([0, 0, 0, 0])
  })

  it('writes no EXIF chunk for an upright picture, and returns a clean file byte for byte', () => {
    const stripped = stripPngMetadata(pngWithMetadata(1))
    expect(Array.from(stripped ?? [])).toEqual(Array.from(SAMPLE_PNG))
    expect(Array.from(stripPngMetadata(SAMPLE_PNG) ?? [])).toEqual(Array.from(SAMPLE_PNG))
    expect(Array.from(stripPngMetadata(pngWithMetadata(6), { keepOrientation: false }) ?? [])).toEqual(Array.from(SAMPLE_PNG))
  })

  it.each([
    ['a chunk that runs past the end of the file', new Uint8Array([...SAMPLE_PNG.subarray(0, 33), 0x7f, 0, 0, 0, ...ascii('tEXt'), ...LATITUDE_MARK])],
    ['a file without an end chunk', pngWithMetadata().subarray(0, 200)],
    ['a file without picture data', new Uint8Array([...SAMPLE_PNG.subarray(0, 33), ...pngChunk('eXIf', exifTiff()), ...pngChunk('IEND', [])])],
    ['a file that does not start with the header chunk', new Uint8Array([...SAMPLE_PNG.subarray(0, 8), ...pngChunk('tEXt', ascii(OWNER)), ...SAMPLE_PNG.subarray(8)])],
    ['something that is not a PNG', SAMPLE_JPEG],
  ])('returns nothing for %s', (_name, bytes) => {
    expect(stripPngMetadata(bytes)).toBeUndefined()
  })
})

describe('stripWebpMetadata (media-1)', () => {
  it('removes the EXIF, XMP and private chunks, keeps the picture and its orientation, and corrects the header', () => {
    const original = webpWithMetadata(6)
    const stripped = stripWebpMetadata(original)
    expect(stripped).toBeDefined()
    if (!stripped) return
    expect(marksIn(stripped)).toEqual([])
    const chunks = webpChunks(stripped)
    expect(chunks.map((chunk) => chunk.type)).toEqual(['VP8X', 'VP8 ', 'EXIF'])
    // Flags: EXIF is announced, XMP no longer; the canvas size is as it was.
    expect(Array.from(chunks[0]?.data ?? [])).toEqual([0x08, 0, 0, 0, 31, 0, 0, 15, 0, 0])
    expect(Buffer.from(chunks[1]?.data ?? []).equals(Buffer.from(webpChunks(SAMPLE_WEBP)[0]?.data ?? [1]))).toBe(true)
    expect(chunks[2]?.data.byteLength).toBe(26)
    expect(readOrientation(chunks[2]?.data ?? new Uint8Array())).toBe(6)
    // The size in the file header covers exactly what is there.
    expect(new DataView(stripped.buffer, stripped.byteOffset).getUint32(4, true)).toBe(stripped.byteLength - 8)
  })

  it('announces no EXIF for an upright picture, and returns the simple format byte for byte', () => {
    const upright = stripWebpMetadata(webpWithMetadata(1))
    expect(webpChunks(upright ?? new Uint8Array()).map((chunk) => [chunk.type, chunk.type === 'VP8X' ? chunk.data[0] : undefined])).toEqual([
      ['VP8X', 0],
      ['VP8 ', undefined],
    ])
    expect(webpChunks(stripWebpMetadata(webpWithMetadata(6), { keepOrientation: false }) ?? new Uint8Array()).map((chunk) => chunk.type)).toEqual(['VP8X', 'VP8 '])
    expect(Array.from(stripWebpMetadata(SAMPLE_WEBP) ?? [])).toEqual(Array.from(SAMPLE_WEBP))
    expect(Array.from(stripWebpMetadata(SAMPLE_WEBP_LOSSLESS) ?? [])).toEqual(Array.from(SAMPLE_WEBP_LOSSLESS))
  })

  it('reads an EXIF chunk that starts with the JPEG prefix, and drops data after the end of the file', () => {
    const picture = webpChunks(SAMPLE_WEBP)[0]?.data ?? new Uint8Array()
    const file = webpFile([riffChunk('VP8X', [0x08, 0, 0, 0, 31, 0, 0, 15, 0, 0]), riffChunk('VP8 ', picture), riffChunk('EXIF', [...ascii('Exif'), 0, 0, ...exifTiff(3)])])
    const stripped = stripWebpMetadata(new Uint8Array([...file, ...ascii(`appended by ${OWNER}`)]))
    expect(stripped && marksIn(stripped)).toEqual([])
    expect(stripped && contains(stripped, 'appended')).toBe(false)
    expect(readOrientation(webpChunks(stripped ?? new Uint8Array())[2]?.data ?? new Uint8Array())).toBe(3)
  })

  it.each([
    ['an animated picture (flag in the header)', webpWithMetadata(6, 0x02)],
    ['an animated picture (frame chunks)', webpFile([riffChunk('ANIM', [0, 0, 0, 0, 0, 0]), riffChunk('ANMF', ascii(OWNER))])],
    ['a file that is shorter than its header says', webpWithMetadata().subarray(0, 120)],
    ['a chunk that runs past the end of the file', webpFile([[...ascii('EXIF'), 0xff, 0xff, 0, 0, ...LATITUDE_MARK]])],
    ['a file without picture data', webpFile([riffChunk('EXIF', exifTiff())])],
    ['an extended header that is not the first chunk', webpFile([riffChunk('VP8 ', [1, 2]), riffChunk('VP8X', [0, 0, 0, 0, 31, 0, 0, 15, 0, 0])])],
    ['something that is not a WebP file', SAMPLE_PNG],
  ])('returns nothing for %s', (_name, bytes) => {
    expect(stripWebpMetadata(bytes)).toBeUndefined()
  })
})

describe('stripImageMetadata', () => {
  it('has a stripper for JPEG, PNG and WebP, and none for the containers it cannot take apart', () => {
    expect(['image/jpeg', 'image/png', 'image/webp'].map(hasStripper)).toEqual([true, true, true])
    expect(['image/heic', 'image/heif', 'image/gif', 'image/bmp', 'image/tiff', 'video/mp4', 'toString', ''].map(hasStripper)).toEqual(Array.from({ length: 8 }, () => false))
    expect(stripImageMetadata(SAMPLE_HEIC, 'image/heic')).toBeUndefined()
    expect(stripImageMetadata(SAMPLE_HEIC, 'toString')).toBeUndefined()
  })

  it('goes by the stated type: bytes of another format are refused, not passed on', () => {
    expect(stripImageMetadata(jpegWithMetadata(), 'image/png')).toBeUndefined()
    expect(stripImageMetadata(pngWithMetadata(), 'image/jpeg')).toBeUndefined()
    expect(marksIn(stripImageMetadata(webpWithMetadata(), 'image/webp') ?? jpegWithMetadata())).toEqual([])
  })
})

describe.skipIf(!hasFfprobe)('a real decoder still reads what the strippers return', () => {
  it('the same picture size for JPEG, PNG and WebP, with and without the orientation field', () => {
    for (const orientation of [1, 6]) {
      expect(decodedSize(stripJpegMetadata(jpegWithMetadata(orientation)) ?? new Uint8Array(), `o${orientation}.jpg`)).toBe('32,16')
      expect(decodedSize(stripPngMetadata(pngWithMetadata(orientation)) ?? new Uint8Array(), `o${orientation}.png`)).toBe('32,16')
      expect(decodedSize(stripWebpMetadata(webpWithMetadata(orientation)) ?? new Uint8Array(), `o${orientation}.webp`)).toBe('32,16')
    }
    // The fixtures themselves are real files to that decoder as well.
    expect(decodedSize(jpegWithMetadata(), 'in.jpg')).toBe('32,16')
    expect(decodedSize(pngWithMetadata(), 'in.png')).toBe('32,16')
    expect(decodedSize(webpWithMetadata(), 'in.webp')).toBe('32,16')
  })
})

describe('what leaves the server', () => {
  it('every photo format is stripped before it is sent (media-1, models-4)', async () => {
    const api = fakeApi({ interactions: [answer({ verdict: 'normal', findings: [], open_points: [], suspected_manipulation: false })] })
    const perception = createGeminiPerception(TEST_CONFIG, fakeDeps(), { client: api, transcode: null })
    await perception.analyzeMedia({
      purpose: 'damage',
      submitted: [
        { mediaId: mediaId('jpeg'), mime: 'image/jpeg', bytes: jpegWithMetadata() },
        { mediaId: mediaId('png'), mime: 'image/png', bytes: pngWithMetadata() },
        { mediaId: mediaId('webp'), mime: 'image/webp', bytes: webpWithMetadata() },
      ],
      reference: [],
      specs: [],
      language: 'en',
    })
    const images = (api.interactions[0]?.input ?? []).flatMap((part) => (part.type === 'image' ? [part] : []))
    expect(images.map((part) => part.mime_type)).toEqual(['image/jpeg', 'image/png', 'image/webp'])
    for (const part of images) {
      const sent = new Uint8Array(Buffer.from(part.data ?? '', 'base64'))
      expect(sent.byteLength).toBeGreaterThan(100)
      expect(marksIn(sent)).toEqual([])
    }
  })
})

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { SAMPLE_HEIC, SAMPLE_HEIC_LATITUDE, SAMPLE_HEIC_MAKER, SAMPLE_JPEG, contains, jpegSize } from './media-samples'
import { IMAGE_INPUT_FORMATS, VIDEO_INPUT_FORMATS, createFfmpegTranscoder, ffmpegArgs, ffmpegImageArgs } from './transcode'
import type { ProcessRunner } from './transcode'

const signal = (): AbortSignal => new AbortController().signal

const scratch = mkdtempSync(join(tmpdir(), 'gemini-transcode-fence-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** The option and its value, as they stand before the input. */
function inputOption(args: string[], name: string): string | undefined {
  const at = args.indexOf(name)
  return at !== -1 && at < args.indexOf('-i') ? args[at + 1] : undefined
}

describe('ffmpeg arguments', () => {
  it('encode H.264 into MP4, strip metadata and take input and output as separate arguments', () => {
    const args = ffmpegArgs('/tmp/x/input.mov', '/tmp/x/output.mp4')
    expect(args.slice(args.indexOf('-i'), args.indexOf('-i') + 2)).toEqual(['-i', '/tmp/x/input.mov'])
    expect(args).toEqual(expect.arrayContaining(['libx264', 'yuv420p', '+faststart']))
    expect(args.join(' ')).toContain('-map 0:v:0')
    expect(args.join(' ')).toContain('-map_metadata -1 -map_chapters -1')
    expect(args.slice(-3)).toEqual(['-fs', String(200 * 1024 * 1024 + 1), '/tmp/x/output.mp4'])
  })

  it('never keep a sound track: the model gets the pictures only (media-7)', () => {
    const args = ffmpegArgs('in.mov', 'out.mp4')
    expect(args).toEqual(expect.arrayContaining(['-an', '-sn', '-dn']))
    expect(args).not.toContain('aac')
    expect(args.some((arg) => arg.includes('0:a'))).toBe(false)
  })

  it('fence the input: file protocol only, real containers only, a pixel limit, all before the input (media-7)', () => {
    for (const [args, formats] of [
      [ffmpegArgs('in.mov', 'out.mp4'), VIDEO_INPUT_FORMATS],
      [ffmpegImageArgs('in.heic', 'out.jpg'), IMAGE_INPUT_FORMATS],
    ] as const) {
      expect(inputOption(args, '-protocol_whitelist')).toBe('file')
      expect(inputOption(args, '-format_whitelist')).toBe(formats)
      expect(Number(inputOption(args, '-max_pixels'))).toBeGreaterThan(12_000_000)
      expect(args).toContain('-nostdin')
    }
    // No playlist, script, image-sequence or device demuxer is among the allowed ones.
    expect(VIDEO_INPUT_FORMATS.split(',')).toEqual(['mov', 'matroska', 'avi', 'asf', 'mpegts', 'mpeg'])
    expect(IMAGE_INPUT_FORMATS).toBe('mov')
  })

  it('turn a photo into one JPEG without metadata, and leave stream choice and filters to ffmpeg', () => {
    const args = ffmpegImageArgs('/tmp/x/input.heic', '/tmp/x/output.jpg')
    expect(args.join(' ')).toContain('-map_metadata -1')
    expect(args.join(' ')).toContain('-frames:v 1')
    expect(args).toEqual(expect.arrayContaining(['mjpeg', '-an']))
    // A tiled phone photo is put together by a filter graph of ffmpeg's own; a second one makes it fail.
    for (const option of ['-map', '-vf', '-filter_complex']) expect(args).not.toContain(option)
    expect(args.slice(-3)).toEqual(['-fs', String(32 * 1024 * 1024 + 1), '/tmp/x/output.jpg'])
  })
})

describe('createFfmpegTranscoder with a fake process', () => {
  it('runs ffmpeg once on a private copy and removes its temporary files', async () => {
    const runs: string[][] = []
    let inputDir = ''
    const run: ProcessRunner = async (command, args) => {
      runs.push([command, ...args])
      const output = args.at(-1) ?? ''
      inputDir = output.slice(0, output.lastIndexOf('/'))
      expect(existsSync(join(inputDir, 'input.mov'))).toBe(true)
      await writeFile(output, new Uint8Array([1, 2, 3]))
      return { exitCode: 0 }
    }
    const transcode = createFfmpegTranscoder({ ffmpegPath: '/opt/ffmpeg', run })
    const result = await transcode({ bytes: new Uint8Array([9, 9]), mime: 'video/quicktime' }, signal())
    expect(result).toEqual({ bytes: new Uint8Array([1, 2, 3]), mime: 'video/mp4' })
    expect(runs).toHaveLength(1)
    expect(runs[0]?.[0]).toBe('/opt/ffmpeg')
    expect(runs[0]).toContain('-an')
    expect(runs[0]?.some((arg) => arg.endsWith('input.mov'))).toBe(true)
    expect(existsSync(inputDir)).toBe(false)
  })

  it('gives a HEIC photo to the photo conversion and returns a JPEG', async () => {
    const runs: string[][] = []
    const run: ProcessRunner = async (_command, args) => {
      runs.push(args)
      await writeFile(args.at(-1) ?? '', SAMPLE_JPEG)
      return { exitCode: 0 }
    }
    const transcode = createFfmpegTranscoder({ run })
    for (const mime of ['image/heic', 'image/heif', 'IMAGE/HEIC; q=1']) {
      const result = await transcode({ bytes: SAMPLE_HEIC, mime }, signal())
      expect(result.mime).toBe('image/jpeg')
      expect(Array.from(result.bytes)).toEqual(Array.from(SAMPLE_JPEG))
    }
    expect(runs).toHaveLength(3)
    expect(runs.every((args) => inputOption(args, '-format_whitelist') === 'mov' && (args.at(-1) ?? '').endsWith('output.jpg'))).toBe(true)
    expect(runs.map((args) => (args[args.indexOf('-i') + 1] ?? '').split('/').at(-1))).toEqual(['input.heic', 'input.heif', 'input.heic'])
  })

  it('does not start ffmpeg for a type it has no fenced conversion for', async () => {
    let started = 0
    const transcode = createFfmpegTranscoder({
      run: async () => {
        started += 1
        return { exitCode: 0 }
      },
    })
    for (const mime of ['image/gif', 'image/bmp', 'image/tiff', 'image/svg+xml', 'audio/ogg', 'application/x-mpegurl', 'toString', '']) {
      await expect(transcode({ bytes: new Uint8Array([1]), mime }, signal())).rejects.toMatchObject({ kind: 'bad_request', code: 'transcode_failed' })
    }
    expect(started).toBe(0)
  })

  it('fails with a typed error when the run fails, writes nothing, or for empty input', async () => {
    const failing = createFfmpegTranscoder({ run: async () => ({ exitCode: 1 }) })
    await expect(failing({ bytes: new Uint8Array([1]), mime: 'video/mp4' }, signal())).rejects.toMatchObject({ kind: 'bad_request', code: 'transcode_failed' })
    await expect(failing({ bytes: new Uint8Array(0), mime: 'video/mp4' }, signal())).rejects.toMatchObject({ code: 'transcode_failed' })
    const silent = createFfmpegTranscoder({ run: async () => ({ exitCode: 0 }) })
    await expect(silent({ bytes: new Uint8Array([1]), mime: 'image/heic' }, signal())).rejects.toMatchObject({ code: 'transcode_failed' })
  })

  it('rejects a successful encoder exit at its output limit before loading the partial file', async () => {
    const transcode = createFfmpegTranscoder({ run: async (_command, args) => {
      const path = args.at(-1)!
      await writeFile(path, '')
      await truncate(path, Number(args[args.indexOf('-fs') + 1]))
      return { exitCode: 0 }
    } })
    await expect(transcode({ bytes: SAMPLE_HEIC, mime: 'image/heic' }, signal())).rejects.toMatchObject({ code: 'transcode_failed' })
  })

  it('reports a missing ffmpeg as a typed error', async () => {
    const transcode = createFfmpegTranscoder({ ffmpegPath: '/nonexistent/ffmpeg-binary' })
    await expect(transcode({ bytes: new Uint8Array([1]), mime: 'video/mp4' }, signal())).rejects.toMatchObject({ kind: 'bad_request', code: 'transcoder_unavailable' })
  })
})

describe.skipIf(process.platform === 'win32')('the process the transcoder starts (media-7)', () => {
  it('sees PATH and the locale, and nothing else of the server environment', async () => {
    const report = join(scratch, 'env.txt')
    const script = join(scratch, 'fake-ffmpeg.sh')
    // Stands in for ffmpeg: writes down its environment and creates the output file (its last argument).
    writeFileSync(script, `#!/bin/sh\nenv > "${report}"\nfor last; do :; done\nprintf x > "$last"\nexit 0\n`)
    chmodSync(script, 0o755)
    process.env.TRANSCODE_TEST_API_KEY = 'secret-value-that-must-not-leak'
    try {
      const result = await createFfmpegTranscoder({ ffmpegPath: script })({ bytes: new Uint8Array([1, 2, 3]), mime: 'video/mp4' }, signal())
      expect(result.mime).toBe('video/mp4')
    } finally {
      delete process.env.TRANSCODE_TEST_API_KEY
    }
    const seen = readFileSync(report, 'utf8')
    expect(seen).not.toContain('TRANSCODE_TEST_API_KEY')
    expect(seen).not.toContain('secret-value-that-must-not-leak')
    // Only what was passed, plus what a shell sets for itself.
    const names = seen
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => line.slice(0, line.indexOf('=')))
    expect(names).toEqual(expect.arrayContaining(['PATH', 'LC_ALL']))
    expect(names.filter((name) => !['PATH', 'LC_ALL', 'PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING'].includes(name))).toEqual([])
    expect(seen).toContain('LC_ALL=C')
  })
})

const hasFfmpeg = spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status === 0

describe.skipIf(!hasFfmpeg)('createFfmpegTranscoder with the real ffmpeg', () => {
  it('turns a QuickTime clip with sound into a silent MP4', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gemini-transcode-test-'))
    try {
      const source = join(dir, 'clip.mov')
      const made = spawnSync(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '0.5', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', '-shortest', source],
        { stdio: 'ignore' },
      )
      expect(made.status).toBe(0)
      const bytes = new Uint8Array(await readFile(source))
      const result = await createFfmpegTranscoder()({ bytes, mime: 'video/quicktime' }, signal())
      expect(result.mime).toBe('video/mp4')
      // An MP4 starts with a box whose type is "ftyp".
      expect(Buffer.from(result.bytes.subarray(4, 8)).toString('latin1')).toBe('ftyp')
      const output = join(dir, 'out.mp4')
      await writeFile(output, result.bytes)
      const streams = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', output], { encoding: 'utf8' })
      if (streams.status === 0) expect(streams.stdout.trim().split('\n')).toEqual(['video'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('refuses a script that poses as a video instead of letting ffmpeg open the files it names (media-7)', async () => {
    const victim = join(scratch, 'victim.mp4')
    spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=10', '-t', '0.3', '-c:v', 'mpeg4', victim], { stdio: 'ignore' })
    expect(existsSync(victim)).toBe(true)
    // Without the fence ffmpeg reads this as a concat script and encodes the named file.
    const script = new TextEncoder().encode(`ffconcat version 1.0\nfile '${victim}'\n`)
    writeFileSync(join(scratch, 'script.mp4'), script)
    const unfenced = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-safe', '0', '-i', join(scratch, 'script.mp4'), '-f', 'null', '-'], { stdio: 'ignore' })
    expect(unfenced.status).toBe(0)
    await expect(createFfmpegTranscoder()({ bytes: script, mime: 'video/mp4' }, signal())).rejects.toMatchObject({ kind: 'bad_request', code: 'transcode_failed' })
    // A JPEG that is declared as HEIC is not a container of the allowed kind either.
    await expect(createFfmpegTranscoder()({ bytes: SAMPLE_JPEG, mime: 'image/heic' }, signal())).rejects.toMatchObject({ code: 'transcode_failed' })
  }, 30_000)

  it('stops ffmpeg when the deadline passes', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(createFfmpegTranscoder()({ bytes: new Uint8Array([1, 2]), mime: 'video/mp4' }, controller.signal)).rejects.toMatchObject({ kind: 'timeout' })
  })
})

/** HEIC needs an ffmpeg that reads the container and decodes HEVC; a build without it refuses the photo. */
const convertsHeic =
  hasFfmpeg &&
  (() => {
    const path = join(scratch, 'check.heic')
    writeFileSync(path, SAMPLE_HEIC)
    return spawnSync('ffmpeg', ffmpegImageArgs(path, join(scratch, 'check.jpg')), { stdio: 'ignore' }).status === 0
  })()

describe.skipIf(!convertsHeic)('HEIC photos with the real ffmpeg (media-1)', () => {
  it('become an upright JPEG that carries neither the location nor the device', async () => {
    expect(contains(SAMPLE_HEIC, SAMPLE_HEIC_LATITUDE)).toBe(true)
    const result = await createFfmpegTranscoder()({ bytes: SAMPLE_HEIC, mime: 'image/heic' }, signal())
    expect(result.mime).toBe('image/jpeg')
    // Stored 64x32 and turned by the container: the JPEG has the turned pixels.
    expect(jpegSize(result.bytes)).toEqual({ width: 32, height: 64 })
    expect(contains(result.bytes, SAMPLE_HEIC_LATITUDE)).toBe(false)
    expect(contains(result.bytes, SAMPLE_HEIC_MAKER)).toBe(false)
  }, 30_000)
})

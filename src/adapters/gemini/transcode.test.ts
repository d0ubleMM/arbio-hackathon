import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createFfmpegTranscoder, ffmpegArgs } from './transcode'
import type { ProcessRunner } from './transcode'

const signal = (): AbortSignal => new AbortController().signal

describe('ffmpeg arguments', () => {
  it('encode H.264 and AAC into MP4, strip metadata and take input and output as separate arguments', () => {
    const args = ffmpegArgs('/tmp/x/input.mov', '/tmp/x/output.mp4', true)
    expect(args.slice(args.indexOf('-i'), args.indexOf('-i') + 2)).toEqual(['-i', '/tmp/x/input.mov'])
    expect(args).toEqual(expect.arrayContaining(['libx264', 'aac', 'yuv420p', '+faststart']))
    expect(args.join(' ')).toContain('-map 0:a:0? -c:a aac')
    expect(args.join(' ')).toContain('-map_metadata -1')
    expect(args.at(-1)).toBe('/tmp/x/output.mp4')
    expect(args).not.toContain('-an')
  })

  it('drop the sound track in the fallback', () => {
    const args = ffmpegArgs('in.mov', 'out.mp4', false)
    expect(args).toContain('-an')
    expect(args).not.toContain('aac')
  })
})

describe('createFfmpegTranscoder with a fake process', () => {
  it('retries without audio when the first run fails, and removes its temporary files', async () => {
    const runs: string[][] = []
    let inputDir = ''
    const run: ProcessRunner = async (command, args) => {
      runs.push([command, ...args])
      const output = args.at(-1) ?? ''
      inputDir = output.slice(0, output.lastIndexOf('/'))
      if (args.includes('-an')) {
        const { writeFile } = await import('node:fs/promises')
        await writeFile(output, new Uint8Array([1, 2, 3]))
        return { exitCode: 0 }
      }
      return { exitCode: 1 }
    }
    const transcode = createFfmpegTranscoder({ ffmpegPath: '/opt/ffmpeg', run })
    const result = await transcode({ bytes: new Uint8Array([9, 9]), mime: 'video/quicktime' }, signal())
    expect(result).toEqual({ bytes: new Uint8Array([1, 2, 3]), mime: 'video/mp4' })
    expect(runs).toHaveLength(2)
    expect(runs[0]?.[0]).toBe('/opt/ffmpeg')
    expect(runs[0]?.some((arg) => arg.endsWith('input.mov'))).toBe(true)
    expect(existsSync(inputDir)).toBe(false)
  })

  it('fails with a typed error when both runs fail, or for empty input', async () => {
    const transcode = createFfmpegTranscoder({ run: async () => ({ exitCode: 1 }) })
    await expect(transcode({ bytes: new Uint8Array([1]), mime: 'video/mp4' }, signal())).rejects.toMatchObject({ kind: 'bad_request', code: 'transcode_failed' })
    await expect(transcode({ bytes: new Uint8Array(0), mime: 'video/mp4' }, signal())).rejects.toMatchObject({ code: 'transcode_failed' })
  })

  it('reports a missing ffmpeg as a typed error', async () => {
    const transcode = createFfmpegTranscoder({ ffmpegPath: '/nonexistent/ffmpeg-binary' })
    await expect(transcode({ bytes: new Uint8Array([1]), mime: 'video/mp4' }, signal())).rejects.toMatchObject({ kind: 'bad_request', code: 'transcoder_unavailable' })
  })
})

const hasFfmpeg = spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status === 0

describe.skipIf(!hasFfmpeg)('createFfmpegTranscoder with the real ffmpeg', () => {
  it('turns a QuickTime clip into an MP4', async () => {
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
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('stops ffmpeg when the deadline passes', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(createFfmpegTranscoder()({ bytes: new Uint8Array([1, 2]), mime: 'video/mp4' }, controller.signal)).rejects.toMatchObject({ kind: 'timeout' })
  })
})

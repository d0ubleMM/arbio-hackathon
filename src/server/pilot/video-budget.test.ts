import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { FfmpegRunner } from '../../adapters/gradium/ffmpeg'
import { inspectClip } from './media'
import { maxPilotVideoPixels, sanitizePilotMedia, withPilotVideoEncoder } from './media-sanitize'

const { probe, encoder } = vi.hoisted(() => ({ probe: vi.fn<FfmpegRunner>(), encoder: vi.fn<FfmpegRunner>() }))
vi.mock('../../adapters/gradium/ffmpeg', async importOriginal => ({
  ...await importOriginal<typeof import('../../adapters/gradium/ffmpeg')>(),
  createFfmpegRunner: (options?: { binary?: string }) => options?.binary === 'ffprobe' ? probe : encoder,
}))

const ok = { exitCode: 0, stderr: '', timedOut: false, overflow: false }
const signal = new AbortController().signal
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pilot-video-budget-'))
  vi.stubEnv('DATA_DIR', dir)
})
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); rmSync(dir, { recursive: true, force: true }) })

test.each([[3840, 2160, true], [2160, 3840, true], [3840, 2161, false]] as const)(
  'checks the declared %i by %i camera frame before encoding', async (width, height, accepted) => {
    const metadata = { streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width, height }],
      packets: [{ stream_index: 0, pts_time: '0', duration_time: '1' }], format: { duration: '1' } }
    probe.mockResolvedValue({ ...ok, stdout: Buffer.from(JSON.stringify(metadata)) })
    const result = inspectClip(Buffer.alloc(0), 'video/mp4', signal)
    if (accepted) await expect(result).resolves.toMatchObject({ durationSeconds: 1 })
    else await expect(result).rejects.toMatchObject({ status: 415 })
    const args = probe.mock.calls[0][0]
    expect(args[args.indexOf('-max_pixels') + 1]).toBe(String(maxPilotVideoPixels))
    expect(encoder).not.toHaveBeenCalled()
  },
)

test('scales video on the first pass and applies the same decoder ceiling to legacy media', async () => {
  encoder.mockResolvedValue({ ...ok, stdout: Buffer.from('result') })
  await sanitizePilotMedia(Buffer.alloc(0), 'video/mp4', signal)
  const [args, , limits] = encoder.mock.calls[0]
  expect(args[args.indexOf('-max_pixels') + 1]).toBe(String(maxPilotVideoPixels))
  expect(args[args.indexOf('-vf') + 1]).toContain('min(1280,iw)')
  expect(args[args.indexOf('-filter_threads') + 1]).toBe('1')
  expect(limits.signal).toBe(signal)
})

test('a second process cannot acquire the encoder until a failed job has released it', async () => {
  const lock = join(dir, '.pilot-video-encoder.sqlite')
  const check = () => execFileSync(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1], { timeout: 0 });
    try { db.exec('BEGIN IMMEDIATE'); process.stdout.write('available'); }
    catch (error) { if (error.errcode !== 5) throw error; process.stdout.write('busy'); }
    finally { db.close(); }
  `, lock], { encoding: 'utf8' })
  const neverRun = vi.fn()
  await expect(withPilotVideoEncoder(signal, async () => {
    expect(check()).toBe('busy')
    await expect(withPilotVideoEncoder(signal, neverRun)).rejects.toMatchObject({ status: 429 })
    throw new Error('simulated failed job')
  })).rejects.toMatchObject({ status: 503 })
  expect(check()).toBe('available')
  expect(neverRun).not.toHaveBeenCalled()
})

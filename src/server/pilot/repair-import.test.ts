import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { inspectClip } from './media'
import { prepareRepairImport, repairImportDuration, repairImportMaxBytes, repairImportMaxSeconds, repairImportMime } from './repair-import'

const available = ['ffmpeg', 'ffprobe'].every(binary => spawnSync(binary, ['-version'], {stdio: 'ignore'}).status === 0)
const signal = new AbortController().signal
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, {recursive: true, force: true})
})

function video(filename: string, args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-camera-fixture-'))
  dirs.push(dir)
  const output = join(dir, filename)
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args, output], { timeout: 10_000 })
  return readFileSync(output)
}

const picture = ['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=15']

it('checks the source byte quota, type signature, mismatched declarations and cancellation', async () => {
  expect(() => repairImportMime(Buffer.alloc(repairImportMaxBytes + 1), 'video/mp4')).toThrow(expect.objectContaining({status: 413}))
  expect(() => repairImportMime(Buffer.from('text file'), 'video/quicktime')).toThrow(expect.objectContaining({status: 415}))
  const header = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432','hex')
  expect(() => repairImportMime(header, 'video/webm')).toThrow(expect.objectContaining({status: 415}))
  expect(repairImportMime(header, 'application/octet-stream')).toBe('video/mp4')
  await expect(prepareRepairImport(header, 'video/mp4', AbortSignal.abort())).rejects.toMatchObject({status: 408})
})

it.skipIf(!available)('imports a narrated MOV beyond 30s, drops camera metadata and timecode, and preserves both tracks to the end', async () => {
  const input = video('timed.mov', [...picture, '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=44100',
    '-t', '42', '-c:v', 'libx264', '-c:a', 'aac', '-timecode', '01:10:00:00', '-metadata', 'title=Private camera fixture'])
  expect(input.includes('Private camera fixture')).toBe(true)
  expect(input.includes('tmcd')).toBe(true)
  const result = await prepareRepairImport(input, 'video/quicktime', signal)
  expect(result.mime).toBe('video/mp4')
  expect(result.durationSeconds).toBeCloseTo(42, 0)
  expect(result.bytes.includes('Private camera fixture')).toBe(false)
  expect(result.bytes.includes('tmcd')).toBe(false)
  expect(result.bytes.length).toBeLessThan(16 * 1024 * 1024)
  const saved = join(dirs[0], 'sanitized.mp4')
  writeFileSync(saved, result.bytes)
  const streams = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,duration',
    '-of', 'json', '-i', saved], {encoding: 'utf8'})).streams
  expect(streams.map((s: { codec_name: string }) => s.codec_name)).toEqual(['h264', 'aac'])
  expect(streams.every((s: { duration: string }) => Number(s.duration) >= 41.9)).toBe(true)
}, 15_000)

it.skipIf(!available)('accepts a silent WebM and rejects overlong work and audio-only files', async () => {
  const silent = video('silent.webm', [...picture, '-t', '1', '-c:v', 'libvpx-vp9', '-deadline', 'realtime'])
  const stored = await prepareRepairImport(silent, '', signal)
  expect(stored.mime).toBe('video/mp4')
  expect(stored.durationSeconds).toBeCloseTo(1, 2)
  const overlong = video('long.mp4', ['-f', 'lavfi', '-i', 'color=s=16x16:r=1', '-t', String(repairImportMaxSeconds + 1), '-c:v', 'libx264'])
  await expect(prepareRepairImport(overlong, 'video/mp4', signal)).rejects.toMatchObject({status: 413})
  const audio = video('audio.webm', ['-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1', '-c:a', 'libopus'])
  await expect(repairImportDuration(audio, 'video/webm', signal)).rejects.toMatchObject({status: 415})
})

it.skipIf(!available)('keeps a three-minute phone recording re-importable after AAC priming and MP4 repackaging', async () => {
  const source = video('phone.mp4', ['-f', 'lavfi', '-i', 'color=s=32x32:r=15',
    '-f', 'lavfi', '-i', 'sine=sample_rate=44100', '-t', String(repairImportMaxSeconds), '-c:v', 'libx264', '-c:a', 'aac'])
  const stored = await prepareRepairImport(source, 'video/mp4', signal)
  expect(stored.durationSeconds).toBe(repairImportMaxSeconds)
  await expect(repairImportDuration(stored.bytes, stored.mime, signal)).resolves.toBe(repairImportMaxSeconds)
}, 20_000)

it.skipIf(!available)('keeps the camera and first microphone when cover art and a 181s alternate track are present', async () => {
  video('cover.jpg', ['-f', 'lavfi', '-i', 'color=c=blue:s=32x32:r=1:d=1', '-frames:v', '1', '-c:v', 'mjpeg', '-update', '1'])
  const cover = join(dirs[0], 'cover.jpg')
  const source = video('camera.mp4', [
    '-f', 'lavfi', '-i', 'color=c=red:s=128x64:r=6:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=1200:duration=181',
    '-i', cover, '-map', '3:v', '-map', '1:a', '-map', '0:v', '-map', '2:a',
    '-c:v:0', 'mjpeg', '-disposition:v:0', 'attached_pic', '-c:v:1', 'libx264', '-c:a', 'aac',
  ])
  // MP4 moves attached artwork to the end; the source's camera is absolute stream 1, microphone stream 0.
  expect(await inspectClip(source, 'video/mp4', signal, { maxSeconds: 180 })).toMatchObject({ videoStreamIndex: 1, audioStreamIndex: 0 })
  const { bytes, durationSeconds } = await prepareRepairImport(source, 'video/mp4', signal)
  expect(durationSeconds).toBeCloseTo(3, 0)
  const stored = join(dirs[0], 'camera-clean.mp4')
  writeFileSync(stored, bytes)
  const probe = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json', stored,
  ], { encoding: 'utf8' }))
  expect(probe.streams).toMatchObject([{ codec_name: 'h264', width: 128, height: 64 }, { codec_name: 'aac' }])
  expect(Number(probe.format.duration)).toBeCloseTo(3, 0)
  const sample = execFileSync('ffmpeg', ['-v', 'error', '-ss', '1', '-i', stored, '-map', '0:a:0', '-t', '1',
    '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'])
  let upcrossings = 0
  for (let offset = 2; offset < sample.length; offset += 2) {
    if (sample.readInt16LE(offset - 2) < 0 && sample.readInt16LE(offset) >= 0) upcrossings++
  }
  expect(upcrossings).toBeGreaterThan(435)
  expect(upcrossings).toBeLessThan(445)

  const onlyCover = video('album.mp4', ['-f', 'lavfi', '-i', 'sine=duration=1', '-i', cover,
    '-map', '0:a', '-map', '1:v', '-c:a', 'aac', '-c:v', 'mjpeg', '-disposition:v:0', 'attached_pic'])
  await expect(prepareRepairImport(onlyCover, 'video/mp4', signal)).rejects.toMatchObject({ status: 415 })
  const twoCameras = video('two.mp4', ['-f', 'lavfi', '-i', 'color=s=32x32:r=4:d=1',
    '-map', '0:v', '-map', '0:v', '-c:v', 'libx264'])
  await expect(prepareRepairImport(twoCameras, 'video/mp4', signal)).rejects.toMatchObject({ status: 415 })
}, 15_000)

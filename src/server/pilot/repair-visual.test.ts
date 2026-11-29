import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MediaAnalysis, PerceptionModel } from '@core/contracts'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { processRepairVideo } from './repair-video'
import { createGeminiRepairVisualReader, createRepairVisualReader } from './repair-visual'

const codecs = ['ffmpeg', 'ffprobe'].every(bin => spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0)

function colorOf(jpeg: Uint8Array) {
  const bytes = execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'mjpeg', '-i', 'pipe:0', '-vf', 'scale=1:1', '-c:v', 'rawvideo',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { input: jpeg, timeout: 5_000 })
  return ['red', 'green', 'blue'][bytes.indexOf(Math.max(...bytes))]
}

function assessment(facts: MediaAnalysis['facts']): MediaAnalysis {
  return { verdict: 'normal', suspectedManipulation: false, facts, findings: [], openPoints: [], sameRoom: null }
}

describe.skipIf(!codecs)('repair evidence from decoded footage', () => {
  let dir: string
  let bytes: Buffer
  const signal = new AbortController().signal
  const allow = () => true

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'arbio-repair-context-test-'))
    const path = join(dir, 'three-colours.mp4')
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=2:d=42',
      '-vf', "drawbox=color=blue:t=fill:enable='between(t,15,29)',drawbox=color=lime:t=fill:enable='gte(t,30)'",
      '-metadata', 'title=private fixture metadata', '-c:v', 'libx264', path,
    ])
    bytes = readFileSync(path)
  })
  afterEach(() => vi.unstubAllEnvs())
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

  it('sends only approved pixels, preserving the time of each recognised scene in a silent 42-second clip', async () => {
    const screened: string[] = []
    const analyzeMedia = vi.fn<PerceptionModel['analyzeMedia']>(async input => {
      expect(input.submitted).toHaveLength(2)
      expect(input.narration).toBeUndefined()
      expect(input.submitted.every(item => item.mime === 'image/jpeg')).toBe(true)
      const colors = input.submitted.map(item => colorOf(item.bytes))
      expect(colors).toEqual(['red', 'green'])
      for (const image of input.submitted) expect(Buffer.from(image.bytes).includes('private fixture metadata')).toBe(false)
      return assessment(colors.map((color, i) => ({ key: input.specs[i].key, value: color + '_status_light', confidence: 0.95 })))
    })
    const visual = createRepairVisualReader({ analyzeMedia }, async jpeg => {
      const color = colorOf(jpeg)
      screened.push(color)
      return color !== 'blue'
    })
    const analysis = await processRepairVideo({ bytes, mime: 'video/mp4', durationSeconds: 42, language: 'de', visual, mayAnalyzeFrame: allow })
    expect(screened).toEqual(['red', 'blue', 'green'])
    expect(analyzeMedia).toHaveBeenCalledTimes(1)
    expect(analysis).toMatchObject({
      durationSeconds: 42, narration: 'no_audio', draft: { result: 'unknown', workPerformed: '' },
      visual: { status: 'observed', observations: [
        { atSeconds: 0, label: 'Rote Geräteleuchte sichtbar' },
        { atSeconds: 38, label: 'Grüne Geräteleuchte sichtbar' },
      ] },
    })
  })

  it('makes no model request when permission lapses, the local screen is unavailable or every image is held', async () => {
    const analyzeMedia = vi.fn<PerceptionModel['analyzeMedia']>()
    const input = { bytes, mime: 'video/mp4', durationSeconds: 42, signal }
    const deny = async () => false
    const broken = async (): Promise<boolean> => { throw new Error('screen unavailable') }
    for (const screen of [deny, broken]) {
      const reader = createRepairVisualReader({ analyzeMedia }, screen)
      expect(await reader({ ...input, mayAnalyzeFrame: allow })).toEqual({ status: 'unavailable', observations: [] })
    }
    const reader = createRepairVisualReader({ analyzeMedia }, async () => true)
    expect(await reader(input)).toEqual({ status: 'unavailable', observations: [] })
    expect(await reader({ ...input, mayAnalyzeFrame: deny })).toEqual({ status: 'unavailable', observations: [] })
    expect(analyzeMedia).not.toHaveBeenCalled()
  })

  it('reports visible fixtures and dirt from a work visit without inferring completion from frames', async () => {
    const analyzeMedia = vi.fn<PerceptionModel['analyzeMedia']>(async ({ specs }) => assessment([
      { key: specs[0].key, value: 'sink_and_tap', confidence: 0.96 },
      { key: specs[1].key, value: 'crumbs_on_surface', confidence: 0.97 },
      { key: specs[2].key, value: 'stain_on_surface', confidence: 0.4 },
    ]))
    const visual = createRepairVisualReader({ analyzeMedia }, async () => true)
    const input = { bytes, mime: 'video/mp4', durationSeconds: 42, language: 'de', visual, mayAnalyzeFrame: allow }
    const visit = await processRepairVideo({ ...input, workPhase: 'before' })
    expect(analyzeMedia.mock.calls[0][0].workPhase).toBe('before')
    expect(analyzeMedia.mock.calls[0][0].specs[0].options).toContain('crumbs_on_surface')
    expect(visit).toMatchObject({
      draft: { result: 'unknown', workPerformed: '' },
      visual: { status: 'observed', observations: [
        { atSeconds: 0, label: 'Becken mit Wasserhahn sichtbar' },
        { atSeconds: 19, label: 'Krümel auf der Oberfläche sichtbar' },
      ] },
    })
    const ordinaryRepair = await processRepairVideo(input)
    expect(analyzeMedia.mock.calls[1][0].specs[0].options).not.toContain('crumbs_on_surface')
    expect(ordinaryRepair.visual).toEqual({ status: 'unclear', observations: [] })
  })

  it('keeps uncertain, arbitrary, duplicate and suspicious observations out of the report', async () => {
    const analyzeMedia = vi.fn<PerceptionModel['analyzeMedia']>(async ({ specs }) => assessment([
      { key: specs[0].key, value: 'router password 1234', confidence: 1 },
      { key: specs[1].key, value: 'water_at_fitting', confidence: 0.4 },
      { key: specs[2].key, value: 'housing_open', confidence: 0.98 },
      { key: specs[2].key, value: 'housing_closed', confidence: 0.99 },
    ]))
    const reader = createRepairVisualReader({ analyzeMedia }, async () => true)
    const input = { bytes, mime: 'video/mp4', durationSeconds: 42, signal, mayAnalyzeFrame: allow }
    expect(await reader(input)).toEqual({ status: 'unclear', observations: [] })
    analyzeMedia.mockResolvedValue({
      ...assessment([{ key: 'repair.frame_1', value: 'housing_open', confidence: 1 }]), suspectedManipulation: true,
    })
    expect(await reader(input)).toEqual({ status: 'unclear', observations: [] })
    analyzeMedia.mockResolvedValue({
      ...assessment([{ key: 'repair.frame_1', value: 'housing_closed', confidence: 0.9 },
        { key: 'repair.frame_2', value: 'housing_open', confidence: 0.89 }]), verdict: 'unclear',
    })
    expect(await reader(input)).toEqual({ status: 'observed', observations: [{ atSeconds: 0, label: 'Equipment housing closed' }] })
    analyzeMedia.mockResolvedValue({
      ...assessment([{ key: 'repair.frame_1', value: 'housing_closed', confidence: 1 }]), verdict: 'suspicious',
    })
    expect(await reader(input)).toEqual({ status: 'unclear', observations: [] })
  })

  it('binds real SDK fetches and retries to the current assignment and request signal', async () => {
    const config = { apiKey: randomUUID(), modelFast: 'test', modelStrong: 'test' }
    const input = { bytes, mime: 'video/mp4', durationSeconds: 42 }
    let assigned = true
    const mayAnalyzeFrame = vi.fn(() => assigned)
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      expect(init?.redirect).toBe('error')
      assigned = false
      return new Response('{}', { status: 503 })
    })
    const reader = createGeminiRepairVisualReader(config, { logger, fetch }, async () => true)
    const result = await reader({ ...input, mayAnalyzeFrame, signal })
    expect(result).toEqual({ status: 'unavailable', observations: [] })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(mayAnalyzeFrame.mock.results.some(r => r.value === false)).toBe(true)

    const client = new AbortController()
    fetch.mockImplementation(async (_url, init) => {
      client.abort()
      expect(init?.signal?.aborted).toBe(true)
      throw new Error('fetch cancelled')
    })
    await expect(reader({ ...input, mayAnalyzeFrame: allow, signal: client.signal })).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('preserves narration after second 34 even if the visual service fails', async () => {
    const file = join(dir, 'late-audio.mp4')
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error', '-i', join(dir, 'three-colours.mp4'), '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-af', 'adelay=34000', '-c:v', 'copy', '-c:a', 'aac', file,
    ])
    // Only the recognizer is substituted. All source samples before 34s are silent. Only the real late tone can pass this check.
    const stub = join(dir, 'whisper-fixture')
    writeFileSync(stub, [
      '#!/usr/bin/env node',
      "const pcm = require('node:fs').readFileSync(process.argv.at(-1)).subarray(44);",
      'if (pcm.length >= 3 * 32000 || !pcm.some(n => n !== 0)) process.exit(1);',
      "console.log('I restarted the router.');",
    ].join('\n'), { mode: 0o700 })
    vi.stubEnv('LOCAL_WHISPER_MODEL', 'local-test-fixture')
    vi.stubEnv('LOCAL_WHISPER_BIN', stub)
    const analysis = await processRepairVideo({
      bytes: readFileSync(file), mime: 'video/mp4', durationSeconds: 42,
      visual: async () => { throw new Error('model unavailable') },
    })
    expect(analysis).toMatchObject({ narration: 'extracted', draft: { workPerformed: 'Restarted the router', result: 'unknown' },
      visual: { status: 'unavailable', observations: [] } })
  })
})

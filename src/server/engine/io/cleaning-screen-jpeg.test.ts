import { execFileSync, spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { jpegSize } from '@adapters/gemini/metadata'
import { CLEAN_TINY_JPEG, SAMPLE_PNG } from '@adapters/gemini/media-samples'
import { cleaningScreenJpeg } from './cleaning-screen-jpeg'

it('uses an already screenable raster without another encoding', async () => {
  expect(await cleaningScreenJpeg(CLEAN_TINY_JPEG)).toEqual(CLEAN_TINY_JPEG)
  expect(await cleaningScreenJpeg(new Uint8Array([1, 2, 3]))).toBeUndefined()
})

it.skipIf(spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0)('fits a normal landscape photo into the local image screen', async () => {
  const original = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1600x1200:rate=1',
    '-frames:v', '1', '-threads', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'])
  const checked = await cleaningScreenJpeg(original)
  expect(checked).toBeDefined()
  expect(checked?.byteLength).toBeLessThanOrEqual(400000)
  expect(jpegSize(checked!)).toEqual({ width: 800, height: 600 })
})

it.skipIf(spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0)('turns a validated crew PNG into the JPEG that can be screened and compared', async () => {
  const image = await cleaningScreenJpeg(SAMPLE_PNG, 'image/png')
  expect(image?.subarray(0, 3)).toEqual(new Uint8Array([255, 216, 255]))
  expect(jpegSize(image!)).toEqual({ width: 32, height: 16 })
})

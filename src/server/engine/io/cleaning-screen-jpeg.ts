import { execFile } from 'node:child_process'
import { jpegSize, stripJpegMetadata, stripPngMetadata } from '@adapters/gemini/metadata'

// The local Vision helper checks these bounds before it analyses a raster.
const MAX_BYTES = 400_000
function fits(bytes: Uint8Array) {
  const size = jpegSize(bytes)
  return size && size.width > 0 && size.height > 0 && Math.max(size.width, size.height) <= 1280 &&
    size.width * size.height <= 1_000_000 && bytes.byteLength <= MAX_BYTES
}

/** Keep small photos unchanged after metadata stripping. Downsample a larger JPEG locally in its display orientation. */
export async function cleaningScreenJpeg(source: Uint8Array, mime = 'image/jpeg'): Promise<Uint8Array | undefined> {
  if (source.byteLength > 8 * 1024 * 1024) return
  const jpeg = mime === 'image/jpeg'
  if (!jpeg && mime !== 'image/png') return
  const photo = jpeg ? stripJpegMetadata(source) : stripPngMetadata(source)
  if (!photo) return
  if (jpeg && fits(photo)) return photo
  const resized = await new Promise<Buffer | undefined>(resolve => {
    const child = execFile('ffmpeg', [
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'pipe', '-f', jpeg ? 'mjpeg' : 'png_pipe',
      '-threads', '1', '-max_pixels', '50000000', '-i', 'pipe:0', '-map', '0:v:0', '-an', '-sn', '-dn',
      '-map_metadata', '-1', '-map_chapters', '-1', '-filter_threads', '1',
      '-vf', "scale=w='min(800,iw)':h='min(800,ih)':force_original_aspect_ratio=decrease",
      '-frames:v', '1', '-threads:v', '1', '-q:v', '8', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
    ], { encoding: 'buffer', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: MAX_BYTES,
      env: { PATH: process.env.PATH, LC_ALL: 'C' } }, (error, stdout) => resolve(error ? undefined : stdout))
    child.stdin?.on('error', () => {})
    child.stdin?.end(photo)
  })
  const safe = resized && stripJpegMetadata(resized, {keepOrientation: false})
  return safe && fits(safe) ? safe : undefined
}

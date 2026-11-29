import { createFfmpegRunner, mp4IndexAtEnd } from '../../adapters/gradium/ffmpeg'
import { resolve } from 'node:path'
import { MediaWriterBusyError, withMediaWriterLock } from '../store/media-quota'

const run = createFfmpegRunner()
const encodeWebp = createFfmpegRunner({ binary: 'cwebp' })
const formats = {
  'image/png': ['png_pipe', 'png'],
  'image/jpeg': ['jpeg_pipe', 'mjpeg'],
  'image/webp': ['webp_pipe', 'libwebp'],
  'video/mp4': ['mov', 'libx264'],
  'video/webm': ['matroska', 'libvpx-vp9'],
} as const

export class MediaPreparationError extends Error {
  constructor(readonly status: 408 | 413 | 415 | 429 | 503) { super('Media preparation failed') }
}

export const maxPilotVideoPixels = 3840 * 2160
let videoEncoderBusy = false

/** The main and pilot services share DATA_DIR. Reserve one encoder across both workers. */
export async function withPilotVideoEncoder<T>(signal: AbortSignal, encode: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new MediaPreparationError(408)
  if (videoEncoderBusy) throw new MediaPreparationError(429)
  videoEncoderBusy = true
  try {
    const lock = resolve(process.env.DATA_DIR || process.env.PILOT_DATA_DIR || './var', '.pilot-video-encoder.sqlite')
    return await withMediaWriterLock(lock, encode, { waitMs: 3000, signal })
  } catch (error) {
    if (signal.aborted) throw new MediaPreparationError(408)
    if (error instanceof MediaWriterBusyError) throw new MediaPreparationError(429)
    if (error instanceof MediaPreparationError) throw error
    throw new MediaPreparationError(503)
  } finally { videoEncoderBusy = false }
}

// EXIF orientation is a single inline SHORT in the primary TIFF directory.
// Offsets are relative to this metadata block, never to the surrounding photo.
function tiffOrientation(block: Buffer): number | undefined {
  if (block.subarray(0, 6).equals(Buffer.from('Exif\0\0'))) block = block.subarray(6)
  if (block.length < 8) return
  const magic = block.readUInt32BE(0)
  if (magic !== 0x49492a00 && magic !== 0x4d4d002a) return
  const little = magic === 0x49492a00
  const short = (at: number) => little ? block.readUInt16LE(at) : block.readUInt16BE(at)
  const long = (at: number) => little ? block.readUInt32LE(at) : block.readUInt32BE(at)
  const ifd = long(4)
  if (ifd < 8 || ifd + 2 > block.length) return
  const end = ifd + 2 + short(ifd) * 12
  if (end > block.length) return
  for (let at = ifd + 2; at < end; at += 12) {
    if (short(at) === 0x0112 && short(at + 2) === 3 && long(at + 4) === 1) {
      const value = short(at + 8)
      if (value >= 1 && value <= 8) return value
    }
  }
}

function photoOrientation(bytes: Buffer, mime: string): number | undefined {
  if (mime === 'image/jpeg') {
    if (bytes.length < 2 || bytes.readUInt16BE(0) !== 0xffd8) return
    let at = 2
    while (at < bytes.length && bytes[at] === 0xff) {
      while (at < bytes.length && bytes[at] === 0xff) at++
      const marker = bytes[at++]
      if (marker === 0xda || marker === 0xd9 || at + 2 > bytes.length) return
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      const length = bytes.readUInt16BE(at)
      if (length < 2 || at + length > bytes.length) return
      if (marker === 0xe1 && bytes.toString('latin1', at + 2, at + 8) === 'Exif\0\0' && length >= 8) {
        const value = tiffOrientation(bytes.subarray(at + 8, at + length))
        if (value) return value
      }
      at += length
    }
    return
  }
  const png = mime === 'image/png'
  if (!png && (mime !== 'image/webp' || bytes.length < 12 || bytes.toString('ascii', 8, 12) !== 'WEBP')) return
  const limit = png ? bytes.length : Math.min(bytes.length, bytes.readUInt32LE(4) + 8)
  for (let at = png ? 8 : 12; at + 8 <= limit;) {
    const length = png ? bytes.readUInt32BE(at) : bytes.readUInt32LE(at + 4)
    const end = at + 8 + length
    const next = end + (png ? 4 : length % 2) // PNG CRC or RIFF padding
    if (next > limit) return
    const tag = png ? at + 4 : at
    if (bytes.toString('latin1', tag, tag + 4) === (png ? 'eXIf' : 'EXIF')) {
      const value = tiffOrientation(bytes.subarray(at + 8, end))
      if (value) return value
    }
    at = next
  }
}

const orientationFilters = ['', '', 'hflip', 'hflip,vflip', 'vflip', 'transpose=cclock_flip',
  'transpose=clock', 'transpose=clock_flip', 'transpose=cclock']

/** Rebuild from decoded picture/sound only. Copying compressed packets could carry EXIF or camera side data. */
export async function sanitizePilotMedia(bytes: Buffer, mime: string, signal: AbortSignal, maxPixels = 50_000_000): Promise<Buffer> {
  if (!Object.hasOwn(formats, mime)) throw new MediaPreparationError(415)
  if (signal.aborted) throw new MediaPreparationError(408)
  const [demuxer, encoder] = formats[mime as keyof typeof formats]
  const mp4 = mime === 'video/mp4', video = mime.startsWith('video/')
  const seek = mp4 && mp4IndexAtEnd(bytes)
  // Still-image autorotation depends on the FFmpeg version and demuxer. Apply the tag exactly once.
  const orientation = video ? '' : orientationFilters[photoOrientation(bytes, mime) ?? 1]
  const filters = (size?: number) => {
    const scale = size && `scale=w='min(${size},iw)':h='min(${size},ih)':force_original_aspect_ratio=decrease${video ? ':force_divisible_by=2' : ''}`
    return [orientation, scale, 'sidedata=mode=delete'].filter(Boolean).join(',')
  }
  const args = [
    '-nostdin', '-loglevel', 'error', '-xerror', '-protocol_whitelist', seek ? 'cache,pipe' : 'pipe',
    '-f', demuxer, '-max_pixels', String(video ? Math.min(maxPixels, maxPilotVideoPixels) : maxPixels), '-threads', '2', ...(mp4 ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    ...(seek ? ['-read_ahead_limit', String(bytes.length)] : []), ...(video ? [] : ['-noautorotate']), '-i', seek ? 'cache:pipe:0' : 'pipe:0',
    '-map', '0:v:0', ...(video ? ['-map', '0:a:0?'] : []),
    '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1', '-sn', '-dn',
    '-filter_threads', '1', '-vf', filters(video ? 1280 : undefined), '-c:v', encoder, '-threads:v', '2', '-fflags', '+bitexact',
  ]
  if (video) {
    args.push('-af', 'asidedata=mode=delete', '-ac', '2', '-b:a', '96k')
    if (mp4) args.push('-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4')
    else args.push('-deadline', 'realtime', '-cpu-used', '8', '-crf', '30', '-b:v', '0', '-c:a', 'libopus', '-f', 'webm')
  } else {
    if (mime === 'image/webp') args.push('-lossless', '1')
    if (mime === 'image/jpeg') args.push('-q:v', '2')
    args.push('-frames:v', '1', '-f', 'image2pipe')
  }
  const limits = { timeoutMs: 30_000, maxOutputBytes: (video ? 16 : 8) * 1024 * 1024, signal }
  const checked = (result: Awaited<ReturnType<typeof run>>) => {
    if (signal.aborted || result.timedOut) throw new MediaPreparationError(408)
    if (result.overflow) throw new MediaPreparationError(413)
    if (/Unknown encoder|No such filter/.test(result.stderr)) throw new MediaPreparationError(503)
    if (result.exitCode !== 0 || !result.stdout.length) throw new MediaPreparationError(415)
    return Buffer.from(result.stdout)
  }
  const unavailable = () => { throw new MediaPreparationError(signal.aborted ? 408 : 503) }
  async function encode(options: string[]) {
    const result = await run([...options, 'pipe:1'], bytes, limits).catch(unavailable)
    if (!result.overflow || signal.aborted) return result
    // A phone's original codec can compress better than the sanitized format.
    const smaller = [...options]
    smaller[smaller.indexOf('-vf') + 1] = filters(video ? 960 : 1280)
    if (video) {
      if (!mp4) smaller[smaller.indexOf('-b:v') + 1] = '2200k'
      smaller.push('-maxrate:v','2800k','-bufsize:v','1000k')
    }
    return run([...smaller,'pipe:1'], bytes, limits).catch(unavailable)
  }
  const result = video ? await withPilotVideoEncoder(signal, () => encode(args)) : await encode(args)
  if (mime !== 'image/webp' || !/Unknown encoder ['"]libwebp['"]/.test(result.stderr)) return checked(result)
  // Some minimal ffmpeg builds ship a WebP decoder only. Use the local reference encoder for those builds.
  const pngArgs = [...args]
  pngArgs[pngArgs.indexOf('-c:v') + 1] = 'png'
  pngArgs.splice(pngArgs.indexOf('-lossless'), 2)
  const png = checked(await encode(pngArgs))
  return checked(await encodeWebp(['-quiet', '-lossless', '-metadata', 'none', '-o', '-', '--', '-'], png, limits).catch(unavailable))
}

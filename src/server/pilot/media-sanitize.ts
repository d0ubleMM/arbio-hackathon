import { createFfmpegRunner, mp4IndexAtEnd } from '../../adapters/gradium/ffmpeg'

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
  constructor(readonly status: 408 | 413 | 415 | 503) { super('Media preparation failed') }
}

/** Rebuild from decoded picture/sound only. Copying compressed packets could carry EXIF or camera side data. */
export async function sanitizePilotMedia(bytes: Buffer, mime: string, signal: AbortSignal): Promise<Buffer> {
  if (!Object.hasOwn(formats, mime)) throw new MediaPreparationError(415)
  if (signal.aborted) throw new MediaPreparationError(408)
  const [demuxer, encoder] = formats[mime as keyof typeof formats]
  const mp4 = mime === 'video/mp4', video = mime.startsWith('video/')
  const seek = mp4 && mp4IndexAtEnd(bytes)
  const args = [
    '-nostdin', '-loglevel', 'error', '-xerror', '-protocol_whitelist', seek ? 'cache,pipe' : 'pipe',
    '-f', demuxer, '-max_pixels', '50000000', '-threads', '2', ...(mp4 ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    ...(seek ? ['-read_ahead_limit', String(bytes.length)] : []), '-i', seek ? 'cache:pipe:0' : 'pipe:0',
    '-map', '0:v:0', ...(video ? ['-map', '0:a:0?'] : []),
    '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1', '-sn', '-dn',
    '-vf', 'sidedata=mode=delete', '-c:v', encoder, '-threads:v', '2', '-fflags', '+bitexact',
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
  const limits = { timeoutMs: 30_000, maxOutputBytes: (video ? 16 : 8) * 1024 * 1024 }
  const checked = (result: Awaited<ReturnType<typeof run>>) => {
    if (signal.aborted || result.timedOut) throw new MediaPreparationError(408)
    if (result.overflow) throw new MediaPreparationError(413)
    if (/Unknown encoder|No such filter/.test(result.stderr)) throw new MediaPreparationError(503)
    if (result.exitCode !== 0 || !result.stdout.length) throw new MediaPreparationError(415)
    return Buffer.from(result.stdout)
  }
  const unavailable = () => { throw new MediaPreparationError(503) }
  async function encode(options: string[]) {
    const result = await run([...options, 'pipe:1'], bytes, limits).catch(unavailable)
    if (!result.overflow || signal.aborted) return result
    // A phone's original codec can compress better than the sanitized format. Only oversized output is resized.
    const smaller = [...options]
    smaller[smaller.indexOf('-vf') + 1] = "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease" +
      (video ? ':force_divisible_by=2' : '') + ',sidedata=mode=delete'
    if (video) {
      if (!mp4) smaller[smaller.indexOf('-b:v') + 1] = '2200k'
      smaller.push('-maxrate:v','2800k','-bufsize:v','1000k')
    }
    return run([...smaller,'pipe:1'], bytes, limits).catch(unavailable)
  }
  const result = await encode(args)
  if (mime !== 'image/webp' || !/Unknown encoder ['"]libwebp['"]/.test(result.stderr)) return checked(result)
  // Some minimal ffmpeg builds ship a WebP decoder only. Use the local reference encoder for those builds.
  const pngArgs = [...args]
  pngArgs[pngArgs.indexOf('-c:v') + 1] = 'png'
  pngArgs.splice(pngArgs.indexOf('-lossless'), 2)
  const png = checked(await encode(pngArgs))
  return checked(await encodeWebp(['-quiet', '-lossless', '-metadata', 'none', '-o', '-', '--', '-'], png, limits).catch(unavailable))
}

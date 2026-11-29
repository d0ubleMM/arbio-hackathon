import { createFfmpegRunner, mp4IndexAtEnd } from '../../adapters/gradium/ffmpeg'
import { repairImportMaxBytes, repairImportMaxSeconds } from '../../shared/repair-import'
import { createUploadValidator } from '../security/upload-validator'
import { inspectClip, InvalidMedia } from './media'
import { maxPilotVideoPixels, MediaPreparationError, withPilotVideoEncoder } from './media-sanitize'

export { repairImportMaxBytes, repairImportMaxSeconds }
type SourceMime = 'video/mp4' | 'video/quicktime' | 'video/webm'

const runFfmpeg = createFfmpegRunner()
const validator = createUploadValidator({ maxUploadBytes: repairImportMaxBytes })
const maxStoredBytes = 16 * 1024 * 1024

export function repairImportMime(bytes: Buffer, declaredMime: string): SourceMime {
  const supplied = declaredMime.split(';')[0].trim().toLowerCase()
  const mime = supplied === 'video/x-m4v' ? 'video/mp4' : supplied
  const checked = validator.validate({ bytes, declaredMime: mime, kind: 'video' })
  if (!checked.ok) throw new MediaPreparationError(checked.reason === 'too_large' ? 413 : 415)
  if (checked.mime !== 'video/mp4' && checked.mime !== 'video/quicktime' && checked.mime !== 'video/webm')
    throw new MediaPreparationError(415)
  if (mime && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream' && mime !== checked.mime)
    throw new MediaPreparationError(415)
  return checked.mime
}

async function inspectRepairImport(bytes: Buffer, mime: string, signal: AbortSignal) {
  try {
    // Include a little codec framing headroom for, e.g., AAC priming on a three-minute recording.
    const probe = await inspectClip(bytes, mime, signal, { maxSeconds: repairImportMaxSeconds + 0.1 })
    return { ...probe, durationSeconds: Math.min(probe.durationSeconds, repairImportMaxSeconds) }
  } catch (error) {
    if (error instanceof InvalidMedia && (error.status === 408 || error.status === 413 || error.status === 503))
      throw new MediaPreparationError(error.status)
    throw new MediaPreparationError(415)
  }
}

export async function repairImportDuration(bytes: Buffer, mime: string, signal: AbortSignal) {
  return (await inspectRepairImport(bytes, mime, signal)).durationSeconds
}

/** Preserve the whole visit clip in a bounded, streamable MP4. Decode only the first camera and microphone tracks. */
export async function prepareRepairImport(bytes: Buffer, declaredMime: string, signal: AbortSignal) {
  if (signal.aborted) throw new MediaPreparationError(408)
  const source = repairImportMime(bytes, declaredMime)
  const { durationSeconds, videoStreamIndex, audioStreamIndex } = await inspectRepairImport(bytes, source, signal)
  const mov = source !== 'video/webm'
  const seek = mov && mp4IndexAtEnd(bytes)
  const audioBitrate = 64_000
  // Reserve room for mux overhead and short-term encoder variation, including at the longest accepted duration.
  const videoBitrate = Math.min(2_000_000, Math.floor(maxStoredBytes * 8 * 0.82 / durationSeconds) - audioBitrate)
  const args = [
    '-nostdin', '-loglevel', 'error', '-xerror', '-protocol_whitelist', seek ? 'cache,pipe' : 'pipe',
    '-f', mov ? 'mov' : 'matroska', '-max_pixels', String(maxPilotVideoPixels), '-threads', '2',
    ...(mov ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    ...(seek ? ['-read_ahead_limit', String(bytes.length)] : []), '-i', seek ? 'cache:pipe:0' : 'pipe:0',
    '-map', `0:${videoStreamIndex}`, ...(audioStreamIndex === undefined ? [] : ['-map', `0:${audioStreamIndex}`]),
    '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1', '-sn', '-dn',
    '-filter_threads', '1', '-vf', "fps=15:eof_action=pass,scale=w='min(960,iw)':h='min(960,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,sidedata=mode=delete",
    '-c:v', 'libx264', '-threads:v', '2', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '23',
    // MP4 fragmentation with B-frames shifts the starting timestamp on every import.
    '-maxrate:v', String(videoBitrate), '-bufsize:v', String(videoBitrate), '-g', '45', '-bf', '0',
    '-af', 'asidedata=mode=delete', '-c:a', 'aac', '-ac', '1', '-ar', '44100', '-b:a', String(audioBitrate),
    '-fflags', '+bitexact', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
  ]
  const result = await withPilotVideoEncoder(signal, () => runFfmpeg(args, bytes, { timeoutMs: 75_000, maxOutputBytes: maxStoredBytes, signal }).catch(() => {
    throw new MediaPreparationError(signal.aborted ? 408 : 503)
  }))
  if (signal.aborted || result.timedOut) throw new MediaPreparationError(408)
  if (result.overflow) throw new MediaPreparationError(413)
  if (/Unknown encoder|No such filter/.test(result.stderr)) throw new MediaPreparationError(503)
  if (result.exitCode !== 0 || !result.stdout.length) throw new MediaPreparationError(415)
  return { bytes: Buffer.from(result.stdout.buffer, result.stdout.byteOffset, result.stdout.byteLength), mime: 'video/mp4' as const, durationSeconds }
}

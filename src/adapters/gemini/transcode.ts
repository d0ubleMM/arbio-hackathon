import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GeminiError } from './errors'

/**
 * Re-encodes media with ffmpeg, for two cases:
 *
 * - a video the API rejected becomes H.264 pictures in an MP4 container. The known case is the native
 *   iPhone camera: a .mov with a spatial-audio stream ('apac') fails with a bare HTTP 400 and works after
 *   conversion (verify-gemini.json, G4b and the list of missed points);
 * - a HEIC or HEIF photo becomes a JPEG, because this adapter has no way to take the metadata out of that
 *   container (metadata.ts). The caller still passes the result through the JPEG stripper.
 *
 * The input comes from guests and craftsmen and is untrusted, so ffmpeg is fenced in the same way as in
 * the engine's media tools (src/server/engine/io/media-tools.ts):
 * - an argument array, never a shell, the caller's deadline (the process is killed when it passes), and an
 *   environment with nothing but PATH: the server's own environment carries API keys;
 * - files in a fresh private temporary directory that is removed afterwards, however the run ends;
 * - input only through the file protocol and only from real media containers, so a file posing as a
 *   playlist or a concat script cannot make ffmpeg open other files or network addresses;
 * - only the pictures are re-encoded: no sound track (the model gets frames only, see media.ts), no
 *   subtitles, data tracks, container metadata (capture location, device names) or chapters.
 */

export interface TranscodeInput {
  bytes: Uint8Array
  mime: string
}

export interface TranscodeOutput {
  bytes: Uint8Array
  /** video/mp4 for a video, image/jpeg for a photo. */
  mime: 'video/mp4' | 'image/jpeg'
}

export type Transcoder = (input: TranscodeInput, signal: AbortSignal) => Promise<TranscodeOutput>

/** What actually starts the process. Injectable so that tests can check the arguments without ffmpeg. */
export type ProcessRunner = (command: string, args: string[], signal: AbortSignal) => Promise<{ exitCode: number | null }>

export interface FfmpegOptions {
  /** Default: "ffmpeg" from PATH. */
  ffmpegPath?: string
  run?: ProcessRunner
}

/** A guest clip is short; anything larger than this is not worth re-encoding on a request path. */
export const MAX_TRANSCODE_INPUT_BYTES = 200 * 1024 * 1024
// ffmpeg can exit successfully at its file limit. The muxer limit must exceed the size we accept.
const MAX_VIDEO_OUTPUT_BYTES = 200 * 1024 * 1024
const MAX_IMAGE_OUTPUT_BYTES = 32 * 1024 * 1024

/** Demuxers ffmpeg may use for a video: real video containers only (no playlists, scripts, image sequences or devices). */
export const VIDEO_INPUT_FORMATS = 'mov,matroska,avi,asf,mpegts,mpeg'
/** HEIC and HEIF are ISO media files; ffmpeg reads them with the same demuxer as MP4 and QuickTime. */
export const IMAGE_INPUT_FORMATS = 'mov'
/** A decoder refuses frames with more pixels than this (a 48-megapixel phone photo passes). */
const MAX_PIXELS = 50_000_000

const VIDEO_EXTENSIONS: Record<string, string> = {
  'video/mov': '.mov',
  'video/quicktime': '.mov',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/3gpp': '.3gp',
  'video/mpeg': '.mpg',
  'video/avi': '.avi',
  'video/x-msvideo': '.avi',
}

/** The photo types this converter takes. Other picture types are refused: nothing here vouches for their demuxers. */
const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/heic': '.heic',
  'image/heif': '.heif',
}

function inputArgs(inputPath: string, formats: string): string[] {
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-format_whitelist', formats, '-max_pixels', String(MAX_PIXELS), '-i', inputPath]
}

/** The pictures of the first video track as H.264 in MP4. The sound track never goes along. */
export function ffmpegArgs(inputPath: string, outputPath: string): string[] {
  return [
    ...inputArgs(inputPath, VIDEO_INPUT_FORMATS),
    '-map',
    '0:v:0',
    '-an',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-pix_fmt',
    'yuv420p',
    // H.264 with yuv420p needs even dimensions.
    '-vf',
    'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-fflags',
    '+bitexact',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    '-fs',
    String(MAX_VIDEO_OUTPUT_BYTES + 1),
    outputPath,
  ]
}

/**
 * One JPEG from a HEIC or HEIF photo. ffmpeg picks the main picture and turns it upright as the container
 * says, so the result needs no orientation field. No stream is mapped and no filter is given on purpose:
 * a phone stores the picture as a grid of tiles, ffmpeg puts them together with a filter graph of its own,
 * and it refuses a second one for the same output (checked with ffmpeg 8.1).
 */
export function ffmpegImageArgs(inputPath: string, outputPath: string): string[] {
  return [
    ...inputArgs(inputPath, IMAGE_INPUT_FORMATS),
    '-an',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-frames:v',
    '1',
    '-c:v',
    'mjpeg',
    '-q:v',
    '3',
    '-fflags',
    '+bitexact',
    '-f',
    'image2',
    '-update',
    '1',
    '-fs',
    String(MAX_IMAGE_OUTPUT_BYTES + 1),
    outputPath,
  ]
}

/**
 * Starts the process without a shell and with an environment of its own: PATH to find the binary, a fixed
 * locale, and nothing else of what the server holds. Output is discarded: it can contain file metadata.
 */
export const spawnProcess: ProcessRunner = (command, args, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new GeminiError('timeout'))
      return
    }
    const child = spawn(command, args, {
      shell: false,
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
      env: { PATH: process.env.PATH ?? '', LC_ALL: 'C' },
    })
    const onAbort = (): void => {
      child.kill('SIGKILL')
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.once('error', () => {
      signal.removeEventListener('abort', onAbort)
      reject(new GeminiError('bad_request', { code: 'transcoder_unavailable' }))
    })
    child.once('close', (exitCode) => {
      signal.removeEventListener('abort', onAbort)
      if (signal.aborted) reject(new GeminiError('timeout'))
      else resolve({ exitCode })
    })
  })

interface Job {
  inputName: string
  outputName: string
  mime: TranscodeOutput['mime']
  maxOutputBytes: number
  args: (inputPath: string, outputPath: string) => string[]
}

function jobFor(mime: string): Job | undefined {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (base.startsWith('video/')) {
    const extension = Object.hasOwn(VIDEO_EXTENSIONS, base) ? VIDEO_EXTENSIONS[base] : undefined
    return { inputName: `input${extension ?? '.bin'}`, outputName: 'output.mp4', mime: 'video/mp4', maxOutputBytes: MAX_VIDEO_OUTPUT_BYTES, args: ffmpegArgs }
  }
  const extension = Object.hasOwn(IMAGE_EXTENSIONS, base) ? IMAGE_EXTENSIONS[base] : undefined
  if (extension === undefined) return undefined
  return { inputName: `input${extension}`, outputName: 'output.jpg', mime: 'image/jpeg', maxOutputBytes: MAX_IMAGE_OUTPUT_BYTES, args: ffmpegImageArgs }
}

export function createFfmpegTranscoder(options: FfmpegOptions = {}): Transcoder {
  const command = options.ffmpegPath ?? 'ffmpeg'
  const run = options.run ?? spawnProcess
  return async (input, signal) => {
    const job = jobFor(input.mime)
    if (job === undefined || input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_TRANSCODE_INPUT_BYTES) throw transcodeFailed()
    // mkdtemp creates the directory with owner-only access.
    const dir = await mkdtemp(join(tmpdir(), 'gemini-transcode-'))
    try {
      const inputPath = join(dir, job.inputName)
      const outputPath = join(dir, job.outputName)
      await writeFile(inputPath, input.bytes, { mode: 0o600 })
      const result = await run(command, job.args(inputPath, outputPath), signal)
      if (result.exitCode !== 0) throw transcodeFailed()
      const output = await stat(outputPath)
      if (!output.isFile() || output.size === 0 || output.size > job.maxOutputBytes) throw transcodeFailed()
      const bytes = new Uint8Array(await readFile(outputPath))
      return { bytes, mime: job.mime }
    } catch (error) {
      if (error instanceof GeminiError) throw error
      throw transcodeFailed()
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

function transcodeFailed(): GeminiError {
  return new GeminiError('bad_request', { code: 'transcode_failed' })
}

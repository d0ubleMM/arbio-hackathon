import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GeminiError } from './errors'

/**
 * Re-encodes a video the API rejected into H.264 video and AAC audio in an MP4 container. The known case
 * is the native iPhone camera: a .mov with a spatial-audio stream ('apac') fails with a bare HTTP 400 and
 * works after conversion (verify-gemini.json, G4b and the list of missed points).
 *
 * ffmpeg runs with an argument array and no shell, on files in a private temporary directory that is
 * removed afterwards. Metadata (capture location, device names) is stripped on the way.
 */

export interface TranscodeInput {
  bytes: Uint8Array
  mime: string
}

export interface TranscodeOutput {
  bytes: Uint8Array
  mime: 'video/mp4'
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
const MAX_INPUT_BYTES = 200 * 1024 * 1024

const EXTENSIONS: Record<string, string> = {
  'video/mov': '.mov',
  'video/quicktime': '.mov',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/3gpp': '.3gp',
  'video/mpeg': '.mpg',
  'video/avi': '.avi',
  'video/x-msvideo': '.avi',
}

/**
 * The ffmpeg arguments. With audio, the first audio stream is kept if there is one ("?" makes it optional).
 * Without audio, the sound track is dropped: the fallback for audio codecs ffmpeg cannot decode.
 */
export function ffmpegArgs(inputPath: string, outputPath: string, withAudio: boolean): string[] {
  const audio = withAudio ? ['-map', '0:a:0?', '-c:a', 'aac', '-b:a', '128k', '-ac', '2'] : ['-an']
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-y',
    '-i',
    inputPath,
    '-map',
    '0:v:0',
    ...audio,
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
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    outputPath,
  ]
}

/** Starts the process without a shell. Output is discarded: it can contain file metadata. */
export const spawnProcess: ProcessRunner = (command, args, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new GeminiError('timeout'))
      return
    }
    const child = spawn(command, args, { shell: false, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true })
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

export function createFfmpegTranscoder(options: FfmpegOptions = {}): Transcoder {
  const command = options.ffmpegPath ?? 'ffmpeg'
  const run = options.run ?? spawnProcess
  return async (input, signal) => {
    if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_INPUT_BYTES) throw transcodeFailed()
    const dir = await mkdtemp(join(tmpdir(), 'gemini-transcode-'))
    try {
      const inputPath = join(dir, `input${extensionFor(input.mime)}`)
      const outputPath = join(dir, 'output.mp4')
      await writeFile(inputPath, input.bytes, { mode: 0o600 })
      const first = await run(command, ffmpegArgs(inputPath, outputPath, true), signal)
      if (first.exitCode !== 0) {
        // Most often an audio codec ffmpeg cannot decode: the pictures are what the model looks at.
        const second = await run(command, ffmpegArgs(inputPath, outputPath, false), signal)
        if (second.exitCode !== 0) throw transcodeFailed()
      }
      const bytes = new Uint8Array(await readFile(outputPath))
      if (bytes.byteLength === 0) throw transcodeFailed()
      return { bytes, mime: 'video/mp4' }
    } catch (error) {
      if (error instanceof GeminiError) throw error
      throw transcodeFailed()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}

function extensionFor(mime: string): string {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  return EXTENSIONS[base] ?? '.bin'
}

function transcodeFailed(): GeminiError {
  return new GeminiError('bad_request', { code: 'transcode_failed' })
}

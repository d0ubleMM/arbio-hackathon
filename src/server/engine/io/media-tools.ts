import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Local media preparation with ffmpeg: the sound track of a recording for transcription, and a video without
 * sound and container metadata for the model (the narration goes to the model separately, as redacted text).
 *
 * The media comes from guests and craftsmen and is untrusted, so ffmpeg is fenced in:
 * - an argument array, never a shell, a hard time limit, and an environment with nothing but PATH (the
 *   server's own environment carries API keys);
 * - files in a fresh private temporary directory that is removed afterwards, however the run ends;
 * - input only through the file protocol and only from real media containers, so a file posing as a playlist
 *   or a concat script cannot make ffmpeg open other files or network addresses;
 * - the video is re-encoded, not copied: only the pictures of the first video track survive, without sound,
 *   subtitles, data tracks, container metadata (such as the QuickTime location atom) and chapters.
 */

export type ToolResult = { ok: true; bytes: Uint8Array; mime: string } | { ok: false; reason: 'unavailable' | 'failed' }

export interface MediaTools {
  /** 16 kHz mono WAV of the recording's sound track; with maxSeconds, at most that much of it. */
  extractAudio(input: { bytes: Uint8Array; mime: string; maxSeconds?: number }): Promise<ToolResult>
  /** The pictures of the video as H.264 in MP4, without sound track, metadata and chapters. */
  stripVideo(input: { bytes: Uint8Array; mime: string }): Promise<ToolResult>
}

/** Runs ffmpeg once. 'unavailable': the binary could not be started. Injectable so that tests never start ffmpeg. */
export type CommandRunner = (binary: string, args: readonly string[], options: { timeoutMs: number }) => Promise<'ok' | 'unavailable' | 'failed'>

export interface FfmpegToolsOptions {
  /** Looked up on PATH. Default "ffmpeg". */
  binary?: string
  runner?: CommandRunner
  timeoutMs?: number
  /**
   * The longest stretch of video that is re-encoded and sent on (the policy's media.maxVideoSeconds). The
   * duration an upload declares is not trusted: a long video declared as short is cut here.
   */
  maxVideoSeconds?: number
}

const TIME_LIMIT_MS = 60_000
const MAX_OUTPUT_BYTES = 200 * 1024 * 1024

/** Demuxers ffmpeg may use: real audio and video containers only (no playlists, scripts, image sequences or devices). */
export const INPUT_FORMATS = 'mov,matroska,ogg,wav,w64,mp3,aac,flac,amr,caf,aiff,avi,asf,mpegts,mpeg'

const INPUT_EXTENSION: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
}

const QUIET = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']

function inputArgs(inPath: string): string[] {
  return [...QUIET, '-protocol_whitelist', 'file', '-format_whitelist', INPUT_FORMATS, '-i', inPath]
}

/** Output option: stop after this many seconds. Nothing for a missing or unusable limit. */
export function durationLimit(seconds: number | undefined): string[] {
  return seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? ['-t', String(Math.ceil(seconds))] : []
}

/** The first sound track as 16 kHz mono PCM in WAV, nothing else. */
export function audioArgs(inPath: string, outPath: string, maxSeconds?: number): string[] {
  return [
    ...inputArgs(inPath),
    ...durationLimit(maxSeconds),
    '-map', '0:a:0', '-vn', '-sn', '-dn',
    '-map_metadata', '-1',
    '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    '-f', 'wav', outPath,
  ]
}

/** The pictures of the first video track, re-encoded: no sound, no metadata, no chapters, even dimensions. */
export function videoArgs(inPath: string, outPath: string, maxSeconds?: number): string[] {
  return [
    ...inputArgs(inPath),
    ...durationLimit(maxSeconds),
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-map_metadata', '-1', '-map_chapters', '-1',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-fflags', '+bitexact',
    '-movflags', '+faststart',
    '-f', 'mp4', outPath,
  ]
}

export const runFfmpeg: CommandRunner = (binary, args, options) =>
  new Promise(resolve => {
    execFile(
      binary,
      [...args],
      {
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        shell: false,
        env: { PATH: process.env.PATH ?? '', LC_ALL: 'C' },
      },
      error => {
        if (error === null) return resolve('ok')
        resolve(error.code === 'ENOENT' ? 'unavailable' : 'failed')
      },
    )
  })

interface Settings {
  binary: string
  runner: CommandRunner
  timeoutMs: number
  maxVideoSeconds?: number
}

async function withTempFiles(
  settings: Settings,
  input: { bytes: Uint8Array; mime: string },
  output: { extension: string; mime: string },
  argsFor: (inPath: string, outPath: string) => string[],
): Promise<ToolResult> {
  let dir: string | undefined
  try {
    // mkdtemp creates the directory with owner-only access.
    dir = await mkdtemp(join(tmpdir(), 'engine-media-'))
    const inPath = join(dir, `in.${INPUT_EXTENSION[input.mime] ?? 'bin'}`)
    const outPath = join(dir, `out.${output.extension}`)
    await writeFile(inPath, input.bytes, { mode: 0o600 })
    const status = await settings.runner(settings.binary, argsFor(inPath, outPath), { timeoutMs: settings.timeoutMs })
    if (status !== 'ok') return { ok: false, reason: status }
    const bytes = await readFile(outPath)
    if (bytes.length === 0 || bytes.length > MAX_OUTPUT_BYTES) return { ok: false, reason: 'failed' }
    return { ok: true, bytes: new Uint8Array(bytes), mime: output.mime }
  } catch {
    return { ok: false, reason: 'failed' }
  } finally {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** A string argument is the binary, as before. */
export function createFfmpegTools(options: string | FfmpegToolsOptions = {}): MediaTools {
  const given = typeof options === 'string' ? { binary: options } : options
  const settings: Settings = {
    binary: given.binary ?? 'ffmpeg',
    runner: given.runner ?? runFfmpeg,
    timeoutMs: given.timeoutMs ?? TIME_LIMIT_MS,
    ...(given.maxVideoSeconds === undefined ? {} : { maxVideoSeconds: given.maxVideoSeconds }),
  }
  return {
    extractAudio: input => withTempFiles(settings, input, { extension: 'wav', mime: 'audio/wav' }, (inPath, outPath) => audioArgs(inPath, outPath, input.maxSeconds)),
    stripVideo: input => withTempFiles(settings, input, { extension: 'mp4', mime: 'video/mp4' }, (inPath, outPath) => videoArgs(inPath, outPath, settings.maxVideoSeconds)),
  }
}

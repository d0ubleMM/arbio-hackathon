import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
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
 *   subtitles, data tracks, container metadata (such as the QuickTime location atom) and chapters;
 * - a small file can hold huge frames (a 50 KB clip of 4096x4096 pictures costs gigabytes to decode). The
 *   container is asked first what it holds (ffprobe), and oversized pictures or absurd lengths are refused before
 *   anything is decoded; the decoder itself is held to the same picture size, two threads, a length and an
 *   output size, and the pictures are scaled down to what a model needs;
 * - only the demuxer that belongs to the validated type may open the file: an "MP3" that is another container
 *   behind an ID3 tag is refused.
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

/** What a container says it holds. Read before anything is decoded. */
export interface MediaFacts {
  width?: number
  height?: number
  durationSeconds?: number
}

/** Runs ffprobe once and returns what it printed. Injectable so that tests never start ffprobe. */
export type ProbeRunner = (binary: string, args: readonly string[], options: { timeoutMs: number }) => Promise<{ status: 'ok' | 'unavailable' | 'failed'; stdout: string }>

export interface FfmpegToolsOptions {
  /** Looked up on PATH. Default "ffmpeg". */
  binary?: string
  runner?: CommandRunner
  /** Default "ffprobe". */
  probeBinary?: string
  /**
   * Asks the container for picture size and length. Default: ffprobe, unless a runner was injected (then no
   * probe runs unless one is injected as well, so that tests start no process).
   */
  probe?: ProbeRunner
  timeoutMs?: number
  /**
   * The longest stretch of video that is re-encoded and sent on (the policy's media.maxVideoSeconds). The
   * duration an upload declares is not trusted: a long video declared as short is cut here.
   */
  maxVideoSeconds?: number
}

const TIME_LIMIT_MS = 60_000
const PROBE_TIME_LIMIT_MS = 10_000
/** A re-encoded clip of the policy's length at the output size below stays far under this. */
export const MAX_VIDEO_OUTPUT_BYTES = 64 * 1024 * 1024
/** 16 kHz mono PCM: about 17 minutes. */
export const MAX_AUDIO_OUTPUT_BYTES = 32 * 1024 * 1024
/** Pictures larger than 4K (3840x2160, either way up) are not decoded. */
export const MAX_SOURCE_PIXELS = 3840 * 2160
/** A recording that claims to be longer than this is not opened for decoding at all. */
export const MAX_SOURCE_SECONDS = 15 * 60
/** The longer side of the re-encoded pictures. Enough for a model to read a display; bounds the encoder. */
export const MAX_OUTPUT_SIDE = 1280
/** Sound is never extracted for longer than this, whatever the caller asks for. */
export const MAX_AUDIO_SECONDS = 10 * 60
const THREADS = '2'

/**
 * Demuxers ffmpeg may use: exactly the containers the upload validator accepts (MP4/MOV/M4A, WebM/Matroska,
 * Ogg, WAV, MP3). No playlists, scripts, image sequences or devices, and none of the containers the validator
 * never lets in (MPEG-TS, FLAC, AVI, ASF ...).
 */
export const INPUT_FORMATS = 'mov,matroska,ogg,wav,mp3'

/** The one demuxer that belongs to a validated type. */
const FORMAT_OF_MIME: Record<string, string> = {
  'video/mp4': 'mov',
  'video/quicktime': 'mov',
  'audio/mp4': 'mov',
  'video/webm': 'matroska',
  'audio/webm': 'matroska',
  'video/x-matroska': 'matroska',
  'audio/x-matroska': 'matroska',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/mpeg': 'mp3',
}

export function inputFormatsFor(mime: string): string {
  return FORMAT_OF_MIME[mime] ?? INPUT_FORMATS
}

const INPUT_EXTENSION: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'video/x-matroska': 'mkv',
  'audio/x-matroska': 'mka',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
}

const QUIET = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']

function inputArgs(inPath: string, mime: string | undefined, video: boolean): string[] {
  return [
    ...QUIET,
    '-protocol_whitelist', 'file',
    '-format_whitelist', mime === undefined ? INPUT_FORMATS : inputFormatsFor(mime),
    // The decoder refuses pictures above the limit even if the container announced smaller ones.
    ...(video ? ['-max_pixels', String(MAX_SOURCE_PIXELS)] : []),
    '-threads', THREADS,
    '-i', inPath,
  ]
}

/** Output option: stop after this many seconds. Nothing for a missing or unusable limit. */
export function durationLimit(seconds: number | undefined): string[] {
  return seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? ['-t', String(Math.ceil(seconds))] : []
}

/** The first sound track as 16 kHz mono PCM in WAV, nothing else. Never more than MAX_AUDIO_SECONDS of it. */
export function audioArgs(inPath: string, outPath: string, maxSeconds?: number, mime?: string): string[] {
  const asked = durationLimit(maxSeconds)
  const seconds = asked.length === 0 ? MAX_AUDIO_SECONDS : Math.min(Number(asked[1]), MAX_AUDIO_SECONDS)
  return [
    ...inputArgs(inPath, mime, false),
    '-t', String(seconds),
    '-map', '0:a:0', '-vn', '-sn', '-dn',
    '-map_metadata', '-1',
    '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    '-threads', THREADS,
    '-fs', String(MAX_AUDIO_OUTPUT_BYTES),
    '-f', 'wav', outPath,
  ]
}

/** The longer side at most MAX_OUTPUT_SIDE, never enlarged, both sides even (H.264 needs that). */
export const SCALE_FILTER = `scale=w='if(gte(iw,ih),min(${MAX_OUTPUT_SIDE},trunc(iw/2)*2),-2)':h='if(gte(iw,ih),-2,min(${MAX_OUTPUT_SIDE},trunc(ih/2)*2))'`

/** The pictures of the first video track, re-encoded: no sound, no metadata, no chapters, bounded size. */
export function videoArgs(inPath: string, outPath: string, maxSeconds?: number, mime?: string): string[] {
  return [
    ...inputArgs(inPath, mime, true),
    ...durationLimit(maxSeconds),
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-map_metadata', '-1', '-map_chapters', '-1',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-vf', SCALE_FILTER,
    '-threads', THREADS,
    '-fs', String(MAX_VIDEO_OUTPUT_BYTES),
    '-fflags', '+bitexact',
    '-movflags', '+faststart',
    '-f', 'mp4', outPath,
  ]
}

/** Asks only for what the container declares: picture size of the first video track and the length. */
export function probeArgs(inPath: string, mime?: string): string[] {
  return [
    '-v', 'error',
    '-protocol_whitelist', 'file',
    '-format_whitelist', mime === undefined ? INPUT_FORMATS : inputFormatsFor(mime),
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height:format=duration',
    '-of', 'json',
    inPath,
  ]
}

function positive(value: unknown): number | undefined {
  const number = typeof value === 'string' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : undefined
}

/** What ffprobe printed, as facts. Anything unreadable is simply not a fact. */
export function parseProbe(stdout: string): MediaFacts {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null) return {}
  const streams: unknown = Reflect.get(parsed, 'streams')
  const stream: unknown = Array.isArray(streams) ? streams[0] : undefined
  const format: unknown = Reflect.get(parsed, 'format')
  const width = typeof stream === 'object' && stream !== null ? positive(Reflect.get(stream, 'width')) : undefined
  const height = typeof stream === 'object' && stream !== null ? positive(Reflect.get(stream, 'height')) : undefined
  const durationSeconds = typeof format === 'object' && format !== null ? positive(Reflect.get(format, 'duration')) : undefined
  return { ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }), ...(durationSeconds === undefined ? {} : { durationSeconds }) }
}

/** Whether the container announces more than is ever decoded here. */
export function oversized(facts: MediaFacts): boolean {
  if (facts.width !== undefined && facts.height !== undefined && facts.width * facts.height > MAX_SOURCE_PIXELS) return true
  return facts.durationSeconds !== undefined && facts.durationSeconds > MAX_SOURCE_SECONDS
}

const CHILD_ENV = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? '', LC_ALL: 'C' })

export const runFfprobe: ProbeRunner = (binary, args, options) =>
  new Promise(resolve => {
    execFile(binary, [...args], { timeout: options.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, windowsHide: true, shell: false, env: CHILD_ENV() }, (error, stdout) => {
      if (error === null) return resolve({ status: 'ok', stdout: String(stdout) })
      resolve({ status: error.code === 'ENOENT' ? 'unavailable' : 'failed', stdout: '' })
    })
  })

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
        env: CHILD_ENV(),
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
  probeBinary: string
  probe?: ProbeRunner
  timeoutMs: number
  maxVideoSeconds?: number
}

async function withTempFiles(
  settings: Settings,
  input: { bytes: Uint8Array; mime: string },
  output: { extension: string; mime: string; maxBytes: number },
  argsFor: (inPath: string, outPath: string) => string[],
): Promise<ToolResult> {
  let dir: string | undefined
  try {
    // mkdtemp creates the directory with owner-only access.
    dir = await mkdtemp(join(tmpdir(), 'engine-media-'))
    const inPath = join(dir, `in.${INPUT_EXTENSION[input.mime] ?? 'bin'}`)
    const outPath = join(dir, `out.${output.extension}`)
    await writeFile(inPath, input.bytes, { mode: 0o600 })
    if (settings.probe !== undefined) {
      const probed = await settings.probe(settings.probeBinary, probeArgs(inPath, input.mime), { timeoutMs: PROBE_TIME_LIMIT_MS })
      // Refused before a single frame is decoded. A probe that cannot run or read the file refuses nothing:
      // the fenced ffmpeg run below then decides (and reports a missing ffmpeg as such).
      if (probed.status === 'ok' && oversized(parseProbe(probed.stdout))) return { ok: false, reason: 'failed' }
    }
    const status = await settings.runner(settings.binary, argsFor(inPath, outPath), { timeoutMs: settings.timeoutMs })
    if (status !== 'ok') return { ok: false, reason: status }
    // Looked at before it is read: an oversized result never enters memory.
    const size = (await stat(outPath)).size
    if (size === 0 || size > output.maxBytes) return { ok: false, reason: 'failed' }
    const bytes = await readFile(outPath)
    if (bytes.length === 0 || bytes.length > output.maxBytes) return { ok: false, reason: 'failed' }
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
  const probe = given.probe ?? (given.runner === undefined ? runFfprobe : undefined)
  const settings: Settings = {
    binary: given.binary ?? 'ffmpeg',
    runner: given.runner ?? runFfmpeg,
    probeBinary: given.probeBinary ?? 'ffprobe',
    ...(probe === undefined ? {} : { probe }),
    timeoutMs: given.timeoutMs ?? TIME_LIMIT_MS,
    ...(given.maxVideoSeconds === undefined ? {} : { maxVideoSeconds: given.maxVideoSeconds }),
  }
  return {
    extractAudio: input =>
      withTempFiles(settings, input, { extension: 'wav', mime: 'audio/wav', maxBytes: MAX_AUDIO_OUTPUT_BYTES }, (inPath, outPath) => audioArgs(inPath, outPath, input.maxSeconds, input.mime)),
    stripVideo: input =>
      withTempFiles(settings, input, { extension: 'mp4', mime: 'video/mp4', maxBytes: MAX_VIDEO_OUTPUT_BYTES }, (inPath, outPath) => videoArgs(inPath, outPath, settings.maxVideoSeconds, input.mime)),
  }
}

// ---------------------------------------------------------------------------------------------------
// One run at a time, and results prepared ahead
// ---------------------------------------------------------------------------------------------------

type Operation = 'extractAudio' | 'stripVideo'

export interface PreparingTools extends MediaTools {
  /**
   * Runs the tool now and keeps the result for the next identical call (same bytes, type and limit). The engine
   * prepares an upload before it enters its serial queue; the perception step inside the queue then finds the
   * result instead of waiting for ffmpeg while every other case waits behind it.
   */
  prepare(operation: Operation, input: { bytes: Uint8Array; mime: string; maxSeconds?: number }): Promise<void>
}

/** Results nobody collected are dropped beyond this many (a refused upload leaves one behind). */
const MAX_PREPARED = 4

/**
 * Wraps media tools so that only one ffmpeg runs at a time, whoever asks, and so that a prepared result is
 * handed out once to the call it was prepared for. The base tools are looked up at call time.
 */
export function createPreparingTools(base: MediaTools): PreparingTools {
  const prepared = new Map<string, Promise<ToolResult>>()
  let lane: Promise<unknown> = Promise.resolve()

  function inLane(work: () => Promise<ToolResult>): Promise<ToolResult> {
    const result = lane.then(work, work)
    lane = result.catch(() => undefined)
    return result
  }

  function keyOf(operation: Operation, input: { bytes: Uint8Array; mime: string; maxSeconds?: number }): string {
    return `${operation}|${input.mime}|${input.maxSeconds ?? ''}|${input.bytes.byteLength}|${createHash('sha256').update(input.bytes).digest('hex')}`
  }

  function run(operation: Operation, input: { bytes: Uint8Array; mime: string; maxSeconds?: number }): Promise<ToolResult> {
    return inLane(() => (operation === 'extractAudio' ? base.extractAudio(input) : base.stripVideo(input))).catch((): ToolResult => ({ ok: false, reason: 'failed' }))
  }

  function take(operation: Operation, input: { bytes: Uint8Array; mime: string; maxSeconds?: number }): Promise<ToolResult> {
    // Nothing prepared: no reason to hash the upload.
    if (prepared.size === 0) return run(operation, input)
    const key = keyOf(operation, input)
    const ready = prepared.get(key)
    if (ready === undefined) return run(operation, input)
    prepared.delete(key)
    return ready
  }

  return {
    extractAudio: input => take('extractAudio', input),
    stripVideo: input => take('stripVideo', input),
    async prepare(operation, input) {
      const key = keyOf(operation, input)
      if (!prepared.has(key)) {
        prepared.set(key, run(operation, input))
        if (prepared.size > MAX_PREPARED) prepared.delete(prepared.keys().next().value ?? '')
      }
      await prepared.get(key)
    },
  }
}

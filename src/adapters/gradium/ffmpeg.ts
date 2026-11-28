import { spawn } from 'node:child_process'
import { GradiumError } from './errors'

/**
 * Local audio conversion with the ffmpeg binary found on PATH.
 *
 * The media comes from guests and craftsmen and is untrusted, so ffmpeg is fenced in:
 * - started with an argument array, never through a shell, and with an environment that holds nothing but
 *   PATH (the server's own environment carries API keys);
 * - input on stdin, output on stdout, hard time limit, bounded output;
 * - only the pipe protocol and a fixed list of real media containers are allowed, so a file that poses
 *   as a playlist or a script cannot make ffmpeg open other files or network addresses;
 * - only the first audio track is decoded; video, subtitles, data tracks and metadata are dropped.
 */

export interface FfmpegLimits {
  timeoutMs: number
  maxOutputBytes: number
  signal?: AbortSignal
}

export interface FfmpegResult {
  exitCode: number | null
  stdout: Uint8Array
  stderr: string
  timedOut: boolean
  /** The output grew beyond maxOutputBytes and the process was stopped. */
  overflow: boolean
}

/** Runs ffmpeg once. Rejects only if the binary cannot be started; everything else is in the result. */
export type FfmpegRunner = (args: readonly string[], input: Uint8Array, limits: FfmpegLimits) => Promise<FfmpegResult>

const STDERR_LIMIT = 8 * 1024

/** `binary` is looked up on PATH. Other values are for tests. */
export function createFfmpegRunner(options: { binary?: string } = {}): FfmpegRunner {
  const binary = options.binary ?? 'ffmpeg'
  return (args, input, limits) =>
    new Promise<FfmpegResult>((resolve, reject) => {
      const child = spawn(binary, [...args], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '', LC_ALL: 'C' },
        windowsHide: true,
        signal: limits.signal,
        killSignal: 'SIGKILL',
      })
      const chunks: Buffer[] = []
      let outputBytes = 0
      let stderr = ''
      let timedOut = false
      let overflow = false
      let abortError: Error | undefined

      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, limits.timeoutMs)

      child.once('error', (error) => {
        // AbortSignal requests termination before the child actually exits. Keep its resource slot until close.
        if ((error as NodeJS.ErrnoException).code === 'ABORT_ERR') { abortError = error; return }
        clearTimeout(timer)
        reject(
          new GradiumError('ffmpeg_missing', `ffmpeg could not be started ("${binary}" on PATH); install it to convert this recording`, {
            cause: error,
          }),
        )
      })
      child.stdout.on('data', (chunk: Buffer) => {
        outputBytes += chunk.byteLength
        if (outputBytes > limits.maxOutputBytes) {
          overflow = true
          child.kill('SIGKILL')
          return
        }
        chunks.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < STDERR_LIMIT) stderr += chunk.toString('utf8')
      })
      // ffmpeg may stop reading early (bad input, duration limit reached); the exit status tells the story.
      child.stdin.on('error', () => undefined)
      child.once('close', (exitCode) => {
        clearTimeout(timer)
        if (abortError) { reject(abortError); return }
        resolve({ exitCode, stdout: new Uint8Array(Buffer.concat(chunks)), stderr: stderr.slice(0, STDERR_LIMIT), timedOut, overflow })
      })
      child.stdin.end(Buffer.from(input.buffer, input.byteOffset, input.byteLength))
    })
}

// ---------------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------------

/** Demuxers ffmpeg may use: real audio and video containers only (no playlists, scripts, images or devices). */
const DEMUXERS = 'mov,matroska,ogg,wav,w64,mp3,aac,flac,amr,caf,aiff,avi,asf,mpegts,mpeg'

export type InputMode = 'pipe' | 'cache'

/**
 * 'pipe' reads stdin as it comes. 'cache' is for files that must be read out of order: ffmpeg's cache
 * protocol keeps what it has read in a temporary file that it creates with owner-only access and removes
 * from the directory at once, so nothing stays behind when the process ends, however it ends.
 */
function inputArgs(mode: InputMode): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-protocol_whitelist',
    mode === 'cache' ? 'cache,pipe' : 'pipe',
    '-format_whitelist',
    DEMUXERS,
    '-i',
    mode === 'cache' ? 'cache:pipe:0' : 'pipe:0',
    '-map',
    '0:a:0',
    '-vn',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
  ]
}

/** Raw 16-bit little-endian mono PCM at the given rate, cut off after maxSeconds. */
export function pcmArgs(mode: InputMode, sampleRate: number, maxSeconds: number): string[] {
  return [...inputArgs(mode), '-ac', '1', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', '-f', 's16le', '-t', String(maxSeconds), 'pipe:1']
}

/** Mono Opus in Ogg, tuned for speech: the form of a WhatsApp voice note. */
export function voiceNoteArgs(mode: InputMode, bitrateKbps: number): string[] {
  return [
    ...inputArgs(mode),
    '-ac',
    '1',
    '-ar',
    '24000',
    '-c:a',
    'libopus',
    '-b:a',
    `${bitrateKbps}k`,
    '-application',
    'voip',
    '-f',
    'ogg',
    'pipe:1',
  ]
}

// ---------------------------------------------------------------------------------------------------
// Running a conversion
// ---------------------------------------------------------------------------------------------------

const MP4_FIRST_BOXES: ReadonlySet<string> = new Set(['ftyp', 'styp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot'])

function boxType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4))
}

/**
 * True for MP4, MOV, M4A and 3GP files whose index (the "moov" box) comes after the media data, which is
 * how phones write recordings. Such a file cannot be decoded from a pipe: the decoder has to jump back.
 */
export function mp4IndexAtEnd(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0
  let sawMediaData = false
  for (let box = 0; box < 64 && offset + 8 <= bytes.byteLength; box += 1) {
    // A box is a 4-byte big-endian size followed by a 4-byte type.
    const type = boxType(bytes, offset + 4)
    if (box === 0 && !MP4_FIRST_BOXES.has(type)) return false
    if (type === 'moov') return sawMediaData
    if (type === 'mdat') sawMediaData = true
    let size = view.getUint32(offset)
    let header = 8
    if (size === 1) {
      if (offset + 16 > bytes.byteLength) break
      size = Number(view.getBigUint64(offset + 8))
      header = 16
    } else if (size === 0) {
      break
    }
    if (size < header) break
    offset += size
  }
  return sawMediaData
}

const NO_AUDIO = /matches no streams|does not contain any stream/i
const UNREADABLE = /invalid data found|not on whitelist|partial file|moov atom not found|could not find codec parameters|unknown format/i
/** The cache protocol reports that stdin cannot seek; that is expected and not a failure. */
const NOISE = /Inner protocol failed to seekback|Last message repeated/i

type Outcome =
  | { kind: 'ok'; output: Uint8Array; hasAudioTrack: boolean; warnings: boolean }
  | { kind: 'failed'; error: GradiumError; tryCache: boolean }

function hasRealErrors(stderr: string): boolean {
  return stderr.split('\n').some((line) => line.trim() !== '' && !NOISE.test(line))
}

function judge(result: FfmpegResult, limits: FfmpegLimits): Outcome {
  if (result.timedOut) {
    return {
      kind: 'failed',
      tryCache: false,
      error: new GradiumError('ffmpeg_timeout', `ffmpeg did not finish within ${Math.round(limits.timeoutMs / 1000)} s`),
    }
  }
  if (result.overflow) {
    return { kind: 'failed', tryCache: false, error: new GradiumError('too_large', 'The converted recording is longer than allowed') }
  }
  if (NO_AUDIO.test(result.stderr)) return { kind: 'ok', output: new Uint8Array(0), hasAudioTrack: false, warnings: false }
  const errors = hasRealErrors(result.stderr)
  // ffmpeg exits with 0 and no output when it cannot follow a file that needs seeking; that is a failure.
  if (result.exitCode === 0 && (result.stdout.byteLength > 0 || !errors)) {
    return { kind: 'ok', output: result.stdout, hasAudioTrack: true, warnings: errors }
  }
  const unreadable = result.exitCode === 0 || UNREADABLE.test(result.stderr)
  const status = result.exitCode === null ? 'was stopped' : `exited with status ${result.exitCode}`
  return {
    kind: 'failed',
    tryCache: true,
    error: new GradiumError(
      unreadable ? 'unsupported_media' : 'ffmpeg_failed',
      unreadable ? 'ffmpeg could not read the recording' : `ffmpeg ${status} while converting the recording`,
    ),
  }
}

export interface Conversion {
  output: Uint8Array
  /** False if the file has no audio track at all (e.g. a silent video). */
  hasAudioTrack: boolean
  /** ffmpeg reported errors but still produced audio (a damaged or cut-off recording). */
  warnings: boolean
  mode: InputMode
}

/**
 * Converts one recording. Starts with a plain pipe unless the file is known to need seeking, and falls back
 * to the cache route once if the pipe attempt fails, which covers other containers that keep their index at the end.
 */
export async function convert(
  runner: FfmpegRunner,
  input: Uint8Array,
  buildArgs: (mode: InputMode) => string[],
  limits: FfmpegLimits,
): Promise<Conversion> {
  const firstMode: InputMode = mp4IndexAtEnd(input) ? 'cache' : 'pipe'
  const first = judge(await runner(buildArgs(firstMode), input, limits), limits)
  if (first.kind === 'ok') return { output: first.output, hasAudioTrack: first.hasAudioTrack, warnings: first.warnings, mode: firstMode }
  if (firstMode === 'cache' || !first.tryCache) throw first.error
  const second = judge(await runner(buildArgs('cache'), input, limits), limits)
  if (second.kind === 'ok') return { output: second.output, hasAudioTrack: second.hasAudioTrack, warnings: second.warnings, mode: 'cache' }
  throw second.error
}

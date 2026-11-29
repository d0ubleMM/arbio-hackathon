/**
 * Every file the guest page needs, for whatever server mounts the live inspection (the dev harness, the main
 * server under /live/). Paths are relative to the mount point:
 *   ''  / 'index.html'                -> the guest page          (live/client)
 *   'app.js', 'styles.css', ...       -> its modules and styles  (live/client)
 *   'vendor/mediapipe/...'            -> MediaPipe hand tracking (@mediapipe/tasks-vision: .mjs, .js, .wasm)
 *   'models/hand_landmarker.task'     -> the hand model, read from disk or fetched once from Google and cached
 *   'vendor/vonage-joiner.js'         -> the Vonage Video join helper, only when a Vonage room is used
 * Anything else, any path leaving these folders, and any other file type is not served (null).
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Logger } from './types.ts'
import { errorInfo } from './types.ts'

export interface LiveAsset {
  body: Uint8Array
  type: string
}

export interface LiveAssetsOptions {
  /** Serve the Vonage join helper (set when createLiveInspection gets a Vonage room). */
  vonageJoiner?: boolean
  geminiLive?: boolean
  localSpeechUnavailable?: boolean
  /** Same as config.recordRoom: the consent text then names the continuous recording. */
  recordRoom?: boolean
  /** Same as config.retentionDays: shown in the consent text. */
  retentionDays?: number
  /** Only the dev harness: the page may take a token from its address and fall back to /dev/session. */
  dev?: boolean
  /** Where the hand model is cached; default live/var/models/hand_landmarker.task. */
  handModelFile?: string
  /** Where to fetch the hand model when the file is missing; null = never fetch. */
  handModelUrl?: string | null
  /** Trusted digest of an explicitly supplied alternate model. */
  handModelSha256?: string
  logger?: Logger
  fetchImpl?: typeof fetch
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
}

export const HAND_MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task'
const LIVE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLIENT_DIR = join(LIVE_ROOT, 'client')
const JOINER_FILE = join(LIVE_ROOT, '..', 'src', 'adapters', 'vonage-video', 'browser', 'vonage-joiner.js')
const HAND_MODEL_SHA256 = 'fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1'
const MAX_MODEL_BYTES = 50 * 1024 * 1024

function mediapipeDir(): string | null {
  try {
    return dirname(fileURLToPath(import.meta.resolve('@mediapipe/tasks-vision')))
  } catch {
    return null
  }
}

export function createLiveAssets(opts: LiveAssetsOptions = {}) {
  const modelFile = opts.handModelFile ?? join(LIVE_ROOT, 'var', 'models', 'hand_landmarker.task')
  const modelUrl = opts.handModelUrl === undefined ? HAND_MODEL_URL : opts.handModelUrl
  const doFetch = opts.fetchImpl ?? fetch
  const mp = mediapipeDir()
  let modelFetch: Promise<Uint8Array | null> | null = null

  /** A file inside `dir` with one of the allowed extensions, or null. */
  async function fileIn(dir: string, rel: string, exts: string[]): Promise<LiveAsset | null> {
    const file = normalize(join(dir, rel))
    const ext = extname(file)
    if (!file.startsWith(dir + sep) || !exts.includes(ext)) return null
    try {
      return { body: await readFile(file), type: TYPES[ext]! }
    } catch {
      return null
    }
  }

  async function handModel(): Promise<LiveAsset | null> {
    const expected = opts.handModelSha256 ?? HAND_MODEL_SHA256
    const matches = (body: Uint8Array) => createHash('sha256').update(body).digest('hex') === expected
    try {
      const file = await open(modelFile, 'r')
      try {
        const stat = await file.stat()
        if (stat.isFile() && stat.size > 0 && stat.size <= MAX_MODEL_BYTES) {
          const cached = await file.readFile()
          if (matches(cached)) return { body: cached, type: TYPES['.task']! }
        }
      } finally {
        await file.close()
      }
    } catch {
      // Fetch the approved asset when the local copy is absent or unreadable.
    }
    if (!modelUrl) return null
    modelFetch ??= (async () => {
      try {
        const r = await doFetch(modelUrl, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
        if (!r.ok || !r.body) return null
        const reader = r.body.getReader()
        const chunks: Uint8Array[] = []
        let size = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > MAX_MODEL_BYTES) {
            await reader.cancel()
            return null
          }
          chunks.push(value)
        }
        const buf = Buffer.concat(chunks, size)
        if (!size || !matches(buf)) return null
        await mkdir(dirname(modelFile), { recursive: true })
        const tmp = `${modelFile}.${randomUUID()}.tmp`
        await writeFile(tmp, buf)
        await rename(tmp, modelFile)
        opts.logger?.info('cached MediaPipe hand model', { bytes: buf.byteLength })
        return buf
      } catch (err) {
        opts.logger?.warn('hand model unavailable', { error: errorInfo(err) })
        return null
      } finally {
        modelFetch = null
      }
    })()
    const body = await modelFetch
    return body ? { body, type: TYPES['.task']! } : null
  }

  return {
    /** `path` relative to the mount point, without a leading slash ('' is the page). */
    async get(path: string): Promise<LiveAsset | null> {
      let rel: string
      try {
        rel = decodeURIComponent(path)
      } catch {
        return null
      }
      if (rel.includes('\0')) return null
      if (rel === '' || rel === 'index.html') {
        const page = await fileIn(CLIENT_DIR, 'index.html', ['.html'])
        if (!page) return null
        // What is recorded and how long it is kept, for the consent text (i18n.js reads these).
        const days = Math.max(0, Math.floor(opts.retentionDays ?? 0)) // 0 = the consent text names no period
        const html = new TextDecoder().decode(page.body).replace('<html lang="de">', `<html lang="de" data-record-room="${opts.recordRoom ? '1' : '0'}" data-retention-days="${days}"${opts.geminiLive ? ' data-gemini-live="1"' : ''}${opts.localSpeechUnavailable ? ' data-local-speech-unavailable="1"' : ''}${opts.dev ? ' data-dev="1"' : ''}>`)
        return { body: new TextEncoder().encode(html), type: page.type }
      }
      if (rel === 'models/hand_landmarker.task') return handModel()
      if (rel === 'vendor/vonage-joiner.js') return opts.vonageJoiner ? fileIn(dirname(JOINER_FILE), 'vonage-joiner.js', ['.js']) : null
      if (rel.startsWith('vendor/mediapipe/')) return mp ? fileIn(mp, rel.slice('vendor/mediapipe/'.length), ['.mjs', '.js', '.wasm']) : null
      return fileIn(CLIENT_DIR, rel, ['.html', '.js', '.css', '.svg', '.json'])
    },
  }
}

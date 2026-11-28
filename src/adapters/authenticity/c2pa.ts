import type { AdapterDeps, LanguageTag, LocalizedText, MediaAuthenticity } from '@core/contracts'
import { pick } from '@shared/i18n'
import { summarizeManifestStore, type ManifestSummary } from './manifest'

/**
 * MEDIA AUTHENTICITY THROUGH C2PA CONTENT CREDENTIALS (extension, behind the feature flag mediaAuthenticity).
 *
 * Content Credentials are a signed record inside a file that says which device or tool produced it and what
 * was done to it. This adapter reads them if the optional package "@contentauth/c2pa-node" is installed and
 * answers "unavailable" if it is not.
 *
 * HOW TO READ THE RESULT
 * - A missing manifest proves nothing. Most phone cameras do not write Content Credentials, and messengers
 *   and screenshots strip them. "no_signal" is the normal case for an honest photo, and it is just as much
 *   the normal case for a generated picture whose credentials were removed.
 * - A present manifest does not prove that the picture shows this apartment, only where the file comes from.
 * - The result is shown to staff as a hint. It must never reject a guest's report, change a verdict or
 *   decide about money on its own.
 *
 * The port has no verdict for "the file itself declares that it is AI-generated", which is what a manifest
 * with the IPTC source type trainedAlgorithmicMedia says. That case is reported as "ai_watermark_found",
 * the closest verdict: a machine-readable sign of generation that a person should look at.
 *
 * Without a configured trust list the reader knows no signer, so every intact manifest is reported with
 * "validation=untrusted_signer". What carries meaning is "content_changed": the file was altered after signing.
 */

export interface C2paOptions extends AdapterDeps {
  /** Loads the C2PA library. Tests inject a fake; by default the optional package is imported at run time. */
  loadLibrary?: () => Promise<unknown>
  /** Default 10000. */
  readTimeoutMs?: number
  /** Larger files are not handed to the native parser. Default 64 MiB. */
  maxBytes?: number
}

export type AuthenticityResult = Awaited<ReturnType<MediaAuthenticity['check']>>

type Callable = (this: unknown, ...args: unknown[]) => unknown
/** Resolves to the manifest store, or to null if the file carries none. */
type ReadStore = (bytes: Uint8Array, mime: string) => Promise<unknown>
type LoadedReader = { read: ReadStore } | { problem: 'c2pa_library_missing' | 'c2pa_library_incompatible' }

// Typed as string on purpose: a variable specifier keeps the type checker and bundlers from needing the package.
const C2PA_PACKAGE: string = '@contentauth/c2pa-node'
const DEFAULT_READ_TIMEOUT_MS = 10_000
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024

/** Formats the C2PA reader supports, among those a guest or craftsman can send. */
const SUPPORTED_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/heic',
  'image/heif',
  'image/gif',
  'image/tiff',
  'video/mp4',
  'video/quicktime',
  'video/x-msvideo',
  'audio/mp4',
  'audio/mpeg',
  'audio/wav',
  'audio/flac',
])

const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'audio/mp3': 'audio/mpeg',
  'video/avi': 'video/x-msvideo',
}

function importC2pa(): Promise<unknown> {
  return import(/* @vite-ignore */ C2PA_PACKAGE)
}

function isCallable(value: unknown): value is Callable {
  return typeof value === 'function'
}

function member(value: unknown, key: string): unknown {
  const holdsMembers = (typeof value === 'object' && value !== null) || typeof value === 'function'
  return holdsMembers ? Reflect.get(value, key) : undefined
}

/**
 * Adapts the reader API of @contentauth/c2pa-node: Reader.fromAsset({ buffer, mimeType }) resolves to a
 * reader whose json() returns the manifest store, or to null for a file without Content Credentials.
 */
function readerOf(library: unknown): ReadStore | undefined {
  const reader = member(library, 'Reader') ?? member(member(library, 'default'), 'Reader')
  const fromAsset = member(reader, 'fromAsset')
  if (!isCallable(fromAsset)) return undefined
  return async (bytes, mime) => {
    const asset = { buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), mimeType: mime }
    const handle = await fromAsset.call(reader, asset)
    if (handle === null || handle === undefined) return null
    const json = member(handle, 'json')
    if (!isCallable(json)) throw new TypeError('C2PA reader without json()')
    const store = await json.call(handle)
    // Some versions hand back the store as a JSON string rather than as an object.
    return typeof store === 'string' ? parseStoreText(store) : store
  }
}

const MAX_STORE_CHARS = 5_000_000

function parseStoreText(text: string): unknown {
  if (text.length > MAX_STORE_CHARS) throw new RangeError('C2PA manifest store too large')
  try {
    return JSON.parse(text)
  } catch {
    throw new SyntaxError('C2PA manifest store is not JSON')
  }
}

function normalizeMime(mime: unknown): string {
  const bare = typeof mime === 'string' ? (mime.split(';')[0] ?? '').trim().toLowerCase() : ''
  return MIME_ALIASES[bare] ?? bare
}

/**
 * Depending on the version, the reader resolves to null for a file without Content Credentials or rejects
 * with an error named after the Rust error (ManifestNotFound, JumbfNotFound). Both mean "nothing found".
 * Only the error's name and the first characters of its message are inspected, never logged.
 */
const NOT_FOUND = /\b(?:C2pa\()?(?:ManifestNotFound|JumbfNotFound|ProvenanceMissing)\b/

function isNoManifestError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return NOT_FOUND.test(error.name) || NOT_FOUND.test(error.message.slice(0, 200))
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('c2pa_timeout')), ms)
  })
  return Promise.race([work, expired]).finally(() => clearTimeout(timer))
}

function unavailable(detail: string): AuthenticityResult {
  return { verdict: 'unavailable', detail }
}

/** A code followed by "key=value" pairs. The values were reduced to a harmless alphabet in manifest.ts. */
function detailOf(code: string, summary: ManifestSummary): string {
  const parts = [code, `validation=${summary.validation}`]
  if (summary.sourceTypes.length > 0) parts.push(`source=${summary.sourceTypes.join(',')}`)
  if (summary.generator !== undefined) parts.push(`generator=${summary.generator}`)
  if (summary.signer !== undefined) parts.push(`signer=${summary.signer}`)
  return parts.join('; ')
}

function resultOf(store: unknown): AuthenticityResult {
  const summary = summarizeManifestStore(store)
  if (!summary) return { verdict: 'no_signal', detail: 'no_c2pa_manifest' }
  if (summary.aiDeclared) return { verdict: 'ai_watermark_found', detail: detailOf('c2pa_ai_declared', summary) }
  return { verdict: 'provenance_present', detail: detailOf('c2pa_manifest', summary) }
}

export function createC2paAuthenticity(deps: C2paOptions): MediaAuthenticity {
  const readTimeoutMs = Math.max(1, deps.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS)
  const maxBytes = Math.max(1, deps.maxBytes ?? DEFAULT_MAX_BYTES)
  let loading: Promise<LoadedReader> | undefined

  async function load(): Promise<LoadedReader> {
    let library: unknown
    try {
      library = await (deps.loadLibrary ?? importC2pa)()
    } catch {
      deps.logger.info('media authenticity: C2PA library not installed, checks answer "unavailable"', { package: C2PA_PACKAGE })
      return { problem: 'c2pa_library_missing' }
    }
    const read = readerOf(library)
    if (read) return { read }
    deps.logger.warn('media authenticity: C2PA library has no usable reader', { package: C2PA_PACKAGE })
    return { problem: 'c2pa_library_incompatible' }
  }

  return {
    /** Never throws: whatever goes wrong becomes "unavailable" with a closed-vocabulary detail. */
    async check(input) {
      if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength === 0) return unavailable('empty_file')
      if (input.bytes.byteLength > maxBytes) return unavailable('file_too_large')
      loading ??= load()
      const loaded = await loading
      if ('problem' in loaded) return unavailable(loaded.problem)
      const mime = normalizeMime(input.mime)
      if (!SUPPORTED_MIME.has(mime)) return unavailable('unsupported_media_type')
      try {
        return resultOf(await withTimeout(loaded.read(input.bytes, mime), readTimeoutMs))
      } catch (error) {
        if (isNoManifestError(error)) return resultOf(null)
        const timedOut = error instanceof Error && error.message === 'c2pa_timeout'
        // Only the kind of error is logged: a message from a parser can quote the content of the file.
        deps.logger.warn('media authenticity: reading failed', { reason: timedOut ? 'timeout' : 'read_failed', cause: error instanceof Error ? error.name : typeof error })
        return unavailable(timedOut ? 'c2pa_timeout' : 'c2pa_read_failed')
      }
    },
  }
}

const DECLARED_AI_HINT: LocalizedText = {
  en: 'The file itself declares that it was generated with AI (Content Credentials). Please have a person look at it.',
  de: 'Die Datei erklärt selbst, mit KI erzeugt worden zu sein (Content Credentials). Bitte von einer Person ansehen lassen.',
}

const HINTS: Record<AuthenticityResult['verdict'], LocalizedText> = {
  ai_declared: DECLARED_AI_HINT,
  ai_watermark_found: {
    en: 'The file itself states that it was created or edited with generative AI (Content Credentials). Please have a person look at it.',
    de: 'Die Datei gibt selbst an, mit generativer KI erstellt oder bearbeitet worden zu sein (Content Credentials). Bitte von einer Person ansehen lassen.',
  },
  provenance_present: {
    en: 'The file carries Content Credentials. They say where the file comes from, not whether it shows this apartment.',
    de: 'Die Datei enthält Content Credentials. Sie sagen, woher die Datei stammt, nicht, ob sie diese Wohnung zeigt.',
  },
  no_signal: {
    en: 'No Content Credentials found. That is the normal case and proves nothing: most cameras do not write them, and messengers remove them.',
    de: 'Keine Content Credentials gefunden. Das ist der Normalfall und beweist nichts: Die meisten Kameras schreiben keine, und Messenger entfernen sie.',
  },
  unavailable: {
    en: 'The authenticity check could not be carried out for this file.',
    de: 'Die Echtheitsprüfung konnte für diese Datei nicht durchgeführt werden.',
  },
}

const CHANGED_AFTER_SIGNING: LocalizedText = {
  en: 'The credentials do not match the file: it was changed after it was signed.',
  de: 'Die Angaben passen nicht zur Datei: Sie wurde nach dem Signieren verändert.',
}

/** One or two sentences for the back office, in German or English. A hint for a person, never a ruling. */
export function authenticityHint(result: AuthenticityResult, language: LanguageTag): string {
  const sentences = [pick(HINTS[result.verdict], language)]
  if (result.detail?.includes('validation=content_changed')) sentences.push(pick(CHANGED_AFTER_SIGNING, language))
  return sentences.join(' ')
}

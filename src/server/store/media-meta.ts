import { createHash } from 'node:crypto'
import { types } from 'node:util'
import { z } from 'zod'
import { asId } from '@core/contracts'
import type { CaseId, IdGenerator, IsoTime, MediaId, MediaKind, MediaOrigin, MediaStore, StoredMedia } from '@core/contracts'

export type MediaPutInput = Parameters<MediaStore['put']>[0]

/**
 * Media ids become file names. Only names that are harmless on every file system are accepted: letters,
 * digits, dot, underscore and hyphen, starting with a letter or digit, at most 128 characters. The memory
 * store applies the same rule, so a test against it fails for the same generator the file store rejects.
 */
const USABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function isUsableMediaId(id: unknown): id is MediaId {
  return typeof id === 'string' && USABLE_ID.test(id)
}

// Mapped over the unions of the contract: the compiler reports a kind or origin that is missing or unknown here.
const KINDS: { [K in MediaKind]: K } = { photo: 'photo', video: 'video', audio: 'audio' }
const ORIGINS: { [O in MediaOrigin]: O } = {
  guest: 'guest',
  contractor: 'contractor',
  reference: 'reference',
  live_session: 'live_session',
  derived: 'derived',
}

/** The closed shape of the metadata, checked both before it is written and after it is read back. */
const storedMediaSchema = z.object({
  id: z.string().regex(USABLE_ID),
  kind: z.enum(KINDS),
  origin: z.enum(ORIGINS),
  // Ends up in a Content-Type header: printable ASCII only.
  mime: z.string().regex(/^[\x20-\x7e]{1,255}$/),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  capturedLive: z.boolean(),
  caseId: z.string().min(1).optional(),
  createdAt: z.string().min(1),
  durationSeconds: z.number().nonnegative().optional(),
  label: z.string().optional(),
})

const PREDETERMINED_ORIGIN: MediaOrigin = 'reference'

/**
 * The id of a new item. Reference media (pictures of the flat, known before any case) may bring its own id so
 * that playbooks and briefs can name it; every other item gets one from the generator. A predetermined id
 * passes the same file-name rule as a generated one. Messages do not quote the id.
 */
export function chooseMediaId(input: MediaPutInput, ids: IdGenerator): MediaId {
  const given: unknown = input.id
  if (given === undefined) return ids.next('media')
  if (input.origin !== PREDETERMINED_ORIGIN) {
    throw new TypeError('media cannot be stored: a predetermined id is only accepted for origin reference')
  }
  if (!isUsableMediaId(given)) {
    throw new TypeError(
      'media cannot be stored: invalid id (letters, digits, ".", "_" and "-", starting with a letter or digit, ' +
        'at most 128 characters)',
    )
  }
  return given
}

function toStoredMedia(data: z.infer<typeof storedMediaSchema>): StoredMedia {
  return {
    id: asId<MediaId>(data.id),
    kind: data.kind,
    origin: data.origin,
    mime: data.mime,
    bytes: data.bytes,
    sha256: data.sha256,
    capturedLive: data.capturedLive,
    ...(data.caseId === undefined ? {} : { caseId: asId<CaseId>(data.caseId) }),
    createdAt: asId<IsoTime>(data.createdAt),
    ...(data.durationSeconds === undefined ? {} : { durationSeconds: data.durationSeconds }),
    ...(data.label === undefined ? {} : { label: data.label }),
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Builds the metadata of a new item and rejects input that could not be read back later. The message names
 * the fields that are wrong, never their values: labels and types can come from outside.
 */
export function describeMedia(input: MediaPutInput, id: MediaId, createdAt: IsoTime): StoredMedia {
  if (!isUsableMediaId(id)) {
    throw new TypeError(
      'media cannot be stored: the IdGenerator returned an id that is not usable as a file name ' +
        '(letters, digits, ".", "_" and "-", starting with a letter or digit, at most 128 characters)',
    )
  }
  if (!types.isUint8Array(input.bytes)) throw new TypeError('media cannot be stored: bytes is not a Uint8Array')
  const result = storedMediaSchema.safeParse({
    id,
    kind: input.kind,
    origin: input.origin,
    mime: input.mime,
    bytes: input.bytes.byteLength,
    sha256: sha256Hex(input.bytes),
    capturedLive: input.capturedLive,
    caseId: input.caseId,
    createdAt,
    durationSeconds: input.durationSeconds,
    label: input.label,
  })
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map(issue => issue.path.map(String).join('.')))]
    throw new TypeError(`media cannot be stored: invalid ${fields.join(', ')}`)
  }
  return toStoredMedia(result.data)
}

export function encodeStoredMedia(meta: StoredMedia): string {
  return JSON.stringify(meta)
}

/** undefined for anything that is not metadata this module wrote. */
export function decodeStoredMedia(text: string): StoredMedia | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  const result = storedMediaSchema.safeParse(value)
  return result.success ? toStoredMedia(result.data) : undefined
}

export function mediaAlreadyStored(id: string, cause?: unknown): Error {
  const message = `media ${id} is already stored`
  return cause === undefined ? new Error(message) : new Error(message, { cause })
}

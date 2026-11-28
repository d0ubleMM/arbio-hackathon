import type { MediaInput, NormalizedBox } from '@core/contracts'
import type { GeminiApi, InputPart, UploadedFile } from './client'
import { hasStripper, stripImageMetadata } from './metadata'
import { referenceLine } from './text'

/**
 * Media going to the model (labels, MIME types, inline or uploaded) and positions coming back
 * (bounding boxes, timestamps).
 */

export type MediaClass = 'image' | 'video'

export interface SentItem {
  /** 1-based number in the label ("GUEST 2"). Findings refer to it. */
  number: number
  input: MediaInput
  kind: MediaClass
  /** MIME type as the API names it. */
  mime: string
}

/**
 * MIME types the Interactions API lists for image and video content (docs: image and video understanding).
 * Listed is not sent: a photo goes out only without its metadata (selectItems). JPEG, PNG and WebP are
 * stripped here, HEIC and HEIF are converted to JPEG first, GIF, BMP and TIFF are refused.
 */
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'image/bmp', 'image/tiff'])
const VIDEO_MIMES = new Set(['video/mp4', 'video/mpeg', 'video/mpg', 'video/mov', 'video/avi', 'video/x-flv', 'video/webm', 'video/wmv', 'video/3gpp'])
/** Names browsers and phones use for types the API lists under another name. */
const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'video/quicktime': 'video/mov',
  'video/x-msvideo': 'video/avi',
  'video/x-ms-wmv': 'video/wmv',
}

/**
 * The docs give two inline limits (20 MB of request for video, 100 MB in general). Staying under the
 * lower one works either way: 14 MiB of media is about 19 MB once base64-encoded.
 */
export const INLINE_BYTES_BUDGET = 14 * 1024 * 1024
/** Guest clips show drips, flickers and error displays: sample faster than the default of 1 frame per second. */
const VIDEO_FPS = 2
/**
 * Only the pictures of a video are sent. Its sound track would carry speech that no redactor has seen;
 * what was said reaches the model as the redacted narration text instead.
 */
const VIDEO_LAYERS: ['frames'] = ['frames']

const MAX_ROOM_CHARS = 40
const MAX_LABEL_CHARS = 60

/** Strips parameters ("video/webm;codecs=vp8,opus") and maps aliases. Undefined: the API cannot take it. */
export function classifyMime(mime: string): { kind: MediaClass; mime: string } | undefined {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  const name = MIME_ALIASES[base] ?? base
  if (IMAGE_MIMES.has(name)) return { kind: 'image', mime: name }
  if (VIDEO_MIMES.has(name)) return { kind: 'video', mime: name }
  return undefined
}

/** Why a photo is not sent: its type has no metadata stripper, or its bytes are not a readable file of its type. */
export type PhotoRefusal = 'no_stripper' | 'unreadable'

/** True for a picture type that selectItems cannot clean itself: it has to be converted first (transcode.ts). */
export function needsConversion(mime: string): boolean {
  const type = classifyMime(mime)
  return type?.kind === 'image' && !hasStripper(type.mime)
}

/**
 * The items the model can look at, in the order given. Numbers run from 1 without gaps over the items
 * that are sent. Every photo is rebuilt without its metadata here, before anything is measured, uploaded
 * or encoded (metadata.ts). A photo that cannot be cleaned (a type without a stripper, such as HEIC that
 * nobody converted, or a file that cannot be read) is left out and reported to `refused`: it never goes
 * out as it came in. Videos are passed as given; the engine re-encodes them before they get here.
 */
export function selectItems(items: MediaInput[], max: number, refused?: (input: MediaInput, why: PhotoRefusal) => void): SentItem[] {
  const sent: SentItem[] = []
  for (const input of items) {
    if (sent.length >= max) break
    const type = classifyMime(input.mime)
    if (!type || input.bytes.byteLength === 0) continue
    if (type.kind === 'video') {
      sent.push({ number: sent.length + 1, input, kind: type.kind, mime: type.mime })
      continue
    }
    const bytes = stripImageMetadata(input.bytes, type.mime)
    if (bytes === undefined) {
      refused?.(input, hasStripper(type.mime) ? 'unreadable' : 'no_stripper')
      continue
    }
    sent.push({ number: sent.length + 1, input: { ...input, bytes }, kind: type.kind, mime: type.mime })
  }
  return sent
}

/** "REFERENCE 1, bathroom" or "GUEST 2, bathroom, type plate". Room and label come from our own records. */
export function labelFor(prefix: string, item: SentItem): string {
  const parts = [
    `${prefix} ${item.number}`,
    item.input.room === undefined ? '' : referenceLine(item.input.room, MAX_ROOM_CHARS),
    item.input.label === undefined ? '' : referenceLine(item.input.label, MAX_LABEL_CHARS),
  ]
  return parts.filter((part) => part !== '').join(', ')
}

/**
 * Decides which items are uploaded instead of sent inline. Every video goes through the Files API (the
 * provider processes it once, and frame sampling is documented for uploaded files); photos are sent
 * inline, largest first uploaded only when they do not fit the budget together.
 */
export function chooseUploads(items: SentItem[], budgetBytes: number = INLINE_BYTES_BUDGET): Set<SentItem> {
  const uploads = new Set<SentItem>(items.filter((item) => item.kind === 'video'))
  let inlineBytes = items.filter((item) => !uploads.has(item)).reduce((sum, item) => sum + item.input.bytes.byteLength, 0)
  const largestFirst = items.filter((item) => !uploads.has(item)).sort((a, b) => b.input.bytes.byteLength - a.input.bytes.byteLength)
  for (const item of largestFirst) {
    if (inlineBytes <= budgetBytes) break
    uploads.add(item)
    inlineBytes -= item.input.bytes.byteLength
  }
  return uploads
}

export function toPart(item: SentItem, uploaded?: UploadedFile): InputPart {
  const source = uploaded ? { uri: uploaded.uri } : { data: toBase64(item.input.bytes) }
  if (item.kind === 'image') return { type: 'image', mime_type: item.mime, ...source }
  const processing = { type: 'static' as const, fps: VIDEO_FPS, content_layers: VIDEO_LAYERS }
  return { type: 'video', mime_type: item.mime, ...source, resolution: 'high', processing }
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

/**
 * Builds the content part of every item. Items over the inline budget go through the Files API if the
 * client offers it; otherwise everything is sent inline and the API decides. The name of every uploaded
 * file is pushed to `uploadedNames` as soon as the file exists at the provider (the client reports it
 * through onCreated, before it waits for the provider to process the file), so the caller can delete it
 * on every way out: a later upload failing, the provider failing to process it, or the deadline passing
 * while it is still being processed.
 */
export async function prepareMedia(api: GeminiApi, items: SentItem[], uploadedNames: string[], signal: AbortSignal): Promise<Map<SentItem, InputPart>> {
  const upload = api.uploadFile?.bind(api)
  const uploads = upload ? chooseUploads(items) : new Set<SentItem>()
  const parts = new Map<SentItem, InputPart>()
  const record = (name: string): void => {
    if (!uploadedNames.includes(name)) uploadedNames.push(name)
  }
  for (const item of items) {
    if (!upload || !uploads.has(item)) {
      parts.set(item, toPart(item))
      continue
    }
    const file = await upload({ bytes: item.input.bytes, mimeType: item.mime }, { signal, onCreated: record })
    // A client that does not report the name early still gets its file deleted.
    record(file.name)
    parts.set(item, toPart(item, file))
  }
  return parts
}

/**
 * Gemini returns boxes as box_2d = [ymin, xmin, ymax, xmax], integers normalised to 0..1000 (y before x).
 * Returns x, y, w, h in 0..1 with the origin top-left, or undefined for anything that is not a usable box.
 */
export function toNormalizedBox(raw: unknown): NormalizedBox | undefined {
  if (!Array.isArray(raw) || raw.length !== 4) return undefined
  // Clamped and subtracted on the 0..1000 grid, divided last: (300 - 100) / 1000 is exactly 0.2,
  // while 0.3 - 0.1 is not. The final rounding keeps every value on a fixed decimal grid.
  const values = raw.map((value) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(BOX_SCALE, Math.max(0, value)) : Number.NaN))
  const [y0 = Number.NaN, x0 = Number.NaN, y1 = Number.NaN, x1 = Number.NaN] = values
  if (values.some((value) => Number.isNaN(value))) return undefined
  const box = {
    x: toUnit(Math.min(x0, x1)),
    y: toUnit(Math.min(y0, y1)),
    w: toUnit(Math.abs(x1 - x0)),
    h: toUnit(Math.abs(y1 - y0)),
  }
  return box.w > 0 && box.h > 0 ? box : undefined
}

const BOX_SCALE = 1000
/** Six decimals: far finer than the model's 1/1000 grid, coarse enough to hide float noise. */
const BOX_DECIMALS = 1e6

function toUnit(gridValue: number): number {
  return Math.round((gridValue / BOX_SCALE) * BOX_DECIMALS) / BOX_DECIMALS
}

const MAX_VIDEO_SECONDS = 6 * 60 * 60

/** Reads "MM:SS", "H:MM:SS", "75" or "75.5s" into seconds. Undefined for anything else. */
export function parseTimestamp(raw: unknown): number | undefined {
  const seconds = typeof raw === 'number' ? raw : typeof raw === 'string' ? readClock(raw.trim()) : undefined
  return seconds !== undefined && Number.isFinite(seconds) && seconds >= 0 && seconds <= MAX_VIDEO_SECONDS ? seconds : undefined
}

function readClock(text: string): number | undefined {
  const clock = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(\.\d+)?$/.exec(text)
  if (clock) {
    const [hours, minutes = '0', seconds = '0', fraction = ''] = clock.slice(1)
    // "00:75" is not a moment of a clip: seconds stay below 60, and so do minutes after an hour field.
    if (Number(seconds) >= 60 || (hours !== undefined && Number(minutes) >= 60)) return undefined
    return Number(hours ?? '0') * 3600 + Number(minutes) * 60 + Number(seconds + fraction)
  }
  const plain = /^(\d+(?:\.\d+)?)\s*s?$/.exec(text)
  return plain?.[1] === undefined ? undefined : Number(plain[1])
}

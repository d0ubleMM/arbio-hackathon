/**
 * SANITISING WEB CONTENT.
 *
 * Everything a search returns is untrusted: it may contain markup, scripts, invisible characters or text
 * written to steer a model. This module turns it into short plain text and into links that can only be
 * http or https. The result is shown to staff as a hint; it is never executed, never obeyed and never fed
 * into a decision.
 */

/** Longer input is cut before any work is done on it, so that hostile input cannot cost much time. */
const RAW_INPUT_LIMIT = 20_000
const MAX_URL_LENGTH = 2048
const MARKUP_PASSES = 3

/** Elements whose content is code or hidden data, never text for a reader. */
const DROPPED_WITH_CONTENT = new Set(['script', 'style', 'iframe', 'noscript', 'template', 'svg', 'object', 'embed', 'head'])

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  shy: '',
  auml: 'ä',
  ouml: 'ö',
  uuml: 'ü',
  Auml: 'Ä',
  Ouml: 'Ö',
  Uuml: 'Ü',
  szlig: 'ß',
  euro: '€',
  deg: '°',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  laquo: '«',
  raquo: '»',
}

/** Host names that never belong to a public web page. */
const PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'arpa']
const PUBLIC_HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/

function closingTagEnd(input: string, name: string, from: number): number {
  const closing = new RegExp(`</${name}\\b`, 'gi')
  closing.lastIndex = from
  const found = closing.exec(input)
  if (!found) return input.length
  const end = input.indexOf('>', found.index)
  return end === -1 ? input.length : end + 1
}

function opensMarkup(input: string, lt: number): boolean {
  return /[A-Za-z/!?]/.test(input.charAt(lt + 1))
}

/**
 * Index just behind the markup that starts at `lt`, or -1 if it never closes. `lastGt` is the position of
 * the last ">" in the input: behind it nothing can close, which keeps a flood of "<" from costing a scan each.
 */
function markupEnd(input: string, lt: number, lastGt: number): number {
  if (input.startsWith('<!--', lt)) {
    const end = input.indexOf('-->', lt + 4)
    return end === -1 ? input.length : end + 3
  }
  if (lt > lastGt) return -1
  const gt = input.indexOf('>', lt + 1)
  const name = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(input.slice(lt, gt))?.[1]?.toLowerCase()
  return name !== undefined && DROPPED_WITH_CONTENT.has(name) ? closingTagEnd(input, name, gt + 1) : gt + 1
}

/** One pass from left to right. Tags become a space so that the words around them do not run together. */
function stripTags(input: string): string {
  const lastGt = input.lastIndexOf('>')
  let out = ''
  let position = 0
  while (position < input.length) {
    const lt = input.indexOf('<', position)
    if (lt === -1) break
    out += input.slice(position, lt)
    if (!opensMarkup(input, lt)) {
      // "pressure < 0.8 bar": a bracket that starts no tag is ordinary text.
      out += '<'
      position = lt + 1
      continue
    }
    const end = markupEnd(input, lt, lastGt)
    // An unclosed tag loses its bracket and stays behind as harmless words.
    out += ' '
    position = end === -1 ? lt + 1 : end
  }
  return out + input.slice(position)
}

function decodeCodePoint(codePoint: number): string {
  const valid = Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
  return valid ? String.fromCodePoint(codePoint) : ''
}

function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[A-Za-z][A-Za-z0-9]{1,10});/gi, (match, body: string) => {
    if (body.startsWith('#')) {
      const hex = body.charAt(1).toLowerCase() === 'x'
      return decodeCodePoint(Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10))
    }
    if (Object.hasOwn(NAMED_ENTITIES, body)) return NAMED_ENTITIES[body] ?? match
    const lower = body.toLowerCase()
    return ['amp', 'lt', 'gt', 'quot'].includes(lower) ? (NAMED_ENTITIES[lower] ?? match) : match
  })
}

/**
 * Encoded markup ("&lt;script&gt;") must not survive by being decoded after the tags were removed, so
 * stripping and decoding alternate. What is still encoded after the last pass stays encoded, which is inert.
 */
function stripMarkup(input: string): string {
  let text = input
  for (let pass = 0; pass < MARKUP_PASSES; pass += 1) {
    const next = decodeEntities(stripTags(text))
    if (next === text) break
    text = next
  }
  return stripTags(text).replace(/<(?=[A-Za-z/!?])/g, ' ')
}

function flattenMarkdown(input: string): string {
  return input
    .replace(/!\[([^\]\n]{0,200})\]\([^)\n]{0,2000}\)/g, '$1')
    .replace(/\[([^\]\n]{1,300})\]\([^)\n]{0,2000}\)/g, '$1')
    .replace(/^[ \t]{0,3}(?:#{1,6}|>+|[-*+])[ \t]+/gm, '')
    .replace(/\*\*|__|~~|`{1,3}/g, '')
}

/** Control, format (zero-width, bidirectional, tag) and private-use characters can hide or reorder text. */
function dropInvisible(input: string): string {
  return input.replace(/\p{Cc}/gu, ' ').replace(/[\p{Cf}\p{Co}\p{Cs}\p{Cn}]/gu, '')
}

function dropUnsafeUrls(input: string): string {
  return input
    .replace(/\b(?:javascript|vbscript|data|file|blob):\S+/gi, ' ')
    .replace(/\b(?!https?:\/\/)[a-z][a-z0-9+.-]{1,15}:\/\/\S+/gi, ' ')
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  let cut = text.slice(0, Math.max(0, maxLength - 1))
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut.trimEnd()}…`
}

/** Plain text of at most maxLength characters: no markup, no invisible characters, single spaces. */
export function sanitizeText(input: unknown, maxLength: number): string {
  if (typeof input !== 'string' || maxLength <= 0) return ''
  const withoutMarkup = stripMarkup(input.slice(0, RAW_INPUT_LIMIT))
  const plain = dropUnsafeUrls(dropInvisible(flattenMarkdown(withoutMarkup)))
  return truncate(plain.replace(/\s+/gu, ' ').trim(), maxLength)
}

function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (!PUBLIC_HOSTNAME.test(host)) return false
  const topLevel = host.slice(host.lastIndexOf('.') + 1)
  return !PRIVATE_SUFFIXES.includes(topLevel)
}

/**
 * The normalised URL if it is a plain http(s) link to a public host name, otherwise undefined. Refused:
 * every other scheme (javascript:, data:, file:), embedded credentials ("https://bank.example@evil.example"),
 * IP addresses and internal host names, and anything with whitespace or quotes in it.
 */
export function safeHttpUrl(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined
  const candidate = input.trim()
  if (candidate.length === 0 || candidate.length > MAX_URL_LENGTH) return undefined
  if (/[\s<>"'`\\\p{C}]/u.test(candidate)) return undefined
  if (!URL.canParse(candidate)) return undefined
  const url = new URL(candidate)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
  if (url.username !== '' || url.password !== '') return undefined
  return isPublicHostname(url.hostname) ? url.href : undefined
}

export function hostOf(url: string): string {
  return URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, '') : ''
}

const PHONE_IN_TEXT = /(?<![\d\p{L}+])(?:\+\d{1,3}|\(?0)[\d ()/-]{5,18}\d(?![\d\p{L}])/gu
const DATE_SHAPED = /^\(?\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/

/**
 * The first business phone number in already sanitised text, reduced to digits and separators. Only
 * numbers with a trunk or country prefix count, so that prices, dates and article numbers are not taken
 * for one. It comes from a public web page and is a hint for staff, nothing the system dials.
 */
export function extractPhone(text: string): string | undefined {
  for (const match of text.matchAll(PHONE_IN_TEXT)) {
    const candidate = match[0].replace(/\s+/g, ' ').trim()
    const digits = candidate.replace(/\D/g, '').length
    if (digits >= 7 && digits <= 15 && !DATE_SHAPED.test(candidate)) return candidate
  }
  return undefined
}

/** ISO timestamp for a date string of the provider, or undefined if it is not a plausible date. */
export function toIsoDate(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length === 0 || input.length > 64) return undefined
  const time = Date.parse(input)
  if (Number.isNaN(time)) return undefined
  const year = new Date(time).getUTCFullYear()
  return year >= 2000 && year <= 2100 ? new Date(time).toISOString() : undefined
}

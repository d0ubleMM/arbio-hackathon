import { tavily } from '@tavily/core'
import type { SearchParameterValues } from '@tavily/core/parameters'
import { z } from 'zod'
import type { AdapterDeps, ApplianceHelp, ExternalLookup, ExternalProvider, LanguageTag, OutageHint, TavilyConfig } from '@core/contracts'
import { buildDomainMap, hostWithin, manufacturerDomainsFor, OPEN_WEB_EXCLUDED_DOMAINS, type ManufacturerDomainMap } from './brands'
import { LookupProviderError, type LookupProviderReason } from './errors'
import { toQueryLanguage, validateApplianceInput, validateOutageInput, validateTradespeopleInput } from './inputs'
import { applianceHelpQuery, outageQuery, tradespeopleQuery } from './queries'
import { extractPhone, hostOf, safeHttpUrl, sanitizeText, toIsoDate } from './sanitize'

/**
 * WEB LOOKUPS THROUGH TAVILY (extension, behind the feature flag externalLookup).
 *
 * Outbound: only queries built from validated closed inputs through fixed templates (inputs.ts, queries.ts).
 * No generated answer is requested, and no identifier of a person or session is attached to a request.
 * Inbound: every result is untrusted web content. It is reduced to plain text and http(s) links
 * (sanitize.ts) and returned as a hint for staff. Nothing here feeds a decision, a ticket or a guest message.
 */

/** Option names and value types come from the SDK's own parameter table, so a renamed option fails the type check. */
export type TavilySearchOptions = Partial<
  Pick<
    SearchParameterValues,
    | 'searchDepth'
    | 'topic'
    | 'maxResults'
    | 'includeAnswer'
    | 'includeRawContent'
    | 'includeImages'
    | 'includePublishedDate'
    | 'language'
    | 'includeDomains'
    | 'excludeDomains'
  >
> & {
  /** Seconds. */
  timeout?: number
}

export interface TavilyExtractOptions {
  query?: string
  chunksPerSource?: number
  format?: 'markdown' | 'text'
  extractDepth?: 'basic' | 'advanced'
  /** Seconds, 1 to 60. */
  timeout?: number
}

/** The part of the SDK client this adapter uses. Tests inject a fake; every answer is validated as unknown. */
export interface TavilyClientLike {
  search(query: string, options: TavilySearchOptions): Promise<unknown>
  extract?(urls: string[], options: TavilyExtractOptions): Promise<unknown>
}

export interface TavilyLookupSettings extends TavilyConfig {
  /** Language of the templates where the port passes none (tradespeople, outages). Default "de". */
  defaultLanguage?: LanguageTag
  /** Results per lookup, 1 to 10. Default 5. */
  maxResults?: number
  timeoutSeconds?: number
  /** Appliance help reads the matching passages of the best pages in a second call. Default true. */
  extractPassages?: boolean
  /** Repeated lookups are answered from memory for a while, which saves credits. Default true. */
  cacheResults?: boolean
  /** Extra or corrected brand-to-domain entries for appliance help, e.g. { Stiebel: ['stiebel-eltron.de'] }. */
  manufacturerDomains?: ManufacturerDomainMap
  /**
   * For a known brand whose own sites give nothing: search the open web instead. Default false, because the
   * open web answers error codes with videos and forums (verify-partners.json, C7b).
   */
  applianceOpenWebFallback?: boolean
}

export interface TavilyLookupDeps extends AdapterDeps {
  client?: TavilyClientLike
}

type LookupKind = 'tradespeople' | 'appliance_help' | 'area_outage'
/** Where an appliance search looked: only the manufacturer's sites, or the open web. Logged as a label. */
type SearchScope = 'manufacturer' | 'open_web'

interface Hit {
  url: string
  host: string
  title: string
  content: string
  publishedDate?: string
}

const TEXT_LIMITS = { name: 120, title: 160, summary: 400, applianceExtract: 1200, outageExtract: 500, phoneSearch: 2000 }
const TTL_MS = { tradespeople: 60 * 60_000, appliance: 6 * 60 * 60_000, outage: 5 * 60_000 }
const MAX_CACHE_ENTRIES = 200
const PASSAGE_PAGES = 3
/** Asked for on top of maxResults, because results with unusable links are dropped. */
const SPARE_RESULTS = 3

const SearchEnvelope = z.object({ results: z.array(z.unknown()) })
const SearchHitShape = z.object({
  title: z.string().nullish(),
  url: z.string(),
  content: z.string().nullish(),
  publishedDate: z.string().nullish(),
})
const ExtractHitShape = z.object({ url: z.string(), rawContent: z.string().nullish() })

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : min
}

function createSdkClient(apiKey: string): TavilyClientLike {
  // Without a key the SDK would silently fall back to its environment variable or to keyless mode.
  if (typeof apiKey !== 'string' || apiKey.trim() === '') throw new Error('Tavily API key missing')
  const client = tavily({ apiKey })
  return {
    search: (query, options) => client.search(query, options),
    extract: (urls, options) => client.extract(urls, options),
  }
}

function reasonForStatus(status: number): LookupProviderReason {
  if (status === 401 || status === 403) return 'unauthorized'
  if (status === 429) return 'rate_limited'
  if (status === 432 || status === 433) return 'quota_exceeded'
  if (status === 400 || status === 422) return 'bad_request'
  return 'unavailable'
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined
  return typeof error.status === 'number' ? error.status : undefined
}

/** Maps whatever the client threw to a closed reason. Provider messages are dropped, they may echo the request. */
function toProviderError(error: unknown): LookupProviderError {
  if (error instanceof LookupProviderError) return error
  const status = statusOf(error)
  if (status !== undefined) return new LookupProviderError(reasonForStatus(status), status)
  const timedOut = error instanceof Error && /timed out/i.test(error.message)
  return new LookupProviderError(timedOut ? 'timeout' : 'unavailable')
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new LookupProviderError('timeout')), ms)
  })
  return Promise.race([work, expired]).finally(() => clearTimeout(timer))
}

interface Cache<T> {
  through(key: string, ttlMs: number, load: () => Promise<T>): Promise<T>
}

/** Keeps the promise, so that two identical lookups at the same moment cost one request. Failures are not kept. */
function createCache<T>(now: () => number, enabled: boolean): Cache<T> {
  const entries = new Map<string, { expiresAt: number; value: Promise<T> }>()
  return {
    through(key, ttlMs, load) {
      if (!enabled) return load()
      const hit = entries.get(key)
      if (hit && hit.expiresAt > now()) return hit.value
      const value = load()
      entries.delete(key)
      entries.set(key, { expiresAt: now() + ttlMs, value })
      value.catch(() => {
        if (entries.get(key)?.value === value) entries.delete(key)
      })
      for (const oldest of entries.keys()) {
        if (entries.size <= MAX_CACHE_ENTRIES) break
        entries.delete(oldest)
      }
      return value
    },
  }
}

function parseHits(raw: unknown, limit: number): Hit[] {
  const envelope = SearchEnvelope.safeParse(raw)
  if (!envelope.success) throw new LookupProviderError('bad_response')
  const hits = new Map<string, Hit>()
  for (const item of envelope.data.results) {
    if (hits.size >= limit) break
    const parsed = SearchHitShape.safeParse(item)
    if (!parsed.success) continue
    const url = safeHttpUrl(parsed.data.url)
    if (url === undefined || hits.has(url)) continue
    const hit: Hit = { url, host: hostOf(url), title: parsed.data.title ?? '', content: parsed.data.content ?? '' }
    if (typeof parsed.data.publishedDate === 'string') hit.publishedDate = parsed.data.publishedDate
    hits.set(url, hit)
  }
  return [...hits.values()]
}

/** Passages by page. Only pages that were asked for count: an answer cannot bring in another source. */
function parsePassages(raw: unknown, requested: readonly string[]): Map<string, string> {
  const passages = new Map<string, string>()
  const envelope = SearchEnvelope.safeParse(raw)
  if (!envelope.success) return passages
  for (const item of envelope.data.results) {
    const parsed = ExtractHitShape.safeParse(item)
    if (!parsed.success) continue
    const url = safeHttpUrl(parsed.data.url)
    if (url !== undefined && requested.includes(url)) passages.set(url, parsed.data.rawContent ?? '')
  }
  return passages
}

function toProvider(hit: Hit): ExternalProvider {
  const name = sanitizeText(hit.title, TEXT_LIMITS.name) || hit.host
  const provider: ExternalProvider = { name, url: hit.url, summary: sanitizeText(hit.content, TEXT_LIMITS.summary), source: hit.host }
  const phone = extractPhone(`${name} ${sanitizeText(hit.content, TEXT_LIMITS.phoneSearch)}`)
  if (phone !== undefined) provider.phone = phone
  return provider
}

function toApplianceHelp(hit: Hit, passage: string | undefined): ApplianceHelp {
  const fromPage = sanitizeText(passage, TEXT_LIMITS.applianceExtract)
  return {
    title: sanitizeText(hit.title, TEXT_LIMITS.title) || hit.host,
    url: hit.url,
    extract: fromPage !== '' ? fromPage : sanitizeText(hit.content, TEXT_LIMITS.applianceExtract),
  }
}

function toOutageHint(hit: Hit): OutageHint {
  const hint: OutageHint = {
    title: sanitizeText(hit.title, TEXT_LIMITS.title) || hit.host,
    url: hit.url,
    extract: sanitizeText(hit.content, TEXT_LIMITS.outageExtract),
  }
  const publishedAt = toIsoDate(hit.publishedDate)
  if (publishedAt !== undefined) hint.publishedAt = publishedAt
  return hint
}

export function createTavilyLookup(config: TavilyLookupSettings, deps: TavilyLookupDeps): ExternalLookup {
  const client = deps.client ?? createSdkClient(config.apiKey)
  const now = (): number => deps.clock?.now().getTime() ?? Date.now()
  const defaultLanguage = toQueryLanguage(config.defaultLanguage ?? 'de')
  const maxResults = clamp(config.maxResults ?? 5, 1, 10)
  const timeoutSeconds = clamp(config.timeoutSeconds ?? 10, 1, 60)
  // The SDK has its own timeout; this one also covers a client that never settles.
  const hardTimeoutMs = (timeoutSeconds + 2) * 1000
  const cacheEnabled = config.cacheResults !== false
  const caches = {
    tradespeople: createCache<ExternalProvider[]>(now, cacheEnabled),
    appliance: createCache<ApplianceHelp[]>(now, cacheEnabled),
    outage: createCache<OutageHint[]>(now, cacheEnabled),
  }

  const domainMap = buildDomainMap(config.manufacturerDomains)

  async function search(kind: LookupKind, query: string, options: TavilySearchOptions, scope?: SearchScope): Promise<Hit[]> {
    const started = now()
    const request: TavilySearchOptions = {
      topic: 'general',
      maxResults: maxResults + SPARE_RESULTS,
      // No generated answer: staff get sources to read, not a model's summary of them.
      includeAnswer: false,
      includeRawContent: false,
      includeImages: false,
      timeout: timeoutSeconds,
      ...options,
    }
    try {
      const hits = parseHits(await withTimeout(client.search(query, request), hardTimeoutMs), maxResults)
      deps.logger.info('tavily lookup done', { lookup: kind, scope, results: hits.length, ms: now() - started })
      return hits
    } catch (error) {
      const failure = toProviderError(error)
      deps.logger.warn('tavily lookup failed', { lookup: kind, scope, reason: failure.reason, status: failure.status })
      throw failure
    }
  }

  /** Best effort: if the second call fails, the search snippets are used. */
  async function readPassages(urls: string[], query: string): Promise<Map<string, string>> {
    if (config.extractPassages === false || client.extract === undefined || urls.length === 0) return new Map()
    const options: TavilyExtractOptions = { query, chunksPerSource: 3, format: 'text', extractDepth: 'basic', timeout: timeoutSeconds }
    try {
      return parsePassages(await withTimeout(client.extract(urls, options), hardTimeoutMs), urls)
    } catch (error) {
      deps.logger.warn('tavily passages failed', { lookup: 'appliance_help', reason: toProviderError(error).reason })
      return new Map()
    }
  }

  /**
   * For a known brand: only the manufacturer's own sites, and hits outside them are dropped even if the
   * provider returns them. For an unknown brand: the open web without video and social sites.
   */
  async function searchAppliance(query: string, language: string, domains: string[] | undefined): Promise<Hit[]> {
    const base: TavilySearchOptions = { searchDepth: 'advanced', language }
    if (domains !== undefined) {
      const own = await search('appliance_help', query, { ...base, includeDomains: domains }, 'manufacturer')
      const onDomain = own.filter(hit => hostWithin(hit.host, domains))
      if (onDomain.length > 0 || config.applianceOpenWebFallback !== true) return onDomain
    }
    return search('appliance_help', query, { ...base, excludeDomains: [...OPEN_WEB_EXCLUDED_DOMAINS] }, 'open_web')
  }

  return {
    async findTradespeople(input) {
      const { query, language } = tradespeopleQuery(validateTradespeopleInput(input), defaultLanguage)
      const found = await caches.tradespeople.through(`${language}|${query}`, TTL_MS.tradespeople, async () => {
        const hits = await search('tradespeople', query, { searchDepth: 'basic', language })
        return hits.map(toProvider)
      })
      return found.map(provider => ({ ...provider }))
    },

    async findApplianceHelp(input) {
      const parts = validateApplianceInput(input)
      const { query, passageQuery, language } = applianceHelpQuery(parts)
      const domains = manufacturerDomainsFor(domainMap, parts.brand, parts.model)
      const found = await caches.appliance.through(`${language}|${query}`, TTL_MS.appliance, async () => {
        const hits = await searchAppliance(query, language, domains)
        const passages = await readPassages(hits.slice(0, PASSAGE_PAGES).map(hit => hit.url), passageQuery)
        return hits.map(hit => toApplianceHelp(hit, passages.get(hit.url))).filter(help => help.extract !== '')
      })
      return found.map(help => ({ ...help }))
    },

    async checkAreaOutage(input) {
      const { query, language } = outageQuery(validateOutageInput(input), defaultLanguage)
      const found = await caches.outage.through(`${language}|${query}`, TTL_MS.outage, async () => {
        const hits = await search('area_outage', query, { searchDepth: 'basic', language, includePublishedDate: true })
        return hits.map(toOutageHint)
      })
      return found.map(hint => ({ ...hint }))
    },
  }
}

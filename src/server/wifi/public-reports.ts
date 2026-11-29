import { SaxesParser } from 'saxes'
import { z } from 'zod'
import type { ExternalLookup, OutageHint } from '@core/contracts'

type AreaLookup = Pick<ExternalLookup, 'checkAreaOutage'>

// The publisher URL identifies the source. Google's news article URL is a redirect.
function newsItems(xml: string): OutageHint[] {
  const parser = new SaxesParser()
  const stack: string[] = []
  const items: OutageHint[] = []
  let item: OutageHint | undefined
  let channel = false
  parser.on('doctype', () => { throw Error('Unexpected feed doctype') })
  parser.on('opentag', tag => {
    stack.push(tag.name)
    const path = stack.join('/')
    if (path === 'rss/channel') channel = true
    if (path === 'rss/channel/item') item = {title:'', url:'', extract:'', publishedAt:''}
    if (path === 'rss/channel/item/source' && item) item.url = String(tag.attributes.url ?? '')
  })
  function content(text: string) {
    if (!item || stack.length !== 4) return
    if (stack[3] === 'title') item.title += text
    if (stack[3] === 'pubDate') item.publishedAt += text
  }
  parser.on('text', content)
  parser.on('cdata', content)
  parser.on('closetag', () => {
    if (stack.join('/') === 'rss/channel/item' && item) {
      if (item.title && item.url && item.publishedAt && items.length < 100) items.push(item)
      item = undefined
    }
    stack.pop()
  })
  parser.write(xml).close()
  if (!channel) throw Error('Unexpected news response')
  return items
}

const regionalNews = z.object({searchResults:z.array(z.object({
  title:z.string(), date:z.string(), shareURL:z.string().optional(), detailsweb:z.string().optional(),
  topline:z.string().optional(),
}).passthrough())})

async function boundedText(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw Error('Missing news feed')
  const decoder = new TextDecoder()
  let size = 0
  let result = ''
  try {
    for (;;) {
      const {done, value} = await reader.read()
      if (done) return result + decoder.decode()
      size += value.length
      if (size > 512_000) throw Error('Oversized news feed')
      result += decoder.decode(value, {stream:true})
    }
  } finally { await reader.cancel().catch(() => {}) }
}

/** One source may take this long. The engine waits for the diagnosis inside its queue, so the limit is short. */
export const PUBLIC_SOURCE_TIMEOUT_MS = 2000
const SUCCESS_TTL_MS = 5 * 60_000
/** A failed look-up is not repeated at once: every check during an outage of the sources would wait again. */
const FAILURE_TTL_MS = 3 * 60_000

/**
 * The public look-up of the Wi-Fi diagnosis is off unless the operator switches it on (WIFI_PUBLIC_LOOKUP=1):
 * it asks outside news sources about the guest's city, and the diagnosis is complete without it (measurement
 * and earlier reports). null tells the diagnosis that no public search is configured.
 */
export function wifiPublicLookup(env: Readonly<Record<string, string | undefined>>, primary?: AreaLookup, send: typeof fetch = fetch): AreaLookup | null {
  return env.WIFI_PUBLIC_LOOKUP === '1' ? publicWifiReports(primary, send) : null
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Public outage source timed out')), ms)
    timer.unref?.()
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

export function publicWifiReports(primary?: AreaLookup, send: typeof fetch = fetch, now: () => number = Date.now, timeoutMs = PUBLIC_SOURCE_TIMEOUT_MS): AreaLookup {
  const cache = new Map<string, {until: number; promise: Promise<OutageHint[]>}>()
  return { async checkAreaOutage(input) {
    if (input.kind !== 'internet') return []
    const city = input.city.trim().replace(/[^\p{L}\p{M}\p{N} .-]/gu,' ').slice(0,100)
    if (!city.trim()) return []
    const postalCode = input.postalCode?.trim().replace(/[^a-z0-9 -]/gi,'').slice(0,12)
    const key = JSON.stringify([city,postalCode])
    const cached = cache.get(key)
    if (cached && cached.until > now()) return cached.promise
    const url = new URL('https://news.google.com/rss/search')
    url.search = new URLSearchParams({q:'"' + city + '" (Internetstörung OR Internetausfall OR Glasfaserstörung OR "Internet-Ausfall" OR "Internet-Störung" OR "internet outage" OR "broadband outage") when:1d',
      hl:'de',gl:'DE',ceid:'DE:de'}).toString()
    async function get(source: URL) {
      const response = await send(source, {redirect:'error',signal:AbortSignal.timeout(timeoutMs)})
      if (!response.ok) { await response.body?.cancel(); throw Error('Regional news source unavailable') }
      return boundedText(response)
    }
    async function readRegionalNews() {
      const regional = new URL('https://www.tagesschau.de/api2u/search/')
      regional.search = new URLSearchParams({searchText:'Internetausfall ' + city,pageSize:'5'}).toString()
      const {searchResults} = regionalNews.parse(JSON.parse(await get(regional)))
      return searchResults.map(article => ({title:article.title, extract:article.topline ?? '',
        url:article.shareURL || article.detailsweb || '',publishedAt:article.date}))
    }
    if (cache.size >= 256) cache.delete(cache.keys().next().value!)
    // Every source is bounded, also the configured search and a body that arrives slowly.
    const sources = [within(get(url).then(newsItems),timeoutMs),within(readRegionalNews(),timeoutMs)]
    if (primary) sources.push(within(primary.checkAreaOutage(input),timeoutMs))
    const promise = Promise.allSettled(sources).then(results => {
      const successful = results.filter(result => result.status === 'fulfilled')
      if (!successful.length) throw new AggregateError(results.flatMap(r => r.status === 'rejected' ? [r.reason] : []),'Public outage sources unavailable')
      return successful.flatMap(result => result.value)
    })
    const entry = {until:now() + SUCCESS_TTL_MS, promise}
    cache.set(key, entry)
    try { return await promise } catch (error) {
      // The failure stays cached for a few minutes, counted from now, so that the next checks answer at once.
      if (cache.get(key) === entry) entry.until = now() + FAILURE_TTL_MS
      throw error
    }
  }}
}

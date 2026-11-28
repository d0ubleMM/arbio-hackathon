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

export function publicWifiReports(primary?: AreaLookup, send = fetch): AreaLookup {
  const cache = new Map<string, {until: number; promise: Promise<OutageHint[]>}>()
  return { async checkAreaOutage(input) {
    if (input.kind !== 'internet') return []
    const city = input.city.trim().replace(/[^\p{L}\p{M}\p{N} .-]/gu,' ').slice(0,100)
    if (!city.trim()) return []
    const postalCode = input.postalCode?.trim().replace(/[^a-z0-9 -]/gi,'').slice(0,12)
    const key = JSON.stringify([city,postalCode])
    const cached = cache.get(key)
    if (cached && cached.until > Date.now()) return cached.promise
    const url = new URL('https://news.google.com/rss/search')
    url.search = new URLSearchParams({q:'"' + city + '" (Internetstörung OR Internetausfall OR Glasfaserstörung OR "Internet-Ausfall" OR "Internet-Störung" OR "internet outage" OR "broadband outage") when:1d',
      hl:'de',gl:'DE',ceid:'DE:de'}).toString()
    async function get(source: URL) {
      const response = await send(source, {redirect:'error',signal:AbortSignal.timeout(5500)})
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
    const sources = [get(url).then(newsItems),readRegionalNews()]
    if (primary) sources.push(primary.checkAreaOutage(input))
    const promise = Promise.allSettled(sources).then(results => {
      const successful = results.filter(result => result.status === 'fulfilled')
      if (!successful.length) throw new AggregateError(results.flatMap(r => r.status === 'rejected' ? [r.reason] : []),'Public outage sources unavailable')
      return successful.flatMap(result => result.value)
    })
    cache.set(key, {until:Date.now() + 5 * 60_000, promise})
    try { return await promise } catch (error) {
      if (cache.get(key)?.promise === promise) cache.delete(key)
      throw error
    }
  }}
}

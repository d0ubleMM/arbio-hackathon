import { describe, expect, it, vi } from 'vitest'
import type { OutageHint } from '@core/contracts'
import { decisionApi } from '@core/decision'
import { reconcilerApi } from '@core/reconciler'
import { visibilityApi } from '@core/visibility'
import { WIFI_CHECK } from '../../core/wifi'
import { createEngine } from '../engine'
import { createHarness, S06 } from '../engine/io/test-support'
import { PUBLIC_SEARCH_PENDING } from './diagnostics'
import { PUBLIC_SOURCE_TIMEOUT_MS, publicWifiReports, wifiPublicLookup } from './public-reports'
import { PUBLIC_SEARCH_WAIT_MS } from './ticket'

/**
 * Audit item wlan-7: the public news look-up of the Wi-Fi diagnosis is off by default, short, does not repeat a
 * failure at once, and does not hold the engine's queue while a source is slow.
 */

const area = { kind: 'internet' as const, city: 'Berlin', postalCode: '12047' }
const rss = '<rss><channel><item><title>Internet-Ausfall in Berlin</title><pubDate>Sat, 28 Nov 2026 10:30:00 GMT</pubDate><source url="https://one.example">News</source></item></channel></rss>'

describe('wlan-7: the public look-up', () => {
  it('is off unless the operator switches it on', () => {
    expect(wifiPublicLookup({})).toBeNull()
    expect(wifiPublicLookup({ WIFI_PUBLIC_LOOKUP: '0' })).toBeNull()
    expect(wifiPublicLookup({ WIFI_PUBLIC_LOOKUP: 'true' })).toBeNull()
    expect(wifiPublicLookup({ WIFI_PUBLIC_LOOKUP: '1' })).not.toBeNull()
  })

  it('gives a source two seconds at most, also the configured search and a body that never ends', async () => {
    expect(PUBLIC_SOURCE_TIMEOUT_MS).toBeLessThanOrEqual(2000)
    const never = new Promise<OutageHint[]>(() => {})
    const hanging = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      return new Promise<Response>(() => {})
    })
    const reader = publicWifiReports({ checkAreaOutage: () => never }, hanging as unknown as typeof fetch, Date.now, 40)
    const started = Date.now()
    await expect(reader.checkAreaOutage(area)).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('caches a failure for a few minutes instead of asking the sources again at every check', async () => {
    let now = Date.parse('2026-11-28T10:00:00.000Z')
    const send = vi.fn(async () => new Response(null, { status: 503 }))
    const reader = publicWifiReports(undefined, send as unknown as typeof fetch, () => now)
    await expect(reader.checkAreaOutage(area)).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(2)
    now += 60_000
    await expect(reader.checkAreaOutage(area)).rejects.toThrow()
    now += 100_000
    await expect(reader.checkAreaOutage(area)).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(2)
    // After a few minutes the sources are asked again, and a success is served from then on.
    now += 60_000
    send.mockImplementation(async () => new Response(rss))
    expect((await reader.checkAreaOutage(area)).map((hint) => hint.url)).toContain('https://one.example')
    expect(send).toHaveBeenCalledTimes(4)
    expect(await reader.checkAreaOutage(area)).not.toHaveLength(0)
    expect(send).toHaveBeenCalledTimes(4)
  })

  it('does not hold the engine while a source is slow: the job is opened at once and the result follows with the next check', async () => {
    const h = createHarness()
    Object.assign(h.deps.core, { decision: decisionApi, reconciler: reconcilerApi, visibility: visibilityApi })
    let release: (hints: OutageHint[]) => void = () => {}
    const slow = new Promise<OutageHint[]>((resolve) => { release = resolve })
    const search = vi.fn(() => slow)
    h.deps.extensions.wifiPublicReports = { checkAreaOutage: search }
    const engine = createEngine(h.deps)
    await engine.start()
    try {
      const reservationId = S06.hoffmann
      const id = await engine.openCase({ reservationId, language: 'de', channel: 'web' })
      const say = (text: string) => engine.submit([{ actor: { kind: 'guest', reservationId }, payload: { type: 'guest.message_received', messageId: h.deps.ids.next('message'), caseId: id, text, mediaIds: [], via: 'chat' } }])
      await say('Das WLAN funktioniert nicht.')
      const started = Date.now()
      await say('Es funktioniert immer noch nicht.')
      // The message is through although the search has not answered: the engine waited the short limit only.
      expect(Date.now() - started).toBeLessThan(PUBLIC_SEARCH_WAIT_MS + 1500)
      const job = () => Object.values(engine.world().tickets).find((t) => t.caseIds.includes(id) && t.derivedFrom.workRuleId === WIFI_CHECK)
      expect(job()?.brief.problem).toContain(PUBLIC_SEARCH_PENDING)
      expect(search).toHaveBeenCalledTimes(1)
      // The search answers; the next tick after a few seconds completes the report.
      release([{ title: 'Internet outage in Wien / Vienna', url: 'https://provider-one.test/status', extract: 'Glasfaser-Störung', publishedAt: new Date().toISOString() }])
      await engine.tick()
      expect(job()?.brief.problem).toContain(PUBLIC_SEARCH_PENDING)
      h.clock.set(new Date(h.clock.now().getTime() + 30_000))
      await engine.tick()
      const lines = job()?.brief.problem ?? []
      expect(lines).not.toContain(PUBLIC_SEARCH_PENDING)
      expect(lines.join(' ')).toContain('provider-one.test')
    } finally {
      await engine.stop()
    }
  })
})

import type { WifiProbe } from '@core/contracts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

const endpoint = z.strictObject({ url: z.url(), token: z.string().min(24) })
const response = z.strictObject({ unitId: z.string(), challenge: z.uuid(), dns: z.boolean(), https: z.boolean() })

/** Destinations and per-probe tokens come exclusively from operator configuration. */
export function configuredWifiProbe(raw?: string, send: typeof fetch = fetch): WifiProbe | undefined {
  if (!raw?.trim()) return undefined
  const configured = z.record(z.string(), endpoint).parse(JSON.parse(raw))
  for (const item of Object.values(configured)) {
    const url = new URL(item.url)
    const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname)
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')))
      throw Error('WIFI_PROBES requires HTTPS endpoints or a loopback HTTP endpoint.')
  }
  return async unitId => {
    if (!Object.hasOwn(configured, unitId)) return 'unconfigured'
    const {url,token} = configured[unitId]
    const challenge = randomUUID()
    try {
      const res = await send(url, {redirect:'error', cache:'no-store', signal:AbortSignal.timeout(4500),
        headers:{authorization:'Bearer ' + token, 'x-measurement-id':challenge}})
      if (!res.ok) { await res.body?.cancel(); return 'unreachable' }
      const measured = response.safeParse(await res.json())
      if (!measured.success || measured.data.unitId !== unitId || measured.data.challenge !== challenge) return 'unreachable'
      const {dns,https} = measured.data
      return dns ? (https ? 'online' : 'https_failed') : (https ? 'dns_failed' : 'both_failed')
    } catch { return 'unreachable' }
  }
}

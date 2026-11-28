import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asId, type UnitId } from '@core/contracts'
import { openWifiMonitoring, wifiReadingPath } from './monitoring'
import { publicWifiReports } from './public-reports'

it('authenticates readings to one apartment, preserves measurements across restarts and expires them',async () => {
  const dir = mkdtempSync(join(tmpdir(),'arbio-probe-'))
  let now = Date.now()
  let site = openWifiMonitoring(dir,undefined,() => now)
  const token = 'a'.repeat(40)
  const unit = asId<UnitId>('unit-a')
  const report = (at:number,dns=true,https=true,unitId:string=unit,secret=token) => site.app.request(wifiReadingPath,{method:'POST',
    headers:{authorization:'Bearer ' + secret,'content-type':'application/json'},body:JSON.stringify({unitId,measuredAt:at,dns,https})})
  try {
    site.enroll(unit,token)
    expect(await site.probe(unit)).toBe('unreachable')
    expect((await report(now,true,true,'unit-b')).status).toBe(401)
    expect((await report(now,true,true,unit,'b'.repeat(40))).status).toBe(401)
    expect((await report(now+60_000)).status).toBe(409)
    expect((await report(now,false,true)).status).toBe(204)
    expect((await report(now,false,true)).status).toBe(204)
    expect((await report(now,true,true)).status).toBe(409)
    expect((await report(now-1000)).status).toBe(409)
    site.close()
    site = openWifiMonitoring(dir,undefined,() => now)
    expect(await site.probe(unit)).toBe('dns_failed')
    now += 180_000
    expect(await site.probe(unit)).toBe('unreachable')
    expect(await site.probe(asId('other'))).toBe('unconfigured')
    const freshToken = 'b'.repeat(40)
    site.enroll(unit,freshToken,true)
    expect((await report(now)).status).toBe(401)
    expect((await report(now,true,true,unit,freshToken)).status).toBe(204)
    expect(site.revoke(unit)).toBe(true)
    expect((await report(now,true,true,unit,freshToken)).status).toBe(401)
  } finally {site.close();rmSync(dir,{recursive:true,force:true})}
})

it('parses dated public regional headlines from independent publishers and coalesces city searches', async () => {
  const rss = '<rss><channel>' + ['one','two'].map(host =>
    '<item><title>Internet-Ausfall in Berlin &amp; Umgebung</title><pubDate>Sat, 28 Nov 2026 10:30:00 GMT</pubDate><source url="https://' + host + '.example">News</source></item>').join('') + '</channel></rss>'
  const send = vi.fn(async () => new Response(rss))
  const reader = publicWifiReports(undefined,send)
  const area = {kind:'internet' as const,city:'Berlin',postalCode:'12047'}
  const [hints] = await Promise.all([reader.checkAreaOutage(area),reader.checkAreaOutage(area)])
  expect(send).toHaveBeenCalledTimes(2)
  expect(hints.map(h=>h.url)).toEqual(['https://one.example','https://two.example'])
  expect(hints[0].title).toContain('& Umgebung')
  const supplemented = publicWifiReports({checkAreaOutage:async () => []},send)
  expect(await supplemented.checkAreaOutage(area)).toHaveLength(2)
  const regionOnly = publicWifiReports(undefined, async url => String(url).includes('tagesschau.de')
    ? Response.json({searchResults:[{title:'Internet-Ausfall in Berlin',date:'2026-11-28T12:00:00Z',shareURL:'https://www.tagesschau.de/story'}]})
    : new Response(null,{status:503}))
  expect((await regionOnly.checkAreaOutage(area))[0].url).toBe('https://www.tagesschau.de/story')
  const wrong = publicWifiReports(undefined,async()=>new Response('<html>blocked</html>'))
  await expect(wrong.checkAreaOutage(area)).rejects.toThrow()
})

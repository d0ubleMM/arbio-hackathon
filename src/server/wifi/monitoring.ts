import { createHash, timingSafeEqual } from 'node:crypto'
import { preparePrivateSqliteFile } from '@shared/private-sqlite-file'
import { resolve, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { WifiProbe } from '@core/contracts'

export const wifiReadingPath = '/api/wifi/readings'
export const unitName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/)
const reading = z.strictObject({unitId:unitName, measuredAt:z.number().int().positive(), dns:z.boolean(), https:z.boolean()})
const freshness = 180_000
const digest = (value: string) => createHash('sha256').update(value).digest()
export const wifiStateDir = () => resolve(process.env.WIFI_STATE_DIR || join(process.env.DATA_DIR || 'var','wifi'))

export function openWifiMonitoring(dir: string, pull?: WifiProbe, now = Date.now) {
  const path = join(dir,'measurements.sqlite')
  preparePrivateSqliteFile(path)
  const db = new DatabaseSync(path,{timeout:1500})
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS wifi_units(unit TEXT PRIMARY KEY, credential BLOB NOT NULL, measured INTEGER, dns INTEGER, https INTEGER);`)
  const get = db.prepare('SELECT credential,measured,dns,https FROM wifi_units WHERE unit=?')
  const update = db.prepare('UPDATE wifi_units SET measured=?,dns=?,https=? WHERE unit=? AND credential=? AND (measured IS NULL OR measured<?)')
  const app = new Hono()
  app.post(wifiReadingPath,bodyLimit({maxSize:1024,onError:c => c.body(null,413)}),async c => {
    const token = c.req.header('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/)?.[1]
    if (!token) return c.body(null,401)
    const sample = reading.safeParse(await c.req.json().catch(() => null))
    if (!sample.success) return c.body(null,400)
    const {unitId,measuredAt,dns,https} = sample.data
    const row = get.get(unitId)
    const credential = digest(token)
    const authenticated = timingSafeEqual(credential, row ? Buffer.from(row.credential as Uint8Array) : Buffer.alloc(32))
    if (!row || !authenticated) return c.body(null,401)
    const age = now() - measuredAt
    if (age < -15_000 || age >= freshness) return c.body(null,409)
    const result = update.run(measuredAt,+dns,+https,unitId,credential,measuredAt)
    if (result.changes === 0 && (row.measured !== measuredAt || row.dns !== +dns || row.https !== +https)) return c.body(null,409)
    return c.body(null,204)
  })
  const probe: WifiProbe = async unit => {
    const row = get.get(unit)
    if (!row) return pull ? pull(unit) : 'unconfigured'
    if (typeof row.measured !== 'number' || now() - row.measured >= freshness || row.measured > now() + 15_000) return 'unreachable'
    return row.dns ? (row.https ? 'online' : 'https_failed') : (row.https ? 'dns_failed' : 'both_failed')
  }
  return {app, probe, close:() => db.close(),
    revoke(unit:string) { return db.prepare('DELETE FROM wifi_units WHERE unit=?').run(unitName.parse(unit)).changes === 1 },
    enroll(unit:string, token:string, replace = false) {
    unitName.parse(unit)
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw Error('Invalid site credential')
    if (replace) {
      const result = db.prepare('UPDATE wifi_units SET credential=?,measured=NULL,dns=NULL,https=NULL WHERE unit=?').run(digest(token),unit)
      if (!result.changes) throw Error('Unit is not paired')
    } else {
      db.prepare('INSERT INTO wifi_units(unit,credential) VALUES(?,?)').run(unit,digest(token))
    }
  }}
}

import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { openWifiMonitoring, unitName, wifiReadingPath, wifiStateDir } from '../src/server/wifi/monitoring'

const {values} = parseArgs({options:{unit:{type:'string'},server:{type:'string'},out:{type:'string'},replace:{type:'boolean'},revoke:{type:'boolean'}}})
if (values.revoke) {
  if (!values.unit || values.server || values.out || values.replace) throw Error('Usage: npm run wifi:pair -- --revoke --unit UNIT')
  const monitoring = openWifiMonitoring(wifiStateDir())
  try {
    if (!monitoring.revoke(values.unit)) throw Error('Unit is not paired')
    console.log('Messpunkt abgemeldet.')
  } finally { monitoring.close() }
  process.exit(0)
}
if (!values.unit || !values.server || !values.out) throw Error('Usage: npm run wifi:pair -- --unit UNIT --server HTTPS_ORIGIN --out DIRECTORY')
const unit = unitName.parse(values.unit)
const origin = new URL(values.server)
const loopback = ['localhost','127.0.0.1','[::1]'].includes(origin.hostname)
if ((origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:')) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
  throw Error('Use the HTTPS origin of the Arbio server (HTTP is supported on loopback).')
const destination = resolve(values.out)
mkdirSync(destination,{recursive:true,mode:0o700})
const bundle = mkdtempSync(join(destination,unit + '-'))
const monitoring = openWifiMonitoring(wifiStateDir())
try {
  const token = randomBytes(32).toString('base64url')
  const script = fileURLToPath(new URL('./wifi-probe.mjs',import.meta.url))
  copyFileSync(script,join(bundle,basename(script)))
  writeFileSync(join(bundle,'probe.env'), ['WIFI_UNIT_ID=' + unit,'WIFI_PROBE_TOKEN=' + token,'WIFI_REPORT_URL=' + origin.origin + wifiReadingPath,''].join('\n'),{mode:0o600})
  copyFileSync(join(dirname(script),'wifi-probe.service'),join(bundle,'wifi-probe.service'))
  monitoring.enroll(unit,token,values.replace)
  console.log('Messpunkt registriert. Gerätepaket: ' + bundle)
} catch (error) {
  rmSync(bundle,{force:true,recursive:true})
  throw error
} finally { monitoring.close() }

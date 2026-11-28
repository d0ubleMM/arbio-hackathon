// Run on an Arbio-managed device whose default network is the apartment WLAN.
import { createServer } from 'node:http'
import { Resolver } from 'node:dns/promises'
import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

const { WIFI_UNIT_ID: unitId, WIFI_PROBE_TOKEN: token } = process.env
if (!unitId || !token || token.length < 24) throw Error('Set WIFI_UNIT_ID and a WIFI_PROBE_TOKEN of at least 24 characters.')
const domain = process.env.WIFI_TEST_DOMAIN || 'example.org'
const ip = process.env.WIFI_TEST_HTTPS_IP || '1.1.1.1'
if (!isIP(ip)) throw Error('WIFI_TEST_HTTPS_IP must be an IP address with a valid TLS certificate.')
const url = 'https://' + (isIP(ip) === 6 ? '[' + ip + ']' : ip) + '/'
const digest = text => createHash('sha256').update(text).digest()
const expected = digest('Bearer ' + token)
const resolverOptions = {timeout: 1800, tries: 1}
let inFlight
async function measure() {
  const resolver = new Resolver(resolverOptions)
  const stop = setTimeout(() => resolver.cancel(), 2500)
  try {
    const [dns, https] = await Promise.all([
      resolver.resolve4(domain).then(answers => answers.length > 0, () => false),
      fetch(url, {method:'HEAD', redirect:'manual', signal:AbortSignal.timeout(2500)}).then(() => true, () => false),
    ])
    return {dns, https}
  } finally { clearTimeout(stop) }
}
async function publish(url) {
  const measuredAt = Date.now()
  try {
    const result = await measure()
    const response = await fetch(url, {method:'POST', redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{authorization:'Bearer ' + token,'content-type':'application/json'},
      body:JSON.stringify({unitId,measuredAt,...result})})
    await response.body?.cancel()
    if (!response.ok) console.error('Monitoring rejected the reading:', response.status)
  } catch { console.error('Monitoring could not be reached. The next reading will retry.') }
}

if (process.env.WIFI_REPORT_URL) {
  const endpoint = new URL(process.env.WIFI_REPORT_URL)
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname))))
    throw Error('WIFI_REPORT_URL requires HTTPS or loopback HTTP.')
  async function report() {
    await publish(endpoint)
    setTimeout(report,60_000)
  }
  await report()
} else {
  const server = createServer(async (req,res) => {
    const challenge = req.headers['x-measurement-id']
    if (req.method !== 'GET' || req.url !== '/health' || !timingSafeEqual(digest(req.headers.authorization || ''), expected) ||
        typeof challenge !== 'string' || !/^[0-9a-f-]{36}$/i.test(challenge)) {
      res.writeHead(404).end()
      return
    }
    inFlight ??= measure().finally(() => { inFlight = undefined })
    try {
      const result = await inFlight
      res.writeHead(200, {'content-type':'application/json', 'cache-control':'no-store'}).end(JSON.stringify({unitId, challenge, ...result}))
    } catch { res.writeHead(503).end() }
  })
  server.listen(Number(process.env.WIFI_PROBE_PORT || 8892), '127.0.0.1')
}

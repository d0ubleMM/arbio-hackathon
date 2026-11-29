import { inactiveRetentionDays } from '../src/server/engine/retention'
import { openWifiMonitoring, wifiStateDir } from '../src/server/wifi/monitoring'
import { publicWifiReports } from '../src/server/wifi/public-reports'
import { configuredWifiProbe } from '../src/server/wifi/probe'
import { createTavilyLookup } from '../src/adapters/tavily'
import { createLogger } from '../src/server/security'
import { deskWhatsAppConfig } from '../src/server/whatsapp/provider'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAdaptorServer } from '@hono/node-server'
import { build } from 'vite'
import { createPilotApp, pilotOrigin } from '../src/server/pilot/app'
import { localPilotLoginKey } from '../src/server/pilot/login-proxy-key'
import { createPilotVerifyProvider } from '../src/server/pilot/verify-provider'
import { mainSqliteOwnership } from '../src/server/pilot/main-ownership'
import { localFrameScreen } from '../src/server/pilot/realtime-privacy'
import { openRealtimeProvider } from '../src/server/pilot/realtime-provider'
import { createRealtimeTranscriber } from '../src/server/pilot/realtime-transcribe'
import { openPilotStore } from '../src/server/pilot/store'
import { createHttpPilotTicketConnector, readTicketIntegration } from '../src/server/pilot/ticket-connector'

const env = process.env
const port = Number(env.PILOT_PORT || 8801)
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PILOT_PORT')
const origin = pilotOrigin(env.PILOT_PUBLIC_URL || 'http://127.0.0.1:' + port, 'PILOT_PUBLIC_URL')
const shareOrigin = env.PILOT_SHARE_BASE_URL ? pilotOrigin(env.PILOT_SHARE_BASE_URL, 'PILOT_SHARE_BASE_URL') : undefined
const host = env.PILOT_BIND || '127.0.0.1'
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && origin.protocol !== 'https:')
  throw new Error('A network bind requires a public HTTPS origin')
const root = fileURLToPath(new URL('../', import.meta.url))
const data = resolve(env.PILOT_DATA_DIR || join(root, 'var/pilot'))
mkdirSync(data, { recursive: true, mode: 0o700 })
const passfile = join(data, 'staff-passcode')
function localPasscode() {
  try {
    writeFileSync(passfile, randomBytes(24).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  return readFileSync(passfile, 'utf8').trim()
}
const passcode = env.PILOT_STAFF_PASSCODE?.trim() || localPasscode()
const apiKey = env.GEMINI_API_KEY?.trim()
const realtimeKey = env.PILOT_REALTIME_GEMINI_API_KEY?.trim() || apiKey
const whisperModel = env.LOCAL_WHISPER_MODEL?.trim()
const speechKey = env.GRADIUM_API_KEY?.trim()
const partner = readTicketIntegration(env)
const external = partner && {
  connector: createHttpPilotTicketConnector(partner),
  webhookToken: partner.webhookToken,
}
const simulateJobs = env.PILOT_SIMULATED_JOBS === '1'
const delaySeconds = Number(env.PILOT_SIMULATED_DELAY_SECONDS || 1200)
if (!Number.isFinite(delaySeconds) || delaySeconds < 1 || delaySeconds > 86400)
  throw new Error('Invalid simulated job delay')
const turns = env.PILOT_TURN_URLS?.split(',')
  .map((s) => s.trim())
  .filter(Boolean)
if (
  turns?.some((s) => !/^turns?:[^\s@]+$/i.test(s)) ||
  Boolean(turns?.length) !== Boolean(env.PILOT_TURN_SECRET)
)
  throw new Error('Configure TURN URLs with their shared secret')

function parseCapacity(raw: string) {
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.entries(value).some(([team,n]) =>
    !['maintenance','cleaning','local_ops','guest_comms','guest_experience','central_ops','finance'].includes(team)
    || !Number.isSafeInteger(n) || n < 0 || n > 100))
    throw Error('Invalid team capacity. Use a JSON object mapping team IDs to 0–100 parallel slots.')
  return value as Partial<Record<import('../src/core/contracts/common').Team,number>>
}
const entry = 'virtual:arbio-pilot'
const bundles = await build({
  root,
  configFile: false,
  envFile: false,
  publicDir: false,
  logLevel: 'error',
  oxc: { jsx: { runtime: 'automatic' } },
  plugins: [
    {
      name: 'pilot-entry',
      resolveId(id) {
        if (id === entry) return '\0' + entry
      },
      load(id) {
        if (id === '\0' + entry)
          return `import {createRoot} from 'react-dom/client';import {createElement} from 'react';import App from '/web/src/pilot/App.tsx';createRoot(document.getElementById('app')).render(createElement(App));`
      },
    },
  ],
  build: {
    write: false,
    sourcemap: false,
    assetsInlineLimit: 0,
    modulePreload: false,
    rolldownOptions: { input: entry, output: { entryFileNames: 'assets/pilot.js' } },
  },
})
const store = openPilotStore(join(data, 'cases.sqlite'))
const verifyProvider = createPilotVerifyProvider({ env, origin: origin.origin, shareOrigin: shareOrigin?.origin, bind: host, external: Boolean(external) || !simulateJobs })
const wifi = openWifiMonitoring(wifiStateDir(),configuredWifiProbe(env.WIFI_PROBES))
const paidLookup = env.TAVILY_API_KEY && env.FEATURE_EXTERNAL_LOOKUP === '1'
  ? createTavilyLookup({apiKey:env.TAVILY_API_KEY},{logger:createLogger({level:'warn'})}) : undefined
const localPractice = env.PILOT_LOCAL_PRACTICE === '1' && !shareOrigin &&
  ['localhost','127.0.0.1','::1'].includes(host) && ['localhost','127.0.0.1','[::1]'].includes(origin.hostname)
const visionBinary = env.PILOT_VISION_GUARD_BIN?.trim() || join(root, 'var', 'pilot-realtime-vision')
const frameScreen = localFrameScreen(visionBinary)
function browserFrameScreen() {
  if (process.platform !== 'darwin' || !isAbsolute(visionBinary)) return
  try {
    accessSync(visionBinary, constants.X_OK)
    if (statSync(visionBinary).isFile()) return frameScreen
  } catch { /* Audio remains available when the local image checker is missing. */ }
}
const pilot = createPilotApp({
  repairFrameScreen: env.CREW_REPAIR_VISUAL_ENABLED === '0' ? undefined : frameScreen,
  localPractice,
  guestWhatsAppNumber: deskWhatsAppConfig(env, createLogger({level:'warn'}))?.whatsappNumber,
  realtime: realtimeKey && env.PILOT_REALTIME_ENABLED !== '0' ? {
    open: options => openRealtimeProvider({ ...options, apiKey: realtimeKey, model: env.GEMINI_MODEL_REALTIME?.trim() || undefined }),
    screenFrame: browserFrameScreen(),
    transcribe: whisperModel ? createRealtimeTranscriber(whisperModel, env.LOCAL_WHISPER_BIN?.trim() || undefined) : undefined,
  } : undefined,
  origin: origin.origin,
  shareBaseUrl: shareOrigin?.origin,
  mainOwnsReservation: (shareOrigin && shareOrigin.origin !== origin.origin) || env.PILOT_MAIN_EVENT_DB
    ? mainSqliteOwnership(resolve(env.PILOT_MAIN_EVENT_DB || join(env.DATA_DIR || join(root, 'var'), 'events.sqlite')),
        env.CLICKHOUSE_EVENT_STORE?.trim() === '1')
    : undefined,
  loginProxyKey: env.PILOT_LOGIN_PROXY_KEY?.trim() || localPilotLoginKey(data),
  store,
  passcode,
  wifi: {
    probe:wifi.probe, lookup:env.WIFI_PUBLIC_LOOKUP === '0' ? undefined : publicWifiReports(paidLookup),
  },
  mediaDir: join(data, 'media'),
  inactiveMediaRetentionDays: inactiveRetentionDays(env.MEDIA_INACTIVE_RETENTION_DAYS),
  mediaRetentionDays: env.PILOT_MEDIA_RETENTION_DAYS?.trim() ? Number(env.PILOT_MEDIA_RETENTION_DAYS) : undefined,
  packDir: env.ARBIO_PACK_DIR,
  verifyProvider,
  gemini: apiKey
    ? {
        apiKey,
        modelFast: env.GEMINI_MODEL_FAST || 'gemini-3.8-flash',
        modelStrong: env.GEMINI_MODEL_STRONG || 'gemini-4-hydrogen',
      }
    : undefined,
  speech: speechKey ? { apiKey: speechKey, voiceId: env.GRADIUM_VOICE_ID || undefined } : undefined,
  external,
  simulateJobs,
  simulatedDelayMs: delaySeconds * 1000,
  forecastUpdateMinutes: Number(env.PILOT_FORECAST_UPDATE_MINUTES || 30),
  meetingImportToken: env.PILOT_MEETING_IMPORT_TOKEN?.trim() || undefined,
  teamCapacity: env.PILOT_TEAM_CAPACITY ? parseCapacity(env.PILOT_TEAM_CAPACITY) : undefined,
  simulatedGuestUpdateMs: env.PILOT_SIMULATED_UPDATE_SECONDS
    ? Number(env.PILOT_SIMULATED_UPDATE_SECONDS) * 1000
    : undefined,
  ice: turns?.length ? { urls: turns, secret: env.PILOT_TURN_SECRET! } : undefined,
})
pilot.app.route('/',wifi.app)
const styles: string[] = []
for (const bundle of Array.isArray(bundles) ? bundles : [bundles]) {
  if (!('output' in bundle)) throw new Error('Unexpected watch output')
  for (const asset of bundle.output) {
    const path = '/' + asset.fileName,
      content = asset.type === 'chunk' ? asset.code : asset.source
    const mime = path.endsWith('.js')
      ? 'text/javascript'
      : path.endsWith('.css')
        ? 'text/css'
        : path.endsWith('.mp3') ? 'audio/mpeg' : 'application/octet-stream'
    if (mime === 'text/css') styles.push(path)
    pilot.app.get(
      path,
      () =>
        new Response(typeof content === 'string' ? content : Uint8Array.from(content), {
          headers: { 'content-type': mime },
        }),
    )
  }
}
const html =
  '<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Arbio · Gästeservice</title>' +
  styles.map((h) => '<link rel="stylesheet" href="' + h + '">').join('') +
  '</head><body><div id="app" data-local-practice="' + (localPractice ? 'true' : 'false') + '"></div><script type="module" src="/assets/pilot.js"></script></body></html>'
for (const path of ['/', '/staff/:id', '/g/:token/:id', '/t/:token', '/workload', '/practice']) pilot.app.get(path, (c) => c.html(html))
let busy: Promise<void> | undefined
function sync() {
  if (!busy)
    busy = (async () => {
      // Record main ownership before clustering work or publishing forecasts.
      try { await pilot.mainYield.refresh() }
      catch { await pilot.bridge.sync(); return }
      await store.tickServiceRecovery().catch(() => console.error('Service follow-up will retry'))
      await pilot.workload.scanIncidents().catch(() => console.error('Incident check will retry'))
      await pilot.workload.refresh().catch(() => console.error('Guest estimate update will retry'))
      await pilot.refreshWifi().catch(() => console.error('Wi-Fi check will retry'))
      await pilot.bridge.sync().catch(() => console.error('Ticket connector unavailable; will retry'))
      await pilot.workload.refresh().catch(() => console.error('Guest estimate update will retry'))
    })()
      .catch(() => console.error('Main case ownership or ticket dispatch unavailable; retrying'))
      .finally(() => {
        busy = undefined
      })
}
const server = createAdaptorServer({ fetch: pilot.app.fetch })
const tick = setInterval(sync, 1000)
const prune = () => Promise.all([pilot.pruneRepairUploads(), pilot.pruneClosedMedia()])
  .catch(() => console.error('Expired pilot media will be removed on retry'))
const cleanup = setInterval(prune, 60_000)
void prune()
server.on('error', () => {
  clearInterval(tick)
  clearInterval(cleanup)
  wifi.close()
  store.close()
  console.error('Pilot could not start on the configured address')
  process.exitCode = 1
})
server.listen(port, host, () => {
  if (verifyProvider?.testReservationId) console.log('Test handset booking: ' + verifyProvider.testReservationId)
  console.log(
    'Arbio · ' + origin.origin + ' · ' + (external ? 'external job connector' : simulateJobs ? 'simulated job connector' : 'Arbio field jobs'),
  )
  console.log(
    env.PILOT_STAFF_PASSCODE ? 'Staff login uses PILOT_STAFF_PASSCODE.' : 'Local staff password: ' + passfile,
  )
  sync()
})
function shutdown() {
  clearInterval(tick)
  clearInterval(cleanup)
  server.close(async () => {
    await busy
    wifi.close()
    store.close()
  })
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)

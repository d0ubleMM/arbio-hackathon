import type { CaseState, Directory, ExternalLookup, OutageHint, WorldState } from '@core/contracts'
import type { WifiProbe, WifiMeasurement } from '@core/contracts'
import { reportsWifiFault } from '../../core/wifi'

const DAY = 86_400_000
const measurements: Record<WifiMeasurement, string> = {
  online: 'Messpunkt in der Wohnung: DNS und HTTPS erreichbar. Einzelne Geräte können weiter betroffen sein.',
  dns_failed: 'Messpunkt in der Wohnung: DNS-Test fehlgeschlagen, direkte HTTPS-Verbindung erfolgreich.',
  https_failed: 'Messpunkt in der Wohnung: DNS erfolgreich, direkte HTTPS-Verbindung fehlgeschlagen.',
  both_failed: 'Messpunkt in der Wohnung: DNS- und HTTPS-Test fehlgeschlagen. Ursache noch offen.',
  unreachable: 'Messpunkt nicht erreichbar oder Messung ungültig. Leitungszustand unbekannt.',
  unconfigured: 'Für diese Wohnung ist kein Messpunkt eingerichtet. Leitungszustand unbekannt.',
}
function priorReports(c: CaseState, directory: Directory, world: WorldState, now: number) {
  const address = directory.getBuilding(c.buildingId)?.address
  const buildings = new Set(directory.listBuildings().filter(b => b.id === c.buildingId ||
    (address?.postalCode && b.address.postalCode === address.postalCode && b.address.city === address.city && b.address.country === address.country)).map(b => b.id))
  const reports = new Map<string, number>()
  function add(id: string, at: string) {
    const time = Date.parse(at)
    if (id !== c.reservationId && time <= now && time >= now - 7 * DAY) reports.set(id, Math.max(reports.get(id) ?? 0, time))
  }
  for (const stay of directory.listReservations()) {
    const building = directory.getUnit(stay.unitId)?.buildingId
    if (!building || !buildings.has(building) || stay.id === c.reservationId) continue
    for (const msg of directory.conversationHistory(stay.id)) if (msg.from === 'guest' && reportsWifiFault(msg.text)) add(stay.id, msg.at)
  }
  for (const prior of Object.values(world.cases)) {
    if (!buildings.has(prior.buildingId) || prior.reservationId === c.reservationId) continue
    for (const msg of prior.transcript) if (msg.from === 'guest' && reportsWifiFault(msg.text)) add(prior.reservationId, msg.at)
    if (prior.playbookId === 'wifi') for (const step of prior.selfHelp) if (step.worked === false) add(prior.reservationId, step.at)
  }
  const recent = [...reports.values()].filter(t => t >= now - DAY).length
  return 'Andere Aufenthalte im Gebäude oder PLZ-Gebiet mit WLAN-Meldung: ' + recent + ' in 24 Stunden, ' + reports.size + ' in 7 Tagen (alle Anbieter).'
}

function publicSources(hints: OutageHint[], city: string, postalCode: string, now: number) {
  const result = new Map<string, string>()
  for (const hint of hints) {
    const time = Date.parse(hint.publishedAt ?? '')
    const words = (hint.title + ' ' + hint.extract).toLowerCase()
    if (!Number.isFinite(time) || time > now || time < now - DAY || !(words.includes(city.toLowerCase()) || (postalCode && words.includes(postalCode)))) continue
    if (!/internet|broadband|glasfaser|breitband|telekom|vodafone|fiber|fibre|wi[ -]?fi|dsl|kabelnetz/i.test(words)) continue
    if (!/störung|ausfall|outage|disruption|internet.{0,12}down/i.test(words) || /keine? (?:aktuelle[nr]? )?(?:störung|ausfäll)|no (?:current |known )?(?:outage|issue)|störung behoben|outage (?:is )?resolved/i.test(words)) continue
    try {
      const url = new URL(hint.url)
      if (url.protocol === 'https:' && !url.username && !url.password && /^[a-z\d.-]+\.[a-z]{2,}$/i.test(url.hostname))
        result.set(url.hostname, url.hostname + ' (' + new Date(time).toISOString().slice(0,16) + ' UTC)')
    } catch { /* Ignore malformed source links. */ }
  }
  return [...result.values()].slice(0, 3)
}

/** The line of a public search that has not answered within the time the diagnosis may wait for it. */
export const PUBLIC_SEARCH_PENDING = 'Öffentliche Störungsmeldungen: Abfrage läuft noch, das Ergebnis folgt mit der nächsten Prüfung.'

/**
 * publicWaitMs: how long the diagnosis waits for the public search. The engine runs the diagnosis inside its
 * single queue; with a limit the queue is held only that long, and the search goes on in the background (its
 * result is cached by publicWifiReports and read by the next check). Without it the search is awaited.
 */
export async function diagnoseWifi(c: CaseState, world: WorldState, directory: Directory, now: number, probe?: WifiProbe, lookup?: Pick<ExternalLookup,'checkAreaOutage'>, publicNow = now, publicWaitMs?: number): Promise<string[]> {
  const address = directory.getBuilding(c.buildingId)?.address
  const measurement = probe ? probe(c.unitId).catch(() => 'unreachable' as const) : Promise.resolve('unconfigured' as const)
  async function search() {
    if (!lookup || !address?.city) return 'Öffentliche Störungsmeldungen: Suche nicht verfügbar.'
    try {
      const hints = await lookup.checkAreaOutage({kind:'internet', city:address.city, postalCode:address.postalCode})
      const sources = publicSources(hints, address.city, address.postalCode, publicNow)
      return sources.length ? 'Öffentliche Hinweise im Gebiet, Ursache am Anschluss unbestätigt: ' + sources.join(', ') :
        'Keine passenden, datierten öffentlichen Hinweise der letzten 24 Stunden gefunden.'
    } catch { return 'Öffentliche Störungsmeldungen: Abfrage fehlgeschlagen.' }
  }
  function bounded(found: Promise<string>, ms: number) {
    return new Promise<string>(resolve => {
      const timer = setTimeout(() => resolve(PUBLIC_SEARCH_PENDING), ms)
      timer.unref?.()
      void found.then(line => { clearTimeout(timer); resolve(line) })
    })
  }
  const [reading, publicReport] = await Promise.all([measurement, publicWaitMs === undefined ? search() : bounded(search(), publicWaitMs)])
  return [measurements[reading], priorReports(c, directory, world, now), publicReport]
}

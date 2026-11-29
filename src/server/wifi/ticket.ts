import type { EngineDeps, NewEvent, TicketState, WorldState } from '@core/contracts'
import { isoTime } from '@core/contracts'
import { WIFI_CHECK, WIFI_REPORT, wifiReportLines } from '../../core/wifi'
import { diagnoseWifi, PUBLIC_SEARCH_PENDING } from './diagnostics'

/** The diagnosis is repeated after this time while the remote check is open. */
const RECHECK_MS = 30 * 60_000
/** A report whose public search was still running is completed this soon. */
const PENDING_RECHECK_MS = 20_000
/**
 * How long a check waits for the public search. The engine awaits the check inside its single queue (perceive
 * and tick), so a slow news source must not hold every guest message for seconds.
 */
export const PUBLIC_SEARCH_WAIT_MS = 400

export function wifiCheckDue(ticket: TicketState, world: WorldState, now: number): boolean {
  if (ticket.derivedFrom.workRuleId !== WIFI_CHECK || ticket.status === 'closed') return false
  const c = world.cases[ticket.caseIds[0]]
  if (!c || c.status === 'resolved') return false
  const report = c.facts[WIFI_REPORT]
  if (c.facts['wifi.remote_ticket']?.value !== ticket.id || !report) return true
  const age = now - Date.parse(report.at)
  return age >= RECHECK_MS || (age >= PENDING_RECHECK_MS && wifiReportLines(c).includes(PUBLIC_SEARCH_PENDING))
}

export async function checkWifiTicket(ticket: TicketState, world: WorldState, deps: EngineDeps): Promise<NewEvent[]> {
  const now = deps.clock.now()
  if (!wifiCheckDue(ticket, world, now.getTime())) return []
  const c = world.cases[ticket.caseIds[0]]
  const reports = deps.extensions.wifiPublicReports
  const lookup = reports === null ? undefined : reports ?? (deps.extensions.lookupSimulated ? undefined : deps.extensions.lookup)
  // Only the caching look-up may answer later: its running search is found again by the next check. A report
  // that already waited once is completed with whatever the search says now, so nothing stays pending.
  const wait = reports && !wifiReportLines(c).includes(PUBLIC_SEARCH_PENDING) ? PUBLIC_SEARCH_WAIT_MS : undefined
  const lines = await diagnoseWifi(c, world, deps.directory, now.getTime(), deps.extensions.wifiProbe, lookup, reports ? Date.now() : now.getTime(), wait)
  const at = isoTime(now)
  return [{actor:{kind:'system',component:'wifi-diagnostics'},payload:{
    type:'facts.asserted',source:'lookup',caseId:c.id,assertions:[
      {key:WIFI_REPORT,value:lines,at,provenance:'system'},
      {key:'wifi.remote_ticket',value:ticket.id,at,provenance:'system'},
    ],
  }}]
}

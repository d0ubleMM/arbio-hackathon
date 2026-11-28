import type { EngineDeps, NewEvent, TicketState, WorldState } from '@core/contracts'
import { isoTime } from '@core/contracts'
import { WIFI_CHECK, WIFI_REPORT } from '../../core/wifi'
import { diagnoseWifi } from './diagnostics'

export function wifiCheckDue(ticket: TicketState, world: WorldState, now: number): boolean {
  if (ticket.derivedFrom.workRuleId !== WIFI_CHECK || ticket.status === 'closed') return false
  const c = world.cases[ticket.caseIds[0]]
  if (!c || c.status === 'resolved') return false
  const report = c.facts[WIFI_REPORT]
  return c.facts['wifi.remote_ticket']?.value !== ticket.id || !report || now - Date.parse(report.at) >= 30 * 60_000
}

export async function checkWifiTicket(ticket: TicketState, world: WorldState, deps: EngineDeps): Promise<NewEvent[]> {
  const now = deps.clock.now()
  if (!wifiCheckDue(ticket, world, now.getTime())) return []
  const c = world.cases[ticket.caseIds[0]]
  const lines = await diagnoseWifi(c, world, deps.directory, now.getTime(), deps.extensions.wifiProbe, deps.extensions.wifiPublicReports === null ? undefined : deps.extensions.wifiPublicReports ?? (deps.extensions.lookupSimulated ? undefined : deps.extensions.lookup), deps.extensions.wifiPublicReports ? Date.now() : now.getTime())
  const at = isoTime(now)
  return [{actor:{kind:'system',component:'wifi-diagnostics'},payload:{
    type:'facts.asserted',source:'lookup',caseId:c.id,assertions:[
      {key:WIFI_REPORT,value:lines,at,provenance:'system'},
      {key:'wifi.remote_ticket',value:ticket.id,at,provenance:'system'},
    ],
  }}]
}

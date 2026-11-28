import { isoTime } from '@core/contracts'
import type { CaseState, Directory, ExternalLookup, NewEvent, WifiProbe, WorldState } from '@core/contracts'
import { WIFI_CHECK } from '../../core/wifi'
import { diagnoseWifi } from '../wifi/diagnostics'
import { pilotTicketActor } from './main-ownership'
import type { PilotStore } from './store'

export const localWifiKey = (ticketId: string) => 'pilot.wifi_local.' + ticketId
export interface PilotWifiOptions {
  localJobs?: boolean
  probe?: WifiProbe
  lookup?: Pick<ExternalLookup, 'checkAreaOutage'>
}
export function createPilotWifi(store: PilotStore, directory: Directory, options: PilotWifiOptions) {
  function existing(c: CaseState, world: WorldState) {
    return c.ticketIds.map(id => world.tickets[id]).find(t => t?.derivedFrom.workRuleId === WIFI_CHECK && t.status !== 'closed')
  }
  async function inspect(c: CaseState) {
    const world = store.engine.world()
    if (existing(c, world)) return []
    return diagnoseWifi(c, world, directory, store.clock.now().getTime(), options.probe, options.lookup)
  }
  function open(c: CaseState, world: WorldState, lines: string[]): NewEvent[] {
    if (!lines.length || existing(c, world)) return []
    const ticketId = store.ids.next('ticket')
    const events: NewEvent[] = [{actor:pilotTicketActor, payload:{
      type:'ticket.created', ticketId, caseIds:[c.id],
      scope:{level:'reservation',reservationId:c.reservationId,unitId:c.unitId,buildingId:c.buildingId},
      category:'wifi', team:'central_ops', title:'WLAN-Ferndiagnose', priority:'normal', needsAccess:false,
      guestLabel:c.language.startsWith('de') ? 'Wir prüfen die Internetverbindung' : 'We are checking the internet connection',
      derivedFrom:{playbookId:'wifi',playbookVersion:1,workRuleId:WIFI_CHECK},
      dedupeKey:'pilot-wifi/' + c.id + '/' + c.resolution.reopenCount,
      brief:{problem:lines, tried:[], access:{mode:'unknown'}, evidence:[],equipment:[],missingEquipment:[],likelyParts:[]},
    }}]
    if (options.localJobs) events.push({actor:pilotTicketActor,payload:{type:'facts.asserted',caseId:c.id,source:'lookup',
      assertions:[{key:localWifiKey(ticketId),value:true,provenance:'system',at:isoTime(store.clock.now())}]}})
    return events
  }
  async function refresh() {
    const world = store.engine.world()
    const now = store.clock.now()
    const due = Object.values(world.tickets).filter(job => {
      if (job.derivedFrom.workRuleId !== WIFI_CHECK || job.status === 'closed') return false
      const c = world.cases[job.caseIds[0]]
      const last = c?.facts['pilot.wifi_check.' + job.id]?.at ?? job.createdAt
      return c && c.status !== 'resolved' && now.valueOf() - Date.parse(last) >= 30 * 60_000
    }).slice(0, 3)
    for (const job of due) {
      const c = world.cases[job.caseIds[0]]
      const key = 'pilot.wifi_check.' + job.id
      const lines = await diagnoseWifi(c,world,directory,now.valueOf(),options.probe,options.lookup)
      await store.transact(w => {
        const t = w.tickets[job.id]
        if (!t || t.status === 'closed' || w.cases[c.id]?.status === 'resolved') return []
        const events: NewEvent[] = [{actor:pilotTicketActor,payload:{type:'facts.asserted',caseId:c.id,source:'lookup',
          assertions:[{key,value:true,provenance:'system',at:isoTime(now)}]}}]
        if (JSON.stringify(lines) !== JSON.stringify(t.brief.problem)) events.push({actor:pilotTicketActor,payload:{
          type:'ticket.updated',ticketId:t.id,changes:{brief:{...t.brief,problem:lines}},reason:'WLAN-Prüfung aktualisiert.'}})
        return events
      }, key + '/' + (c.facts[key]?.at ?? job.createdAt))
    }
  }
  return {inspect, open, existing, refresh}
}

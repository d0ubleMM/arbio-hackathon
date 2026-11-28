import { afterEach, expect, it } from 'vitest'
import type { Actor, EventPayload } from '../../core/contracts/events'
import type { Contractor } from '../../core/contracts/reference'
import { asId, isoTime, type BuildingId, type ContractorId, type ReservationId, type UnitId } from '../../core/contracts/ids'
import type { Team, TicketPriority } from '../../core/contracts/common'
import { openPilotStore } from './store'
import { forecastWorkload, type ForecastMember, type ForecastOptions } from './workload-forecast'

const reference = Date.parse('2026-11-30T08:00:00Z') // Monday, UTC
const instant = (minutes: number) => new Date(reference + minutes * 60_000)
const when = (minutes: number) => isoTime(instant(minutes))
const cleanup: (() => void)[] = []
afterEach(() => { while (cleanup.length) cleanup.pop()!() })
const operator = { kind: 'system', component: 'test-input' } as const
const alice = asId<ContractorId>('person-1'), ben = asId<ContractorId>('person-2')
function fixture() {
  let clock = instant(0)
  const store = openPilotStore(':memory:', { clock: { now: () => clock } })
  cleanup.push(store.close)
  async function add(at: number, payload: EventPayload, actor: Actor = operator) {
    clock = instant(at)
    await store.engine.submit([{ actor, payload }])
  }
  async function ticket(at: number, category = 'tap', priority: TicketPriority = 'normal', team: Team = 'maintenance', unit = 'unit') {
    clock = instant(at)
    const buildingId = asId<BuildingId>('building'), unitId = asId<UnitId>(unit)
    const ticketId = store.ids.next('ticket'), reservationId = asId<ReservationId>('reservation-' + ticketId)
    const caseId = await store.openCase({ reservationId, unitId, buildingId, language: 'en' })
    await add(at, { type: 'ticket.created', ticketId, caseIds: [caseId], scope: { level: 'unit', buildingId, unitId },
      team, category, title: 'Sensitive narrative', guestLabel: 'private guest', priority, needsAccess: true, dedupeKey: ticketId,
      derivedFrom: { playbookId: 'test', playbookVersion: 1, workRuleId: 'visit' },
      brief: { problem: ['Sensitive narrative'], tried: [], equipment: [], missingEquipment: [], evidence: [], access: {mode:'unknown'}, likelyParts: [] } })
    return { ticketId, caseId, reservationId }
  }
  async function completed(start: number, work: number, person = alice, fake = false) {
    const t = await ticket(start), actor: Actor = fake ? {kind:'system', component:'pilot-simulated'} : {kind:'contractor', contractorId:person}
    await add(start+10, {type:'ticket.accepted',ticketId:t.ticketId,contractorId:person},actor)
    await add(start+20, {type:'ticket.scheduled',ticketId:t.ticketId,source:'contractor',window:{from:when(start+60),to:when(start+120)}},actor)
    await add(start+60+work, {type:'ticket.work_reported',ticketId:t.ticketId,contractorId:person,outcome:'done',confidence:1,
      details:{},sourceMessageId:store.ids.next('message')},actor)
    await add(start+200, {type:'ticket.closed',ticketId:t.ticketId,reason:'guest_confirmed'},{kind:'guest',reservationId:t.reservationId})
    await add(start+200, {type:'case.resolved',caseId:t.caseId,confirmedBy:'guest'},{kind:'guest',reservationId:t.reservationId})
    return t
  }
  const forecast = (at: number, extra: Partial<ForecastOptions> = {}) => forecastWorkload({world:store.engine.world(),eventsOfCase:store.engine.eventsOfCase,now:instant(at),...extra})
  return { store, add, ticket, forecast, completed }
}
const people: ForecastMember[] = [{id:alice,label:'Alice',team:'maintenance'},{id:ben,label:'Ben',team:'maintenance'}]

it('separates historical waiting, actual service and guest confirmation, and attributes only evidenced workers',async()=>{
  const f=fixture()
  const evidence = []
  for (const [i, duration] of [20,25,30].entries()) evidence.push(await f.completed(-1440*(i+1), duration))
  await f.completed(-5760, 100, ben)
  const simulation = await f.completed(-7200, 550, ben, true)
  const open=await f.ticket(0)
  const data=f.forecast(3,{members:people,ownerOverrides:{[open.ticketId]:alice}})
  expect(data.history.completed).toBe(4)
  expect(data.history.simulatedExcluded).toBe(1)
  expect(data.history.byTeam[0]).toMatchObject({team:'maintenance',medianQueueMinutes:60,medianServiceMinutes:28,medianCycleMinutes:88})
  expect(data.history.byMember).toContainEqual(expect.objectContaining({id:alice,count:3,medianServiceMinutes:25}))
  expect(data.history.byDay.reduce((n,d)=>n+d.completed,0)).toBe(4)
  expect(data.history.byTeamDay.reduce((n,d)=>n+d.arrived,0)).toBe(6)
  expect(data.history.byMemberDay.filter(d=>d.id===alice).reduce((n,d)=>n+d.completed,0)).toBe(3)
  expect(data.history.byMemberDay).toContainEqual(expect.objectContaining({id:null,arrived:1,completed:0}))
  expect(data.jobs[0]).toMatchObject({ticketId:open.ticketId,serviceMinutes:25,queueMinutes:57,memberSampleCount:3,sampleCount:3,
    basis:'similar',confidence:'medium',eta:when(85),memberId:alice})
  const links=data.jobs[0].similarCases!
  expect(links).toHaveLength(data.jobs[0].sampleCount)
  expect(links[0]).toEqual({ticketId:evidence[1].ticketId,caseId:evidence[1].caseId,durationMinutes:25,measure:'service',
    matchReason:'same_issue_and_work',team:'maintenance',category:'tap'})
  expect(links.map(s=>s.caseId).sort()).toEqual(evidence.map(j=>j.caseId).sort())
  expect(JSON.stringify(links)).not.toContain(simulation.caseId)
  expect(f.forecast(4,{members:people,ownerOverrides:{[open.ticketId]:alice}}).jobs[0].eta).toBe(data.jobs[0].eta)
  expect(JSON.stringify(data)).not.toMatch(/Sensitive narrative|private guest/)
})

it('schedules parallel workers around meetings and honors real assignments, priority, and committed visits',async()=>{
  const f=fixture()
  const routine=await f.ticket(0), urgent=await f.ticket(0,'tap','emergency'), appointment=await f.ticket(0), other=await f.ticket(0)
  await f.add(0,{type:'ticket.scheduled',ticketId:appointment.ticketId,source:'staff',window:{from:when(60),to:when(120)}})
  const data=f.forecast(0,{members:people,ownerOverrides:{[urgent.ticketId]:alice,[appointment.ticketId]:alice,[other.ticketId]:ben},
    reservations:[{team:'maintenance',memberId:alice,from:when(0),to:when(30)}]})
  const find=(id:string)=>data.jobs.find(j=>j.ticketId===id)!
  expect(find(appointment.ticketId).eta).toBe(when(120))
  expect(find(urgent.ticketId)).toMatchObject({earliestStart:when(30),eta:when(150)})
  expect(find(routine.ticketId).memberId).toBeNull()
  expect(find(routine.ticketId).projectedMemberId).toBe(ben)
  expect(find(routine.ticketId).eta).not.toEqual(find(other.ticketId).eta)
  expect(data.teams[0]).toMatchObject({capacity:2,open:4,remainingMinutes:240})
  expect(data.members.find(m=>m.id===alice)).toMatchObject({open:2,projectedMinutes:120})
})

it('shares only a merged ticket across cases and independently schedules the other jobs on its incident board',async()=>{
  const f=fixture(), a=await f.ticket(0,'hot_water'), b=await f.ticket(0,'hot_water','high'), c=await f.ticket(0,'hot_water','normal','local_ops')
  const waiting=await f.ticket(0),done=await f.ticket(0),merged=await f.ticket(0,'hot_water')
  await f.add(1,{type:'ticket.merged',survivorTicketId:a.ticketId,mergedTicketIds:[merged.ticketId],scope:{level:'building',buildingId:asId('building')},reason:'same incident'})
  for (const [job,outcome] of [[waiting,'needs_part'],[done,'done']] as const) {
    await f.add(2,{type:'ticket.work_reported',ticketId:job.ticketId,contractorId:alice,sourceMessageId:f.store.ids.next('message'),confidence:1,details:{},outcome})
  }
  await f.add(2,{type:'ticket.scheduled',ticketId:b.ticketId,source:'staff',window:{from:when(180),to:when(240)}})
  const data=f.forecast(3,{teamCapacity:{maintenance:1},incidentGroups:[{id:'hot-water',ticketIds:[a.ticketId,b.ticketId,c.ticketId]}]})
  const aggregated=data.jobs.find(j=>j.aliases.includes(a.ticketId))!
  expect(aggregated.aliases).toEqual([a.ticketId,merged.ticketId])
  expect(aggregated.caseIds).toEqual([a.caseId,merged.caseId])
  expect(aggregated).toMatchObject({priority:'normal',eta:when(62)})
  expect(data.jobs.find(j=>j.ticketId===b.ticketId)).toMatchObject({caseIds:[b.caseId],aliases:[b.ticketId],priority:'high',eta:when(240)})
  expect(data.jobs).toHaveLength(5)
  expect(data.jobs.find(j=>j.ticketId===waiting.ticketId)).toMatchObject({blocked:'part',eta:null})
  expect(data.jobs.find(j=>j.ticketId===done.ticketId)).toMatchObject({blocked:'guest_confirmation',remainingMinutes:0,eta:null})
  expect(data.teams.find(t=>t.id==='maintenance')).toMatchObject({open:4,blocked:2})
})

it('uses local shifts, zero capacity, explicit action estimates and a stable default when evidence is sparse',async()=>{
  const f=fixture()
  const j=await f.ticket(0)
  const constrained:ForecastMember={id:alice,label:'Alice',team:'maintenance',timezone:'Europe/Berlin',workingHours:{1:[{from:'12:00',to:'12:30'}],2:[{from:'09:00',to:'17:00'}]}}
  const options={members:[constrained],actionItems:[{id:'meeting-action',createdAt:when(0),team:'central_ops' as const,estimatedMinutes:20}],
    teamCapacity:{central_ops:0}}
  const data=f.forecast(0,options)
  expect(data.jobs.find(t=>t.ticketId===j.ticketId)).toMatchObject({earliestStart:when(180),eta:when(1470),basis:'default',confidence:'low'})
  expect(data.jobs.find(t=>t.ticketId==='meeting-action')).toMatchObject({kind:'action',serviceMinutes:20,basis:'provided',blocked:'capacity',eta:null})
  expect(data.teams.find(t=>t.team==='maintenance')?.nextAvailable).toBe(when(1470))
  expect(data.jobs[0].memberId).toBeNull()
})

it('keeps unmeasured service unknown, excludes cancelled and merged history, and uses cycle evidence as such',async()=>{
  const f=fixture(), ended=await f.ticket(-300),cancelled=await f.ticket(-400), next=await f.ticket(0)
  await f.add(-180,{type:'ticket.closed',ticketId:ended.ticketId,reason:'staff_closed'})
  await f.add(-100,{type:'ticket.closed',ticketId:cancelled.ticketId,reason:'cancelled'})
  const result=f.forecast(0)
  expect(result.history.byTeam).toMatchObject([{count:1,serviceSamples:0,medianQueueMinutes:null,medianServiceMinutes:null,medianCycleMinutes:120}])
  expect(result.jobs.find(j=>j.ticketId===next.ticketId)).toMatchObject({basis:'cycle',eta:when(120),sampleCount:1,confidence:'low'})
})

it('keeps the same ETA on unchanged state, then withholds expired promises and dependent work',async()=>{
  const f=fixture(), first=await f.ticket(0,'tap','high'), next=await f.ticket(0), remote=await f.ticket(0,'wifi','normal','local_ops')
  const estimate=(at:number)=>f.forecast(at,{teamCapacity:{maintenance:1,local_ops:1}}).jobs
  for(const at of [1,16,46,59]) {
    expect(estimate(at).find(j=>j.ticketId===first.ticketId)?.eta).toBe(when(60))
    expect(estimate(at).find(j=>j.ticketId===next.ticketId)?.eta).toBe(when(120))
  }
  expect(estimate(61).find(j=>j.ticketId===first.ticketId)).toMatchObject({blocked:'overdue',eta:null})
  expect(estimate(61).find(j=>j.ticketId===next.ticketId)).toMatchObject({blocked:'waiting_on_prior_job',eta:null})
  await f.add(65, {type:'ticket.work_reported',ticketId:first.ticketId,outcome:'done',contractorId:alice,sourceMessageId:f.store.ids.next('message'),details:{},confidence:1})
  expect(estimate(66).find(j=>j.ticketId===next.ticketId)?.eta).toBe(when(125))
  expect(estimate(66).find(j=>j.ticketId===remote.ticketId)?.eta).toBeNull()
})

it('forecasts an unassigned external-only team without inventing a named assignment',async()=>{
  const f=fixture(), job=await f.ticket(0)
  const professional:Contractor={id:alice,name:'External partner',team:'maintenance',skills:[],serviceBuildingIds:'all',
    workingHours:{1:[{from:'09:00',to:'17:00'}]},external:true,contact:{channel:'whatsapp',addressE164:'',verified:false}}
  const noBooking=f.forecast(0,{contractors:[professional],members:[{...people[0],external:false}],ownerOverrides:{[job.ticketId]:alice}})
  expect(noBooking.jobs[0]).toMatchObject({blocked:'external_approval',eta:null,memberId:null,projectedMemberId:null})
  expect(noBooking.members[0].nextAvailable).toBeNull()
  expect(noBooking.teams[0]).toMatchObject({capacity:0,nextAvailable:null})
  const row=f.forecast(0,{contractors:[professional],teamCapacity:{maintenance:2}}).jobs[0]
  expect(row).toMatchObject({ticketId:job.ticketId,memberId:null,projectedMemberId:null,eta:when(60),blocked:null})
  expect(f.forecast(0,{contractors:[professional],teamCapacity:{maintenance:0}}).jobs[0].blocked).toBe('capacity')
  const unavailable={...professional,external:false,serviceBuildingIds:[asId<BuildingId>('elsewhere')]}
  expect(f.forecast(0,{contractors:[unavailable]}).jobs[0].blocked).toBe('capacity')
})

it('lists at most three comparable resolved cases from the actual sample and omits broad fallback matches',async()=>{
  const f=fixture()
  for(const [i,duration] of [20,22,25,30,60].entries()) await f.completed(-1440*(i+1),duration)
  const issue=await f.ticket(0), unrelated=await f.ticket(0,'wifi')
  const data=f.forecast(0)
  const expected=data.jobs.find(j=>j.ticketId===issue.ticketId)!
  expect(expected.sampleCount).toBe(5)
  expect(expected.similarCases?.map(e=>e.durationMinutes)).toEqual([25,22,20])
  expect(data.jobs.find(j=>j.ticketId===unrelated.ticketId)).toMatchObject({basis:'team',sampleCount:5})
  expect(data.jobs.find(j=>j.ticketId===unrelated.ticketId)?.similarCases).toBeUndefined()
})

it('keeps independently completed historic visits that share a board incident',async()=>{
  const f=fixture()
  const first=await f.completed(-2880,20), second=await f.completed(-1440,50), next=await f.ticket(0)
  const data=f.forecast(0,{incidentGroups:[{id:'reported-together',ticketIds:[first.ticketId,second.ticketId,next.ticketId]}]})
  expect(data.history.byTeam[0]).toMatchObject({count:2,medianServiceMinutes:35})
  expect(data.history.byDay.reduce((n,d)=>n+d.arrived,0)).toBe(3)
  expect(data.jobs[0]).toMatchObject({ticketId:next.ticketId,aliases:[next.ticketId],sampleCount:2,serviceMinutes:35})
})

it('retains the executing contractor and their calendar after assigning a different board coordinator',async()=>{
  const f=fixture(), dispatched=await f.ticket(0), inQueue=await f.ticket(0), unassigned=await f.ticket(0), routed=await f.ticket(0)
  const target={id:ben,team:'central_ops' as const,label:'Ben'}
  const provider:Contractor={id:alice,name:'Alice',team:'maintenance',skills:[],serviceBuildingIds:'all',
    workingHours:{1:[{from:'09:00',to:'17:00'}]},external:true,contact:{channel:'whatsapp',addressE164:'',verified:false}}
  const queue=asId<ContractorId>('pilot-external-queue-maintenance')
  await f.add(0,{type:'ticket.dispatched',ticketId:dispatched.ticketId,contractorId:alice,channelMessageId:'accepted-provider'})
  await f.add(0,{type:'ticket.accepted',ticketId:inQueue.ticketId,contractorId:queue})
  const opts={members:[target],contractors:[provider],teamCapacity:{maintenance:2},
    ownerOverrides:{[dispatched.ticketId]:ben,[inQueue.ticketId]:ben,[routed.ticketId]:ben},
    teamOverrides:{[dispatched.ticketId]:target.team,[inQueue.ticketId]:target.team,[routed.ticketId]:target.team}}
  const data=f.forecast(0,opts), find=(id:string)=>data.jobs.find(job=>job.ticketId===id)
  expect(find(dispatched.ticketId)).toMatchObject({team:'maintenance',memberId:alice,projectedMemberId:alice,earliestStart:when(60),eta:when(120),
    coordination:{team:'central_ops',memberId:ben}})
  expect(find(inQueue.ticketId)).toMatchObject({team:'maintenance',memberId:null,projectedMemberId:null,eta:when(60),
    coordination:{team:'central_ops',memberId:ben}})
  expect(find(routed.ticketId)).toMatchObject({team:'central_ops',memberId:ben,eta:when(30)})
  expect(find(routed.ticketId)?.coordination).toBeUndefined()
  expect(data.members.find(m=>m.id===ben)?.open).toBe(1)
  expect(data.members.find(m=>m.id===alice)?.open).toBe(1)
  const teamOnly=f.forecast(0,{...opts,ownerOverrides:{[inQueue.ticketId]:''},teamOverrides:{[inQueue.ticketId]:'maintenance'}})
  expect(teamOnly.jobs.find(job=>job.ticketId===inQueue.ticketId)?.coordination).toBeUndefined()
  const unconfigured=f.forecast(0,{...opts,teamCapacity:undefined})
  expect(unconfigured.jobs.find(job=>job.ticketId===unassigned.ticketId)).toMatchObject({blocked:'external_approval',eta:null})
  expect(unconfigured.jobs.find(job=>job.ticketId===inQueue.ticketId)).toMatchObject({blocked:'capacity',eta:null})
  const missingCalendar=f.forecast(0,{...opts,contractors:[]})
  expect(missingCalendar.jobs.find(job=>job.ticketId===dispatched.ticketId)).toMatchObject({team:'maintenance',memberId:alice,
    coordination:{team:'central_ops',memberId:ben},blocked:'capacity',eta:null})
})

it('keeps separate crew appointments and case promises for independently dispatched units on one board incident',async()=>{
  const f=fixture(), first=await f.ticket(0,'hot_water','normal','maintenance','flat-a'), second=await f.ticket(0,'hot_water','normal','maintenance','flat-b')
  for (const [job,person,start] of [[first,alice,30],[second,ben,150]] as const) {
    await f.add(1,{type:'ticket.dispatched',ticketId:job.ticketId,contractorId:person,channelMessageId:'dispatch-'+job.ticketId})
    await f.add(2,{type:'ticket.scheduled',ticketId:job.ticketId,source:'contractor',window:{from:when(start),to:when(start+60)}})
  }
  const data=f.forecast(3,{members:people,incidentGroups:[{id:'site-outage',ticketIds:[first.ticketId,second.ticketId]}]})
  expect(data.jobs).toHaveLength(2)
  expect(data.jobs.find(j=>j.ticketId===first.ticketId)).toMatchObject({caseIds:[first.caseId],memberId:alice,eta:when(90)})
  expect(data.jobs.find(j=>j.ticketId===second.ticketId)).toMatchObject({caseIds:[second.caseId],memberId:ben,eta:when(210)})
  expect(data.teams[0]).toMatchObject({open:2,remainingMinutes:120})
})

it('honors external status supplied only by the member roster',async()=>{
  const f=fixture(), job=await f.ticket(0)
  const data=f.forecast(0,{members:[{...people[0],external:true}]})
  expect(data.jobs[0]).toMatchObject({ticketId:job.ticketId,memberId:null,projectedMemberId:null,eta:null,blocked:'external_approval'})
  expect(data.members[0].nextAvailable).toBeNull()
})

it('excludes the earlier completion of a reopened ticket from its own estimate and completed history',async()=>{
  const f=fixture(), job=await f.completed(-1440,25)
  await f.add(0,{type:'ticket.reopened',ticketId:job.ticketId,reason:'guest reported recurrence'})
  const data=f.forecast(0)
  expect(data.jobs[0]).toMatchObject({ticketId:job.ticketId,sampleCount:0,basis:'default'})
  expect(data.jobs[0].similarCases).toBeUndefined()
  expect(data.history.completed).toBe(0)
})

it('overlapping reservations for the same team delegate or person consume their minutes once',async()=>{
  const f=fixture()
  await f.ticket(0)
  await f.ticket(0)
  for (const person of [undefined,alice]) {
    const reservations=[{team:'maintenance' as const,memberId:person,from:when(0),to:when(30)},
      {team:'maintenance' as const,memberId:person,from:when(15),to:when(60)}]
    const data=f.forecast(0,{teamCapacity:{maintenance:2},members:people,reservations:[...reservations,...reservations]})
    expect(data.jobs.map(j=>j.earliestStart).sort()).toEqual([when(0),when(60)])
  }
})

it('counts arrivals and completed work on the building calendar day for teams and named workers',async()=>{
  const f=fixture()
  await f.completed(810,45,alice) // 21:30 UTC arrival; 23:15 UTC completion, next day in Berlin.
  const history=f.forecast(1020,{members:people,timezoneFor:()=> 'Europe/Berlin'}).history
  expect(history.byDay).toEqual([{date:'2026-11-30',arrived:1,completed:0},{date:'2026-12-01',arrived:0,completed:1}])
  expect(history.byMemberDay.find(d=>d.id===alice && d.completed===1)?.date).toBe('2026-12-01')
  expect(history.byTeamDay.find(d=>d.completed===1)?.date).toBe('2026-12-01')
})

it('uses the contractor-confirmed evening visit outside ordinary working hours', async () => {
  const f=fixture(), ticket=await f.ticket(0)
  const person={...people[0], timezone:'UTC',workingHours:{1:[{from:'09:00',to:'17:00'}]}}
  await f.add(5,{type:'ticket.accepted',ticketId:ticket.ticketId,contractorId:alice})
  await f.add(6,{type:'ticket.scheduled',ticketId:ticket.ticketId,source:'contractor',window:{from:when(720),to:when(840)}})
  const row=f.forecast(20,{members:[person],ownerOverrides:{[ticket.ticketId]:alice}}).jobs.find(j=>j.ticketId===ticket.ticketId)
  expect(row?.earliestStart).toBe(when(720))
})

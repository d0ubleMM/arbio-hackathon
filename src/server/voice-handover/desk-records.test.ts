import { describe, expect, it } from 'vitest'
import { loadArbioPack, loadArbioSnapshot } from '../../../data/arbio'
import { asId, isoTime, type EventEnvelope, type RedactedText, type CaseId, type ReservationId } from '../../core/contracts'
import { stateApi } from '../../core/state'
import { createDirectory } from '../directory'
import { parseDeviceText } from '../sim/parse'
import { buildLiveCopilot } from './copilot'
import { lookupRecords } from './desk-records'

const redact = (s: string) => s as RedactedText
const instant = (s: string) => isoTime(new Date(s))
const snapshot = loadArbioSnapshot()
function setup(id: string) {
  const directory = createDirectory(snapshot)
  const scenario = loadArbioPack().situations.find(s => s.id === id)!
  const stay = directory.getReservation(asId<ReservationId>(scenario.refs.reservationResourceIds[0]))!
  const unit = directory.getUnit(stay.unitId)!
  const caseId = asId<CaseId>('desk-review')
  const ledger: EventEnvelope[] = []
  let world = stateApi.empty()
  function add(payload: EventEnvelope['payload'], at = directory.snapshotAt()) {
    const event: EventEnvelope = {id:asId('event-' + ledger.length), seq: ledger.length + 1, at, actor:{kind:'system',component:'test'}, payload}
    ledger.push(event)
    directory.applyEvent(event)
    world = stateApi.apply(world, event)
  }
  add({type:'case.opened', caseId, reservationId:stay.id, unitId:unit.id, buildingId:unit.buildingId, channel:'voice', language:'en'})
  function say(text: string, at = directory.snapshotAt()) {
    add({type:'guest.message_received', caseId, messageId:asId('guest-' + ledger.length), via:'chat', mediaIds:[], text}, at)
  }
  const view = (now?: string) => buildLiveCopilot(world.cases[caseId], ledger, directory, redact, 'staff', undefined, now ? instant(now) : undefined)
  return {directory, scenario, stay, unit, caseId, add, say, view, records: () =>
    lookupRecords(world.cases[caseId], directory,'access',redact,directory.snapshotAt())}
}
describe('Live case records', () => {
  it('replays S02 device measurements and scoped entry events as they arrive and ages out old evidence', () => {
    const d = setup('S02')
    expect(d.records().some(r => r.value.includes('9%'))).toBe(true)
    expect(d.records().some(r => r.value.includes('5%'))).toBe(false)
    for (const e of d.scenario.whatCanStillHappen) {
      if (e.kind !== 'device_event' || !e.refs.smartLockResourceId) continue
      const parsed = parseDeviceText(e.text)
      d.add({type:'device.event_received', deviceId:e.refs.smartLockResourceId, kind:parsed.kind, batteryLevel:parsed.batteryLevel,
        reservationId: e.refs.reservationResourceId ? asId(e.refs.reservationResourceId) : undefined, unitId:d.unit.id, text:e.text},instant(e.at))
    }
    const message = d.scenario.whatCanStillHappen.find(e => e.text.includes('keypad blinks red'))!
    d.say(message.text,instant(message.at))
    const current = d.view(message.at)
    expect(current.sources.filter(r => r.label.startsWith('Access log'))).toHaveLength(2)
    expect(current.sources.some(r => r.value.includes('5%') && r.value.includes('unreachable'))).toBe(true)
    expect(d.view('2026-11-29T04:00:00+01:00').sources.filter(r => r.label.startsWith('Access log'))).toHaveLength(0)
    const otherStay = setup('S02')
    otherStay.add({type:'device.event_received',deviceId:d.unit.checkInSteps![0].deviceId!, kind:'unlocked',
      reservationId:asId('another-reservation'), unitId:d.unit.id,text:'Opened for another booking'},instant(message.at))
    otherStay.say(message.text,instant(message.at))
    expect(otherStay.view().sources.some(r => r.label.startsWith('Access log'))).toBe(false)
  })
  it('shows a fresh S09 web note to staff as unverified and keeps the guest reply conditional', () => {
    const d = setup('S09')
    const provider = d.scenario.whatCanStillHappen.find(e => e.kind === 'outside_world')!
    d.say('I restarted the router. The internet light is still off.')
    expect(d.view().suggestion).toMatch(/check the provider status/)
    d.add({type:'external.message_received', messageId:asId('provider-report'), channel:'web',
      party:{name:'Status page',role:'other'}, relatesTo:{caseId:d.caseId}, text:provider.text, mediaIds:[]},instant(provider.at))
    expect(d.view(provider.at).suggestion).toMatch(/check the provider status/)
    expect(d.view(provider.at).sources).toContainEqual({label:'Unverified web note', value:expect.stringContaining(instant(provider.at))})
    d.add({type:'external.message_received', messageId:asId('provider-correction'), channel:'web',
      party:{name:'Status page',role:'other'}, relatesTo:{caseId:d.caseId}, text:'No fiber outage detected in this area.', mediaIds:[]},instant('2026-11-28T11:00:00+01:00'))
    d.add({type:'external.message_received', messageId:asId('other-web-note'), channel:'web',
      party:{name:'Unrelated feed',role:'other'}, relatesTo:{caseId:d.caseId}, text:'Outage in another district.', mediaIds:[]},instant('2026-11-28T11:01:00+01:00'))
    const after = d.view('2026-11-28T11:02:00+01:00')
    expect(after.sources.filter(s => s.label === 'Unverified web note')).toEqual([
      {label:'Unverified web note', value:expect.stringContaining(instant('2026-11-28T11:00:00+01:00'))}])
    expect(after.suggestion).not.toMatch(/outage/)
    expect(d.view('2026-11-28T18:00:00+01:00').sources.some(row => row.label === 'Unverified web note')).toBe(false)
  })
  it('uses current equipment status even when the service note mentions a past breakdown', () => {
    const d = setup('S05')
    const getUnit = d.directory.getUnit
    d.directory.getUnit = id => {
      const unit = getUnit(id)
      return unit && {...unit, attributes:{...unit.attributes, 'equipment.washing_machine.status':'operational',
        'equipment.washing_machine.note':'Previously out of order. Fixed after replacement.'}}
    }
    d.say('The washing machine does not work.')
    expect(d.view().suggestion).not.toMatch(/is out of order/)
    expect(d.view().sources).toContainEqual({label:'Washing machine', value:'operational'})
  })
  it('changes direction when a guest explicitly corrects the diagnosis or declines a refund', () => {
    const d = setup('S03')
    d.say("It's not mould, it's a stain on the wall.")
    expect(d.view().suggestion).toMatch(/area is affected/)
    d.say('Can I get a refund?')
    expect(d.view().suggestion).toMatch(/refund/)
    d.say("I don't need a refund.")
    expect(d.view().suggestion).not.toMatch(/refund/)
    d.say("I don't need a refund. I need a working shower.")
    expect(d.view().suggestion).toMatch(/shower/)
    expect(d.view().suggestion).not.toMatch(/refund/)
  })
})

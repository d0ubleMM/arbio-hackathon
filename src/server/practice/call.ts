import { loadArbioPack } from '../../../data/arbio'
import { asId, isoTime, type CaseId, type EventEnvelope, type ReservationId } from '../../core/contracts'
import { stateApi } from '../../core/state'
import { createDirectory } from '../directory'
import { loadPilotReference } from '../pilot/reference'
import { createRedactor, createSecretResolver } from '../security'
import { buildLiveCopilot } from '../voice-handover/copilot'
import { lookupRecords, recordGroups } from '../voice-handover/desk-records'
import { guestLine, initialProgress, reactToOperator, type Scenario } from './guests'

// Practice always uses the included challenge pack, even if the pilot serves a different property portfolio.
export function createPracticeDesk() {
  const pack = loadArbioPack()
  const {reference, conversationHistory, scopeRedactor} = loadPilotReference()
  const directory = {...createDirectory(reference), conversationHistory}
  const redactor = scopeRedactor(createRedactor({directory, secrets:createSecretResolver(reference.secrets)}))
  return (scenario: Scenario, answers: readonly string[]) => {
    const source = pack.situations.find(s => s.id === scenario)!
    const stay = directory.getReservation(asId<ReservationId>(source.refs.reservationResourceIds[0]))!
    const unit = directory.getUnit(stay.unitId)!
    const guest = directory.getGuest(stay.guestId)!
    const timestamp = source.whatCanStillHappen.find(e => e.kind === 'guest_message' && (scenario === 'S09' || e.text.includes('washing machine')))!.at
    const at = isoTime(new Date(timestamp))
    const caseId = asId<CaseId>('practice-' + scenario)
    const redact = redactor.forReservation(stay.id)
    const ledger: EventEnvelope[] = []
    let world = stateApi.empty()
    function add(payload: EventEnvelope['payload']) {
      const event: EventEnvelope = {id:asId('practice-event-' + ledger.length), seq:ledger.length + 1,
        at, actor:{kind:'system',component:'practice'}, payload}
      ledger.push(event)
      world = stateApi.apply(world, event)
    }
    add({type:'case.opened', caseId, reservationId:stay.id, unitId:unit.id, buildingId:unit.buildingId, channel:'voice', language:'en'})
    const turns: {speaker:'guest'|'staff'; text:string}[] = []
    function say(line: string) {
      const text = guestLine(scenario, line)
      turns.push({speaker:'guest',text})
      add({type:'guest.message_received',caseId,messageId:asId('guest-' + ledger.length),via:'chat',text,mediaIds:[]})
    }
    let line = 'opening', progress = initialProgress()
    say(line)
    for (const answer of answers) {
      if (line === 'accepted') break
      const text = redact(answer)
      turns.push({speaker:'staff',text})
      add({type:'staff.message_sent',caseId,staffId:asId('practice-operator'),messageId:asId('staff-' + ledger.length),text})
      const reaction = reactToOperator(scenario, answer, progress, line)
      progress = reaction.progress
      line = reaction.line
      say(line)
    }
    const current = world.cases[caseId]
    const coach = buildLiveCopilot(current,ledger,directory,redact,'staff',undefined,at)
    // Once the guest negotiates the follow-up, coach the open commitment instead of repeating the initial diagnosis.
    if (line === 'timing' || line === 'channel' || line === 'option' || line === 'accepted') {
      if (line === 'option') {
        coach.suggestion = scenario === 'S05' ? 'I’ll check Sunday opening hours and whether the laundry can take five kits after your match.' :
          'I’ll check a backup connection you can use before eleven while we look into the outage.'
        coach.tip = 'Give the guest a time for your next update, even if the answer is still pending.'
      } else if (line === 'timing') {
        coach.suggestion = 'I can send you a progress update in ten minutes, even if I’m still waiting for confirmation.'
        coach.tip = 'Choose an update interval you can keep.'
      } else if (line === 'channel') {
        coach.suggestion = 'Yes, I’ll send the update in this booking chat.'
        coach.tip = 'Confirm the channel so the guest knows where to look.'
      } else {
        coach.suggestion = undefined
        coach.tip = 'The guest accepted the follow-up. The underlying service issue is still open.'
      }
    }
    const records = Object.fromEntries(recordGroups.map(group => [group,lookupRecords(current,directory,group,redact,at)]))
    return {scenario, guest:guest.displayName, unit:unit.label, turns, line, progress, coach, records}
  }
}


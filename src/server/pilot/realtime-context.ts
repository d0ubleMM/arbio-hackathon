import { isConfirmed } from '../../core/contracts/facts'
import type { Unit } from '../../core/contracts/reference'
import type { CaseState, TicketStatus, WorldState } from '../../core/contracts/state'

type Focus = { de: string; en: string; instructions: string }
const focus: Record<string, Focus> = {
  heating: {
    de: 'Anzeige und Heizmodus am Thermostat', en: 'Thermostat display and heating mode',
    instructions: 'Identify the external control actually visible. If legible, read the temperature with its label (room or setpoint) and visible mode. Compare a new number or symbol with the previous view. A change of setpoint does not establish that the room or radiator has warmed. Ask the guest separately.',
  },
  hot_water: {
    de: 'Warmwasser an der betroffenen Zapfstelle', en: 'Hot water at the affected fixture',
    instructions: 'Establish which fixtures are affected. Video can establish that water flows, but not its temperature. Ask the guest for that observation. Do not advise touching hot water or altering a boiler.',
  },
  wifi: {
    de: 'Internet- und Statusleuchten am Router', en: 'Internet and status lights on the router',
    instructions: 'Use the front of the router only. Differentiate power, internet and Wi-Fi lights by visible labels. Describe a colour change once. Ask whether a guest device can load a page before concluding that internet access works. Never request passwords, QR codes or a view of the back label.',
  },
  tap: {
    de: 'Auslauf und Tropfen am Wasserhahn', en: 'Tap outlet and dripping',
    instructions: 'Look at the spout, handle and basin. Distinguish a drop from continuous flow and from water on the floor. A single frame without a drop is inconclusive. Ask whether dripping continues after the tap is gently closed. Do not instruct disassembly.',
  },
  cleanliness: {
    de: 'Sichtbare Stelle und betroffener Bereich', en: 'Visible condition of the affected area',
    instructions: 'Look at the affected surface close up and then in context. Describe only the visible condition. Do not infer smell, cause or responsibility from pictures.',
  },
  access: {
    de: 'Äußere Anzeige am Zugang', en: 'Exterior status indicator at the entrance',
    instructions: 'Look only at the exterior indicator. Do not request codes, QR codes, key shapes or a view of other guests. Route access and identity verification to the team.',
  },
}
const generic: Focus = {
  de: 'Das gemeldete Problem eingrenzen', en: 'Identify the reported issue',
  instructions: 'Ask one short question about the affected object. Once identified, focus on its visible symptom and the next observation that can discriminate between possibilities.',
}
const safeEnums: Record<string, readonly string[]> = {
  'heating.status': ['all_cold', 'some_cold', 'lukewarm', 'too_hot', 'noisy'],
  'wifi.router_light': ['internet_light_off', 'internet_light_red', 'all_normal', 'no_lights'],
  'tap.symptom': ['drips', 'leaks_at_base', 'sprays', 'does_not_close'],
}
const safeBooleans = ['tap.drips_after_closing', 'water.on_floor', 'hot_water.restored', 'wifi.router_restarted',
  'wifi.area_outage', 'heating.restored', 'heating.part_on_order', 'heating.building_outage_at_arrival']
const stepNames: Record<string, string> = {
  tap_close_once: 'gently close the tap', wifi_reconnect: 'reconnect guest device to Wi-Fi',
  set_room_thermostat: 'adjust room thermostat', heating_video: 'show thermostat',
  wifi_lights: 'inspect router lights', hot_water_scope: 'compare hot-water fixtures',
}
const workStages: Partial<Record<TicketStatus, string>> = {
  open: 'This job is open.', dispatching: 'Dispatch is pending.', dispatched: 'The job has been sent.',
  accepted: 'A contractor has accepted.', scheduled: 'A visit is scheduled.',
  awaiting_follow_up: 'A follow-up visit or further action is pending.',
  done_unconfirmed: 'The contractor has reported completion. Ask the guest to verify the original symptom before claiming it is resolved.',
  declined: 'The last assignment was declined.',
}
// Never serialize ticket titles, guest transcripts, equipment descriptions, staff notes or identifiers.
export function getRealtimeTicketContext(c: CaseState, world: WorldState, unit?: Pick<Unit, 'attributes'>) {
  const topic = c.playbookId ?? c.category ?? ''
  const active = Object.hasOwn(focus, topic) ? focus[topic] : generic
  const de = c.language.toLowerCase().startsWith('de')
  let target = de ? active.de : active.en
  const guidance = [active.instructions]
  for (const [key, values] of Object.entries(safeEnums)) {
    if (!key.startsWith(topic + '.')) continue
    const f = c.facts[key]
    if (isConfirmed(f) && typeof f.value === 'string' && values.includes(f.value)) guidance.push('Established: ' + key + '=' + f.value + '.')
  }
  for (const key of safeBooleans) {
    if (!key.startsWith(topic + '.') && !(topic === 'tap' && key === 'water.on_floor')) continue
    const f = c.facts[key]
    if (isConfirmed(f) && typeof f.value === 'boolean') guidance.push('Established: ' + key + '=' + f.value + '.')
  }
  const temp = c.facts['heating.room_temperature_c']
  if (topic === 'heating' && isConfirmed(temp) && typeof temp.value === 'number' && temp.value >= -10 && temp.value <= 50)
    guidance.push('Previously confirmed room temperature in Celsius: ' + temp.value + '.')
  const scope = unit?.attributes[topic === 'hot_water' ? 'hot_water.scope' : 'heating.scope']
  if (['heating','hot_water'].includes(topic) && (scope === 'unit' || scope === 'building'))
    guidance.push(scope === 'building' ? 'This system is building-managed. Observe the room control only. Escalate central equipment issues to the team.' : 'This system serves the apartment. Inspect only external displays and ordinary guest controls.')
  if (topic === 'heating' || topic === 'hot_water') {
    const description = String(unit?.attributes['heating.description'] ?? '')
    if (/\b(?:underfloor heating|floor heating|fußbodenheizung)\b/i.test(description))
      guidance.push('The apartment has underfloor heating. Focus on its room controller; warmth changes slowly.')
    else if (/\b(?:night storage|nachtspeicher)/i.test(description))
      guidance.push('The apartment has storage heating. Focus on its external control and do not expect immediate warmth.')
    else if (/\b(?:gas boiler|gastherme)\b/i.test(description))
      guidance.push('The apartment has a gas boiler. For a boiler fault check only the external display.')
    const error = c.facts['heating.error_code']
    if (isConfirmed(error) && typeof error.value === 'string' && /^F[.]?\d{1,3}$/i.test(error.value)) {
      target = de ? 'Fehleranzeige am Heizgerät abgleichen' : 'Compare the boiler error display'
      guidance.push('A previously confirmed boiler display code was ' + error.value.toUpperCase() + '. Check whether it is still visible, blank or different. Do not suggest a reset.')
    }
  }
  for (const step of c.selfHelp.slice(-5)) {
    if (!Object.hasOwn(stepNames, step.stepId)) continue
    const outcome = step.worked === true ? 'worked' : step.worked === false ? 'failed; avoid repeating' : 'result unknown; ask only for its outcome'
    guidance.push('Prior step: ' + stepNames[step.stepId] + ' (' + outcome + ').')
  }
  const linked = c.ticketIds.map(id => world.tickets[id]).filter(job => job?.caseIds.includes(c.id) && !job.mergedInto && job.status !== 'closed')
  if (linked.length) {
    guidance.push('Work is already on file. Collect the missing observation without promising another dispatch or arrival time.')
    for (const job of linked.slice(0, 3)) {
      const state = workStages[job.status]
      if (state) guidance.push(state)
      if (job.reports.at(-1)?.outcome === 'needs_part')
        guidance.push('The last contractor report says a part is needed. Check only whether the symptom has changed.')
      if (job.team === 'cleaning' || job.team === 'maintenance') guidance.push('Assigned team: ' + job.team + '.')
    }
  }
  return {target, guidance: guidance.join(' ')}
}

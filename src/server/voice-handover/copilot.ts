import type { TimeWindow } from '../../core/contracts/common'
import type { EventEnvelope } from '../../core/contracts/events'
import type { IsoTime, TicketId } from '../../core/contracts/ids'
import type { Directory } from '../../core/contracts/reference'
import type { RedactedText } from '../../core/contracts/security'
import type { CaseState, WorldState } from '../../core/contracts/state'
import { classifyGuestTurn, interpretStaffSteps } from './interpret'

type Phase = 'assistant' | 'waiting' | 'staff'
type Sources = { label: string; value: string }[]
type Topic = 'tap' | 'hotWater' | 'heat' | 'wifi' | 'clean'
type Cue = Topic | 'access' | 'refund' | 'appointment' | 'arrival' | 'departure' | 'nextArrival' | 'followUp'
const topics: readonly [Topic, RegExp][] = [
  ['hotWater', /hot.?water|warmwasser|warmes wasser|wasser.{0,18}(?:kalt|nicht warm)|kalte dusche|shower.{0,12}cold/i],
  ['tap', /\b(?:tap|faucet|sink|drip\w*|leak\w*)\b|wasserhahn|armatur|tropf|undicht/i],
  ['heat', /heating|radiator|thermostat|heiz|cold apartment|wohnung.{0,12}kalt/i],
  ['wifi', /wi[ -]?fi|wlan|internet|router/i],
  ['clean', /dirty|stain|clean(?:ing|liness|er)|linen|schmutz|dreck|fleck|reinigung|bettwäsche/i],
]
const cues: readonly [Cue, RegExp][] = [
  ['access', /door.?code|key.?code|entry.?code|access.?code|unlock|lock(?:ed)? out|türcode|tür.?pin|zugangscode|ausgesperrt|zutritt|\[(?:code|secret)\]/i],
  ['refund', /refund|reimburs|compensat|money back|gutschrift|erstatt|geld zurück|entschädig/i],
  ['appointment', /\beta\b|appointment|time window|when.{0,30}(?:com|arriv|here|visit)|(?:plumber|technician).{0,12}(?:come|arrive)|termin|zeitfenster|wann.{0,35}(?:komm|team|techniker|handwerker|da sein)/i],
  ['nextArrival', /next (?:guest|check[ -]?in)|nächst[e\w]* (?:gast|gäste|check[ -]?in)/i],
  ['departure', /check[ -]?out|abreise/i],
  ['arrival', /check[ -]?in|anreise|my booking/i],
]

type PreviousWork = {
  world: WorldState
  eventsOfCase: (id: CaseState['id']) => readonly EventEnvelope[]
}

function guestTopic(c: CaseState): Topic | undefined {
  const reported = [c.category ?? '', ...c.transcript.filter(m => m.from === 'guest').map(m => m.text)]
  const matches = new Set<Topic>()
  for (const text of reported) {
    const match = topics.find(([, pattern]) => pattern.test(text))
    if (match) matches.add(match[0])
  }
  return matches.size === 1 ? [...matches][0] : undefined
}

/** Only the team and the confirmed outcome can cross from an earlier stay into the staff view. */
function previousWorkSource(c: CaseState, topic: Topic, history: PreviousWork): Sources[number] | undefined {
  if (guestTopic(c) !== topic) return
  const candidates = Object.values(history.world.cases).filter(past =>
    past.id !== c.id && past.unitId === c.unitId && past.status === 'resolved' &&
    past.resolution.confirmedBy === 'guest' && past.resolution.reportedWorked === true,
  ).sort((a, b) => (b.resolution.resolvedAt ?? '').localeCompare(a.resolution.resolvedAt ?? ''))
  const de = c.language.toLowerCase().startsWith('de')
  const teamNames = de
    ? { maintenance: 'Haustechnik', cleaning: 'Reinigung', local_ops: 'Team vor Ort' }
    : { maintenance: 'Maintenance', cleaning: 'Housekeeping', local_ops: 'Local team' }
  for (const past of candidates) {
    if (guestTopic(past) !== topic) continue
    const work = past.ticketIds.map(id => history.world.tickets[id]).filter(ticket =>
      ticket?.status === 'closed' && ticket.closedReason === 'guest_confirmed' &&
      ticket.caseIds.length === 1 && ticket.derivedFrom.playbookId === 'staff_voice_follow_up',
    )
    if (!work.length) continue
    const events = history.eventsOfCase(past.id)
    const names = new Set<string>()
    let simulated = false
    for (const ticket of work) {
      const receipt = events.find(({ payload: p }) => p.type === 'ticket.external_synced' &&
        p.ticketId === ticket.id && p.operation === 'create')?.payload
      if (receipt?.type !== 'ticket.external_synced' || !Object.hasOwn(teamNames, ticket.team)) continue
      names.add(teamNames[ticket.team as keyof typeof teamNames])
      if (receipt.system === 'pilot-simulated') simulated = true
    }
    if (!names.size) continue
    const label = de ? 'Früherer Fall in dieser Wohnung' : 'Previous case in this apartment'
    const source = simulated ? (de ? ' (Simulation)' : ' (simulation)') : ''
    const value = (de ? 'Der Auftrag ging an ' : 'The work was assigned to ') + [...names].join(', ') + (de
      ? '. Der Gast hat die Lösung bestätigt.'
      : '. The guest confirmed the issue was resolved.')
    return { label: label + source, value }
  }
}

/** Only a scheduled window confirmed by staff or contractor can be read back to the guest. */
function nextAppointment(c: CaseState, ledger: readonly EventEnvelope[], asOf: IsoTime): TimeWindow | undefined {
  const windows = new Map<TicketId, TimeWindow>()
  const tickets = new Set(c.ticketIds)
  for (const { payload: p } of ledger) {
    if (p.type === 'ticket.merged') for (const id of p.mergedTicketIds) windows.delete(id)
    if (!('ticketId' in p) || !p.ticketId || !tickets.has(p.ticketId)) continue
    if (p.type === 'ticket.scheduled') {
      windows.delete(p.ticketId)
      if (p.source !== 'agent' && p.window.from < p.window.to && p.window.to > asOf) windows.set(p.ticketId, p.window)
    } else if (p.type === 'ticket.updated' && p.changes.window !== undefined ||
      p.type === 'ticket.declined' || p.type === 'ticket.closed' || p.type === 'ticket.work_reported' ||
      p.type === 'ticket.reopened' || p.type === 'ticket.dispatch_requested' || p.type === 'ticket.dispatch_failed') {
      windows.delete(p.ticketId)
    }
  }
  return [...windows.values()].sort((a, b) => a.from.localeCompare(b.from))[0]
}

export function buildLiveCopilot(
  c: CaseState,
  ledger: readonly EventEnvelope[],
  directory: Pick<Directory, 'getUnit' | 'getReservation' | 'nextCheckIn'>,
  redact: (text: string) => RedactedText,
  phase: Phase,
  history?: PreviousWork,
): { situation: string[]; suggestion?: string; tip?: string; sources: Sources; listening: boolean } {
  const de = c.language.toLowerCase().startsWith('de')
  const t = (deText: string, enText: string) => de ? deText : enText
  const unknown = t('Nicht hinterlegt', 'Not recorded')
  const sources: Sources = []
  const situation: string[] = []
  const words = {
    tap: t('Tropfende oder undichte Armatur', 'Dripping or leaking fixture'),
    hotWater: t('Problem mit dem Warmwasser', 'Hot water problem'),
    heat: t('Problem mit der Heizung', 'Heating problem'),
    wifi: t('Problem mit dem WLAN', 'Wi-Fi problem'),
    clean: t('Frage zur Sauberkeit', 'Cleanliness concern'),
  }
  let topic: Topic | undefined
  let cue: Cue | undefined
  let kitchen: boolean | undefined
  let waterOnFloor: boolean | undefined
  function readTurn(text: string, speaker: 'guest' | 'staff') {
    const clean = redact(text)
    if (/stays? in the (?:basin|sink)|floor is dry|(?:boden bleibt|boden ist) trocken|bleibt im (?:becken|waschbecken)/i.test(clean)) waterOnFloor = false
    else if (/water (?:is |has )?(?:on|reached|reaching) the floor|wasser (?:steht |läuft )?auf (?:dem|den) boden/i.test(clean)) waterOnFloor = true
    const issue = topics.find(([, pattern]) => pattern.test(clean))?.[0]
    if (issue) {
      topic = issue
      if (issue === 'tap') {
        if (/kitchen|küche/i.test(clean)) kitchen = true
        else if (/bathroom|washbasin|bad(?:ezimmer)?\b/i.test(clean)) kitchen = false
      }
    }
    const motive = cues.find(([, pattern]) => pattern.test(clean))?.[0]
    const followUp = speaker === 'staff' && interpretStaffSteps(clean).some(step => step.interpretation.kind === 'task')
    cue = motive ?? (followUp ? 'followUp' : issue) ?? cue
  }

  // Fold both sides in call order. A later payment question, for example, changes the cue while
  // the maintenance problem and failed self-help remain in the case history.
  for (const summary of [c.playbookId, c.category, ...c.guestSummary]) if (summary) readTurn(summary, 'guest')
  const calls = ledger.flatMap<{ text: string; speaker: 'guest' | 'staff' }>(({ payload: p }) => {
    if (p.type === 'guest.message_received' && p.caseId === c.id) return [{ text: p.text, speaker: 'guest' as const }]
    if (p.type === 'staff.message_sent' && p.caseId === c.id) return [{ text: p.text, speaker: 'staff' as const }]
    return []
  })
  if (calls.length) for (const entry of calls) readTurn(entry.text, entry.speaker)
  else for (const entry of c.transcript) if (entry.from === 'guest' || entry.from === 'staff') readTurn(entry.text, entry.from)
  if (topic) situation.push(words[topic])
  if (topic === 'tap' && waterOnFloor) situation.push(t('Gast meldet Wasser auf dem Boden.', 'Guest reports water on the floor.'))
  const failed = c.selfHelp.filter(step => step.worked === false)
  if (failed.length) {
    const step = redact(failed[failed.length - 1].stepId.replaceAll('_', ' ')).slice(0, 120)
    situation.push(t('Bereits ohne Erfolg versucht', 'Already tried without success') + ' · ' + step)
  }

  const asOf = ledger.at(-1)?.at ?? c.lastGuestActivityAt
  const operational = cue !== 'refund' && cue !== 'access'
  if (topic && operational && history && phase !== 'assistant') {
    const earlier = previousWorkSource(c, topic, history)
    if (earlier) sources.push(earlier)
  }
  const bookingNeeded = cue === 'arrival' || cue === 'departure' || (operational && topic === 'clean')
  const nextStayNeeded = operational && (!!topic || cue === 'nextArrival' || cue === 'appointment' || cue === 'followUp')
  const unit = operational && topic ? directory.getUnit(c.unitId) : undefined
  const reservation = bookingNeeded ? directory.getReservation(c.reservationId) : undefined
  const next = nextStayNeeded ? directory.nextCheckIn(c.unitId, asOf) : undefined
  function date(instant: IsoTime | undefined) {
    if (!instant || !Number.isFinite(Date.parse(instant))) return unknown
    return new Intl.DateTimeFormat(de ? 'de-DE' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(instant)) + ' UTC'
  }
  function attribute(key: string, label: string) {
    const raw = unit?.attributes[key]
    const value = typeof raw === 'string' ? redact(raw.trim()).slice(0, 180) : undefined
    sources.push({ label: t('Wohnungsakte', 'Unit record') + ' · ' + label, value: value || unknown })
  }
  if (operational) {
    if (topic === 'tap' && kitchen !== undefined) attribute(kitchen ? 'kitchen.tap.model' : 'bathroom.tap.model', t('Armatur', 'Fixture'))
    if (topic === 'tap') attribute('water.main_valve_location', t('Hauptabsperrventil', 'Water shut-off'))
    if (topic === 'hotWater' || topic === 'heat') attribute('boiler.model', t('Wärmeerzeuger', 'Boiler'))
    if (topic === 'wifi') attribute('router.model', 'Router')
    if (topic === 'clean') sources.push({ label: t('Wohnungsakte · Referenzfotos', 'Unit record · reference photos'), value: unit ? String(unit.referenceMedia.length) : unknown })
  }
  const label = t('Buchungskalender', 'Reservation calendar')
  if (bookingNeeded) {
    sources.push({ label: label + ' · Check-in', value: date(reservation?.checkIn) })
    sources.push({ label: label + ' · Check-out', value: date(reservation?.checkOut) })
  }
  if (nextStayNeeded) sources.push({ label: label + ' · ' + t('Nächster Check-in', 'Next check-in'), value: date(next?.checkIn) })
  const window = nextAppointment(c, ledger, asOf)
  const booked = window ? date(window.from) + ' – ' + date(window.to) : undefined
  if (nextStayNeeded) sources.push({ label: t('Ticketverlauf · Bestätigter Termin', 'Ticket history · confirmed visit'), value: booked ?? t('Noch kein bestätigtes Zeitfenster', 'No confirmed time window') })

  const suggested = {
    access: t('Ich kann den Zugang über die Buchung verifizieren. Darf ich die sichere Bestätigung starten?', 'I can verify access through your reservation. May I start the secure verification?'),
    refund: t('Ich nehme Ihren Erstattungswunsch auf und lasse den Betrag prüfen. Wie lange sind Sie schon betroffen?', 'I’ll have your refund request reviewed. How long has this affected your stay?'),
    appointment: booked ? t('Für den Besuch ist dieses Zeitfenster bestätigt', 'The confirmed visit window is') + ' · ' + booked :
      t('Mir liegt noch kein bestätigter Termin vor. Wann wären Sie für einen Besuch erreichbar?', 'I don’t have a confirmed appointment yet. When would you be available for a visit?'),
    arrival: reservation ? t('Für Ihre Buchung ist dieser Check-in hinterlegt', 'Your reservation shows this check-in') + ' · ' + date(reservation.checkIn) :
      t('Ich prüfe Ihre Buchungszeiten mit dem Team. Wann wollten Sie anreisen?', 'I’ll check your booking times with the team. When were you planning to arrive?'),
    departure: reservation ? t('Für Ihre Buchung gilt dieser Check-out', 'Your reservation shows this check-out') + ' · ' + date(reservation.checkOut) :
      t('Ich kläre die Abreisezeit mit dem Team.', 'I’ll check your departure time with the team.'),
    nextArrival: t('Ich kläre mit dem Team, wann die Wohnung bereit sein kann. Welche Zeit würde Ihnen helfen?', 'I’ll check when the apartment can be ready. What time would work for you?'),
    followUp: t('Wann und wie sollen wir Ihnen als Nächstes Bescheid geben?', 'When and how would you like us to update you next?'),
    tap: waterOnFloor === true ? t('Ich kläre das sofort mit dem Team vor Ort. Breitet sich das Wasser gerade weiter aus?', 'I’ll check this with the on-site team now. Is the water still spreading?') :
      waterOnFloor === false ? t('Danke, das Wasser bleibt im Becken. Wann wäre ein Besuch für Sie möglich?', 'Thank you, the water is staying in the basin. When would a visit work for you?') :
      t('Bleibt das Wasser im Becken oder läuft es bereits auf den Boden?', 'Is the water staying in the basin or is it reaching the floor?'),
    hotWater: t('Ist nur die Dusche betroffen oder bleibt auch am Waschbecken das Wasser kalt?', 'Is it just the shower, or is the water cold at the basin too?'),
    heat: t('Welche Räume bleiben kalt? Ich gebe das an die Haustechnik weiter.', 'Which rooms are still cold? I can pass that on to maintenance.'),
    wifi: t('Sind mehrere Geräte betroffen, und welche Leuchten sehen Sie am Router?', 'Does this affect multiple devices, and which lights are on at the router?'),
    clean: t('Welcher Bereich ist betroffen? Wenn Sie möchten, können Sie uns ein Foto zeigen.', 'Which area is affected? You can show me a photo if you like.'),
  }
  const tip = cue === 'access' ? t('Zugangsdaten nur über den verifizierten Zustellweg freigeben.', 'Release access details only through the verified delivery flow.') :
    cue === 'refund' ? t('Betrag und Freigabe über die Erstattungsrichtlinie prüfen.', 'Check eligibility and approval under the compensation policy.') :
    cue === 'followUp' ? t('Mündliche Zusagen nach dem Gespräch im Aufgabenentwurf prüfen.', 'Review spoken commitments in the follow-up draft after the call.') :
    failed.length ? t('Der erste Lösungsversuch ist dokumentiert. Knüpfe an sein Ergebnis an.', 'The attempted fix is documented. Build on its result.') :
    t('Verfügbarkeit des Gastes und bestätigten Besuchstermin getrennt festhalten.', 'Record guest availability separately from a confirmed visit.')
  const lastTurn = calls.at(-1)
  const upset = lastTurn?.speaker === 'guest' && classifyGuestTurn(redact(lastTurn.text)) === 'severe_upset'
  const reply = cue ? suggested[cue] : t('Was ist gerade das dringendste Problem für Sie?', 'What is the most urgent issue for you right now?')
  const suggestion = upset ? t('Ich verstehe, wie ärgerlich das ist. ', 'I can hear how frustrating this has been. ') + reply : reply
  return { situation, suggestion, tip, sources, listening: phase === 'staff' }
}

import { compensationRequest } from '../../core/compensation-request'
import type { TimeWindow } from '../../core/contracts/common'
import type { EventEnvelope } from '../../core/contracts/events'
import type { IsoTime, TicketId } from '../../core/contracts/ids'
import { deskIntent, guestGuidance, type DeskIntent } from './desk-guidance'
import { bookingConflict, lockEvents, type DeskDirectory } from './desk-records'
import type { RedactedText } from '../../core/contracts/security'
import type { CaseState, WorldState } from '../../core/contracts/state'
import { classifyGuestTurn, interpretStaffSteps } from './interpret'
import { reviewKey } from './proposal'

type Phase = 'assistant' | 'waiting' | 'staff'
type Sources = { label: string; value: string }[]
type Topic = 'tap' | 'hotWater' | 'heat' | 'wifi' | 'clean'
type Cue = Topic | 'access' | 'refund' | 'appointment' | 'arrival' | 'departure' | 'nextArrival' | 'followUp'
const topics: readonly [Topic, RegExp][] = [
  ['hotWater', /working shower|shower (?:is (?:ice )?cold|does not work)|hot.?water|warmwasser|warmes wasser|wasser.{0,18}(?:kalt|nicht warm)|kalte dusche|shower.{0,12}cold/i],
  ['tap', /\b(?:tap|faucet|sink|drip\w*|leak\w*)\b|wasserhahn|armatur|tropf|undicht/i],
  ['heat', /heating|\bheaters?\b|radiator|thermostat|heiz|cold apartment|wohnung.{0,12}kalt/i],
  ['wifi', /wi[ -]?fi|wlan|internet|router/i],
  ['clean', /dirty|stain|clean(?:ing|liness|er)|linen|schmutz|dreck|fleck|reinigung|bettwäsche/i],
]
const cues: readonly [Cue, RegExp][] = [
  ['access', /door.?code|key.?code|entry.?code|access.?code|(?:get|collect|pick up) (?:the |our |my )?keys\b|schlüssel (?:abholen|bekommen)|unlock|lock(?:ed)? out|türcode|tür.?pin|zugangscode|ausgesperrt|zutritt|\[(?:code|secret)\]/i],
  ['refund', /refund|reimburs|compensat|money back|gutschrift|erstatt|geld zurück|entschädig/i],
  ['appointment', /\beta\b|appointment|time window|when.{0,30}(?:com|arriv|here|visit)|(?:plumber|technician).{0,12}(?:come|arrive)|termin|zeitfenster|wann.{0,35}(?:komm|team|techniker|handwerker|da sein)/i],
  ['nextArrival', /next (?:guest|check[ -]?in)|nächst[e\w]* (?:gast|gäste|check[ -]?in)/i],
  ['departure', /\bcheck[ -]?out\b|abreise/i],
  ['arrival', /\bcheck[ -]?in\b|anreise|my booking/i],
]

type PreviousWork = {
  world: WorldState
  eventsOfCase: (id: CaseState['id']) => readonly EventEnvelope[]
}

/** Elliptical replies like “Seit gestern” refer to the current issue. A new request for
 * something outside our playbook still needs clarification before we can suggest an answer. */
function continuesConversation(text: string) {
  const turn = text.trim().replace(/[.!?…]+$/, '').trim()
  if (!turn || turn.split(/\s+/).length > 12) return false
  // Acknowledgement alone, or followed by a contextual fragment (“No, since yesterday”).
  const rest = turn.replace(/^(?:yes|no|yeah|okay|ok|sure|thanks|ja|nein|genau|stimmt|danke)\b[, ]*/i, '')
  if (!rest) return true
  if (/[,;:!?].*\S/.test(rest)) return false
  // Match the complete detail, rather than treating every statement starting with a location as a reply.
  const fragment = rest.replace(/\s+(?:(?:is|are) affected|(?:ist|sind) betroffen|ist (?:das|es) so)$/i, '')
  const time = /^(?:(?:since|seit) [\p{L}\d:-]+(?: [\p{L}\d:-]+)?|(?:yesterday|gestern|today|heute)(?: \p{L}+)?)$/iu
  const scope = /^(?:both|beide|(?:only(?: the)?|nur(?: der| die| das)?) [\p{L}-]+)$/iu
  const location = /^(?:(?:only|nur) )?(?:in the|in der|im|at the) (?:[\p{L}-]+ (?:room|floor)|[\p{L}-]+)(?: too| auch)?$/iu
  const reference = /^(?:still|immer noch|noch immer|schon|it['’]s|(?:it|that|this|es|das)\s+(?:is|was|still|has|does|did|ist|war|bleibt|hat|geht|funktioniert))\b/i
  const followUp = /^(?:what (?:now|next)|and now|how (?:long|soon)|why|und (?:jetzt|dann)|wie (?:lange|geht es (?:jetzt )?weiter)|warum|not yet|noch nicht|nach wie vor|same as before|wie vorher)$/i
  return time.test(fragment) || scope.test(fragment) || location.test(fragment) || reference.test(rest) || followUp.test(rest)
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
  directory: DeskDirectory,
  redact: (text: string) => RedactedText,
  phase: Phase,
  history?: PreviousWork,
  now?: IsoTime,
): { situation: string[]; suggestion?: string; tip?: string; sources: Sources; listening: boolean; heard?: { speaker: 'guest' | 'staff'; text: string } } {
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
  let focus: DeskIntent | undefined
  let focusText = ''
  let previousGuestFocus: DeskIntent | undefined
  let priorPromise: string | undefined
  const attempts = new Map<DeskIntent, string>()
  let italian = c.language.toLowerCase().startsWith('it')
  let currentSubject = false
  let staffCommitted = false
  let importedReport: string | undefined
  let importedReply: string | undefined
  function readTurn(text: string, speaker: 'guest' | 'staff', source: 'turn' | 'imported' | 'summary' | 'reservation') {
    const full = redact(text)
    if (!full.trim()) return
    // A guest can explicitly withdraw an earlier diagnosis or request in the same turn.
    const withdrawal = /\b(?:i (?:do not|don['’]t) (?:want|need)|it(?: is|['’]s) not|ich (?:will|brauche) kein(?:e|en)?|es ist kein(?:e|en)?)\s+(?:a |an )?(refund|compensation|mould|mold|erstattung|schimmel)\b/i
    const withdrawn = speaker === 'guest' && full.match(withdrawal)
    const moneyStance = speaker === 'guest' ? compensationRequest(full) : undefined
    if (withdrawn || moneyStance === false) {
      const dismissed = withdrawn && /mould|mold|schimmel/i.test(withdrawn[1]) ? 'mould' : 'refund'
      if (focus === dismissed || previousGuestFocus === dismissed) {
        focus = undefined
        previousGuestFocus = undefined
        focusText = ''
      }
      if (cue === 'refund' && dismissed === 'refund') cue = topic
    }
    const clean = withdrawn ? redact(full.replace(withdrawal, '').trim()) : full
    const motive = cues.find(([id, pattern]) => id === 'refund' && speaker === 'guest' ? moneyStance === true : pattern.test(clean))?.[0]
    if (speaker === 'staff') {
      const commitment = /get in touch|will contact you|sich.{0,16}melden|will come back to you|about a gesture/i.test(clean)
      if (commitment && (focus === 'refund' || motive === 'refund' || /about a gesture|kulanz/i.test(clean))) priorPromise = clean
      staffCommitted = interpretStaffSteps(clean).some(step => step.interpretation.kind === 'task')
      if (staffCommitted) { focus = undefined; cue = 'followUp' }
      else if (motive === 'appointment' && !focus) cue = motive
      return
    }
    if (source === 'imported') {
      if (importedReport && continuesConversation(clean)) importedReply = full.slice(0, 240)
      else {
        importedReport = full.slice(0, 240)
        importedReply = undefined
      }
    }
    const dry = /stays? in the (?:basin|sink)|floor is dry|(?:boden bleibt|boden ist) trocken|bleibt im (?:becken|waschbecken)/i.test(clean)
    const wet = /water (?:is |has )?(?:on|reached|reaching) the floor|wasser (?:steht |läuft )?auf (?:dem|den) boden/i.test(clean)
    if (dry || wet) waterOnFloor = wet
    const issue = topics.find(([, pattern]) => pattern.test(clean))?.[0]
    if (issue) {
      topic = issue
      if (issue === 'tap') {
        if (/kitchen|küche/i.test(clean)) kitchen = true
        else if (/bathroom|washbasin|bad(?:ezimmer)?\b/i.test(clean)) kitchen = false
      }
    }
    let nextFocus = deskIntent(clean)
    if (!nextFocus && !issue && !motive && classifyGuestTurn(clean) === 'human_requested') return
    if (/lettino|seggiolone|buongiorno|nostro volo|nostra auto/i.test(clean)) italian = true
    if (previousGuestFocus === 'wifiRestart' && /^(?:it is back|it works again|es geht wieder)[.! ]*$/i.test(clean.trim())) nextFocus = 'restored'
    if (nextFocus === 'extension' && /(?:not|never|won.t|nicht).{0,12}(?:stay|bleiben)/i.test(clean)) nextFocus = undefined
    const statusQuery = /\b(?:any (?:news|updates?)|no (?:answer|reply) yet|could you confirm|anything else i can try|gibt es (?:schon )?(?:neuigkeiten|eine antwort))\b/i.test(clean)
    const continuation = (previousGuestFocus === 'wifiRestart' && issue === 'wifi') ||
      (previousGuestFocus === 'extension' && /(?:need|brauche).{0,40}(?:desk|internet)|price per night/i.test(clean)) ||
      (previousGuestFocus === 'heat' && issue === 'heat') ||
      (previousGuestFocus === 'turnover' && /hund und kind|gibt es eine antwort/i.test(clean)) ||
      (previousGuestFocus === 'mould' && /when we arrived|not stay another|what will happen/i.test(clean)) ||
      (previousGuestFocus === 'appliance' && /laundry|clean (?:clothes|kits|uniforms)|wäsche/i.test(clean)) ||
      (previousGuestFocus === 'wifiRestart' && /(?:use|using|from|über|mit) (?:my |mein\w* )?(?:phone|mobile|handy)/i.test(clean)) ||
      (previousGuestFocus === 'refund' && /open a case|dispute|beschwerde|angebot/i.test(clean))
    if (previousGuestFocus === 'lock' && /(?:which|welcher) code|found the box|box gefunden/i.test(clean)) nextFocus = 'lock'
    if (!nextFocus && previousGuestFocus === 'lock' && /phone.{0,20}(?:battery|%)|handy.{0,20}(?:akku|%)/i.test(clean)) {
      nextFocus = 'lock'
    }
    if (nextFocus === 'wifiRestart' || (nextFocus === 'heat' && /reset|worked for some time|wieder|again/i.test(clean))) {
      attempts.set(nextFocus, clean.slice(0, 240))
    }
    if (nextFocus || motive || issue || continuation) {
      focus = continuation && nextFocus === 'pets' ? previousGuestFocus : nextFocus ?? (continuation ? previousGuestFocus : undefined)
      if (nextFocus || !continuation) focusText = clean
      previousGuestFocus = focus
    }
    const related = nextFocus || motive || issue || continuation || statusQuery || (topic === 'tap' && (dry || wet))
    if (!related && (source === 'turn' || source === 'imported') &&
        !((currentSubject || importedReport) && continuesConversation(clean))) {
      // A new request outside the vocabulary needs a clarifying question, even when the old
      // problem is still recorded. Its evidence must not become the answer to this turn.
      focus = previousGuestFocus = undefined
      focusText = ''
      topic = cue = undefined
      currentSubject = false
      if (source === 'turn') importedReport = undefined
    } else if (related) {
      cue = motive ?? issue ?? cue
      if (source !== 'reservation') currentSubject = true
      if (source === 'turn') importedReport = undefined
    }
  }

  // Fold both sides in call order. A later payment question, for example, changes the cue while
  // the maintenance problem and failed self-help remain in the case history.
  const ended = ledger.findLast(({actor, payload: p}) => 'caseId' in p && p.caseId === c.id && (
    p.type === 'case.returned_to_agent' || p.type === 'case.resolved' || (p.type === 'facts.asserted' &&
      actor.kind === 'staff' && p.source === 'staff_answer' && p.assertions.some(a => a.key === reviewKey))))
  const recent = ended ? ledger.filter(e => e.seq > ended.seq) : ledger
  const messages = recent.flatMap(({payload: p}) => (p.type === 'guest.message_received' || p.type === 'staff.message_sent') &&
    p.caseId === c.id ? [{id:p.messageId, text:p.text, hasMedia:p.type === 'guest.message_received' && p.mediaIds.length > 0,
      speaker:p.type === 'guest.message_received' ? 'guest' as const : 'staff' as const}] : [])
  const recentIds = new Set(messages.map(m => m.id))
  const thread = c.transcript.filter(m => (m.from === 'guest' || m.from === 'staff') &&
    (!ended || recentIds.has(m.id) || (!m.historical && m.at > ended.at)))
  if (!ended && !thread.some(m => m.historical)) {
    for (const prior of directory.conversationHistory?.(c.reservationId) ?? []) {
      if (prior.at <= c.openedAt && (prior.from === 'guest' || prior.from === 'staff')) readTurn(prior.text, prior.from, 'reservation')
    }
  }
  if (!ended) {
    for (const summary of [c.playbookId, c.category, ...c.guestSummary]) if (summary) readTurn(summary, 'guest', 'summary')
  }
  const inThread = new Set(thread.map(m => m.id))
  const calls = thread.map(m => ({id:m.id, text:m.text, hasMedia:m.mediaIds.length > 0, speaker:m.from as 'guest' | 'staff', historical:!!m.historical}))
  for (const m of messages) if (!inThread.has(m.id)) calls.push({...m, historical:false})
  // Imported transcript entries belong to this case. Their historical flag only
  // distinguishes them from speech heard during this call.
  for (const entry of calls) readTurn(entry.text, entry.speaker, entry.historical ? 'imported' : 'turn')
  if (!currentSubject) { focus = undefined; topic = undefined; cue = undefined }
  if (topic) situation.push(words[topic])
  else if (!focus && importedReport) situation.push(t('Gastmeldung im importierten Verlauf', 'Guest report from imported history') + ' · ' + importedReport)
  if (importedReport && importedReply) situation.push(t('Letzte Gastantwort im importierten Verlauf', 'Latest imported guest reply') + ' · ' + importedReply)
  if (topic === 'tap' && waterOnFloor) situation.push(t('Gast meldet Wasser auf dem Boden.', 'Guest reports water on the floor.'))
  const failed = c.selfHelp.filter(step => currentSubject && step.worked === false && (!ended || step.at > ended.at))
  if (failed.length) {
    const step = redact(failed[failed.length - 1].stepId.replaceAll('_', ' ')).slice(0, 120)
    situation.push(t('Bereits ohne Erfolg versucht', 'Already tried without success') + ' · ' + step)
  }

  const asOf = now ?? ledger.at(-1)?.at ?? c.lastGuestActivityAt
  const operational = cue !== 'refund' && cue !== 'access'
  const earlier = topic && operational && history && phase !== 'assistant' ? previousWorkSource(c, topic, history) : undefined
  if (earlier) sources.push(earlier)
  const bookingNeeded = cue === 'arrival' || cue === 'departure' || (operational && topic === 'clean')
  const nextStayNeeded = operational && (!!topic || cue === 'nextArrival' || cue === 'appointment' || cue === 'followUp')
  const unit = operational && topic ? directory.getUnit(c.unitId) : undefined
  const reservation = bookingNeeded ? directory.getReservation(c.reservationId) : undefined
  const next = nextStayNeeded ? directory.nextCheckIn(c.unitId, asOf) : undefined
  function date(instant: IsoTime | undefined) {
    if (!instant || !Number.isFinite(Date.parse(instant))) return unknown
    const zone = directory.getBuilding?.(c.buildingId)?.timezone ?? 'UTC'
    return new Intl.DateTimeFormat(de ? 'de-DE' : 'en-GB', {
      day:'numeric', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit', timeZone:zone, timeZoneName:'short',
    }).format(new Date(instant))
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
    refund: t('Ich nehme deinen Erstattungswunsch auf und lasse den Betrag prüfen. Seit wann bist du betroffen?', 'I’ll have your refund request reviewed. How long has this affected your stay?'),
    appointment: booked ? t('Für den Besuch ist dieses Zeitfenster bestätigt', 'The confirmed visit window is') + ' · ' + booked :
      t('Mir liegt noch kein bestätigter Termin vor. Wann wärst du für einen Besuch erreichbar?', 'I don’t have a confirmed appointment yet. When would you be available for a visit?'),
    arrival: reservation ? t('Für deine Buchung ist dieser Check-in hinterlegt', 'Your reservation shows this check-in') + ' · ' + date(reservation.checkIn) :
      t('Ich prüfe deine Buchungszeiten mit dem Team. Wann möchtest du anreisen?', 'I’ll check your booking times with the team. When were you planning to arrive?'),
    departure: reservation ? t('Für deine Buchung gilt dieser Check-out', 'Your reservation shows this check-out') + ' · ' + date(reservation.checkOut) :
      t('Ich kläre die Abreisezeit mit dem Team.', 'I’ll check your departure time with the team.'),
    nextArrival: t('Ich kläre mit dem Team, wann die Wohnung bereit sein kann. Welche Uhrzeit würde dir helfen?', 'I’ll check when the apartment can be ready. What time would work for you?'),
    followUp: t('Wann und wie sollen wir dir als Nächstes Bescheid geben?', 'When and how would you like us to update you next?'),
    tap: waterOnFloor === true ? t('Ich kläre das sofort mit dem Team vor Ort. Breitet sich das Wasser gerade weiter aus?', 'I’ll check this with the on-site team now. Is the water still spreading?') :
      waterOnFloor === false ? t('Danke, das Wasser bleibt im Becken. Wann passt dir ein Besuch?', 'Thank you, the water is staying in the basin. When would a visit work for you?') :
      t('Bleibt das Wasser im Becken oder läuft es bereits auf den Boden?', 'Is the water staying in the basin or is it reaching the floor?'),
    hotWater: t('Ist nur die Dusche betroffen oder bleibt auch am Waschbecken das Wasser kalt?', 'Is it just the shower, or is the water cold at the basin too?'),
    heat: t('Welche Räume bleiben kalt? Ich gebe das an die Haustechnik weiter.', 'Which rooms are still cold? I can pass that on to maintenance.'),
    wifi: t('Sind mehrere Geräte betroffen? Welche Leuchten siehst du am Router?', 'Does this affect multiple devices, and which lights are on at the router?'),
    clean: t('Welcher Bereich ist betroffen? Wenn du möchtest, kannst du uns ein Foto zeigen.', 'Which area is affected? You can show me a photo if you like.'),
  }
  const tip = cue === 'access' ? t('Zugangsdaten nur über den verifizierten Zustellweg freigeben.', 'Release access details only through the verified delivery flow.') :
    cue === 'refund' ? t('Betrag und Freigabe über die Erstattungsrichtlinie prüfen.', 'Check eligibility and approval under the compensation policy.') :
    cue === 'followUp' ? t('Mündliche Zusagen nach dem Gespräch im Aufgabenentwurf prüfen.', 'Review spoken commitments in the follow-up draft after the call.') :
    failed.length ? t('Der erste Lösungsversuch ist dokumentiert. Knüpfe an sein Ergebnis an.', 'The attempted fix is documented. Build on its result.') :
    t('Verfügbarkeit des Gastes und bestätigten Besuchstermin getrennt festhalten.', 'Record guest availability separately from a confirmed visit.')
  // Attachments are evidence in the case view. Only a turn with words can be heard or interpreted as a reply.
  const lastTurn = calls.findLast(m => !m.historical && m.text.trim())
  const heard = lastTurn && {speaker: lastTurn.speaker, text: redact(lastTurn.text).slice(0, 320)}
  const upset = lastTurn?.speaker === 'guest' && classifyGuestTurn(redact(lastTurn.text)) === 'severe_upset'
  const acknowledge = upset ? t('Ich verstehe, wie ärgerlich das ist. ', 'I can hear how frustrating this has been. ') : ''
  if (lastTurn?.speaker === 'staff' && !staffCommitted) {
    const lastReply = calls.findLast(turn => !turn.historical && (turn.text.trim() || turn.hasMedia))
    const staffSeq = recent.findLast(({payload:p}) => p.type === 'staff.message_sent' && p.caseId === c.id && p.messageId === lastTurn.id)?.seq
    const receivedAttachment = lastReply?.speaker === 'guest' || (staffSeq !== undefined && recent.some(({seq,payload:p}) =>
      seq > staffSeq && p.type === 'guest.media_received' && p.origin === 'guest' && p.caseId === c.id))
    return {situation, sources, heard, listening: phase === 'staff',
      tip: receivedAttachment ? t('Prüfe den Anhang des Gastes in der Fallakte.', 'Review the guest’s attachment in the case record.') :
        t('Warte auf die Antwort des Gastes.', 'Wait for the guest’s reply.')}
  }
  const accessQuestion = focus ? ['lock', 'lateArrival', 'luggage'].includes(focus) : !!cue && ['access', 'arrival', 'nextArrival'].includes(cue)
  const selected = currentSubject && accessQuestion && bookingConflict(c, directory) ? 'overlap' : focus
  const advice = selected && guestGuidance(selected, c, directory, redact, asOf, focusText, italian)
  if (advice) {
    const attempt = attempts.get(selected)
    if (attempt) advice.sources.push({label: t('Gastmeldung · Bereits versucht', 'Guest report · already tried'), value: attempt})
    if (selected === 'lock') advice.sources.push(...lockEvents(c, directory, ledger, redact, asOf))
    const serviceRelated = ['heat', 'wifiRestart', 'restored', 'cleaning', 'appliance'].includes(selected)
    if (serviceRelated) {
      if (booked) advice.sources.push({label: t('Ticketverlauf · Bestätigter Termin', 'Ticket history · confirmed visit'), value: booked})
      if (earlier) advice.sources.push(earlier)
    }
    return {situation: [advice.title, ...situation.filter(line => line !== advice.title && (selected === 'refund' || !Object.values(words).includes(line)))],
      suggestion: acknowledge + advice.suggestion, tip: advice.tip, sources: selected === 'refund' && priorPromise
        ? [{ label: t('Frühere Teamzusage', 'Earlier staff commitment'), value: priorPromise.slice(0, 260) }, ...advice.sources] : advice.sources, heard, listening: phase === 'staff'}
  }
  const reply = cue ? suggested[cue] : importedReport
    ? t('Ich habe deine Nachricht vor mir. Bis wann brauchst du eine bestätigte Antwort vom Team?', 'I have your message here. When do you need a confirmed answer from our team?')
    : t('Was ist für dich gerade am dringendsten?', 'What is the most urgent issue for you right now?')
  const suggestion = acknowledge + reply
  return { situation, suggestion, tip, sources, heard, listening: phase === 'staff' }
}

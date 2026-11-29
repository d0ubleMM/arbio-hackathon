import { createHash } from 'node:crypto'
import {
  type ContractorId,
  type CrewAction,
  type ContractorOutcome,
  type EventEnvelope,
  type HttpDeps,
  type TicketState,
  type WorldState,
} from '@core/contracts'
import type { z } from 'zod'
import { arrivalCommand, crewArrival, reportArrival } from '../crew/arrival'
import { requiresCompletionVideo } from '../../core/ticket-desk'
import { submitCrewAction } from '../crew/submit-action'
import type { WhatsAppStore } from './store'
import type { CrewScope } from './crew-state'
import type { WhatsAppMediaMessage } from './media'

export type CrewMessage = WhatsAppMediaMessage & {
  from: string
  text?: string
  timestamp: string
  context?: { message_uuid?: string }
}
export type CrewSpeech = (message: CrewMessage, authorized: () => boolean) => Promise<string | undefined>
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
export const crewTicketRef = (id: string) => digest(id).slice(0, 8).toUpperCase()
const ref = (t: TicketState) => crewTicketRef(t.id)
const active = (t: TicketState) =>
  !t.mergedInto && ['dispatching', 'dispatched', 'accepted', 'scheduled', 'awaiting_follow_up'].includes(t.status)
const listCommand = /^(?:auftr(?:äge|aege)|jobs|hilfe|help)[.!]?$/iu
const selectCommand = /^(?:auftrag|job)\s+#?([a-f0-9]{8})$/iu
const stale = 'Dieser Auftrag oder die Einsatzzeit hat sich geändert. Sende AUFTRÄGE und prüfe den aktuellen Stand.'
const help =
  'Sende STATUS, ANNEHMEN, ABLEHNEN, „in 30 bis 45 Minuten“, „Rückmeldung in 10 Minuten“, „Vor Ort“ oder „Frage: …“. Berichte mit „Bericht teilweise: …“, „Bericht kein Zutritt: …“ oder „Bericht erledigt: …“. Reparaturvideos reichst du im Crew-Portal ein.'
type Command =
  | { kind: 'arrival'; plan: z.infer<typeof arrivalCommand>['plan'] }
  | { kind: 'action'; action: CrewAction }
  | { kind: 'question'; text: string }
const spokenNumbers = new Map<string, number>()
const units = [
  'null',
  'eins',
  'zwei',
  'drei',
  'vier',
  'fünf',
  'sechs',
  'sieben',
  'acht',
  'neun',
  'zehn',
  'elf',
  'zwölf',
  'dreizehn',
  'vierzehn',
  'fünfzehn',
  'sechzehn',
  'siebzehn',
  'achtzehn',
  'neunzehn',
]
units.forEach((word, n) => spokenNumbers.set(word, n))
for (const [i, tens] of [
  'zwanzig',
  'dreißig',
  'vierzig',
  'fünfzig',
  'sechzig',
  'siebzig',
  'achtzig',
  'neunzig',
].entries()) {
  spokenNumbers.set(tens, 20 + 10 * i)
  for (let n = 1; n <= 9; n++) spokenNumbers.set((n === 1 ? 'ein' : units[n]) + 'und' + tens, 20 + 10 * i + n)
}
function parse(text: string): Command | undefined {
  const s = text
    .trim()
    .replace(/[.!]+$/, '')
    .trim()
    .replace(/\p{L}+/gu, (word) => String(spokenNumbers.get(word.toLowerCase()) ?? word))
  if (/^(?:annehmen|ich (?:übernehme|nehme (?:den auftrag )?an)|accept)$/iu.test(s))
    return { kind: 'action', action: { kind: 'accept' } }
  if (/^(?:ablehnen|ich lehne (?:den auftrag )?ab|decline)$/iu.test(s))
    return { kind: 'action', action: { kind: 'decline' } }
  if (/^(?:(?:ich bin (?:jetzt )?)?vor ort|angekommen|arrived)$/iu.test(s))
    return { kind: 'arrival', plan: { kind: 'arrived' } }
  const eta =
    /^(?:(?:ich (?:bin|komme)|ankunft|eta)\s+)?(?:in\s+)?(\d{1,4})\s*(?:bis|to|und|[-–])\s*(\d{1,4})\s*(?:minuten|minutes|min)(?:\s+(?:da|vor ort|an))?$/iu.exec(
      s,
    )
  if (eta && +eta[2]! > +eta[1]! && +eta[2]! <= 1440)
    return { kind: 'arrival', plan: { kind: 'window', earliest: +eta[1]!, latest: +eta[2]! } }
  const by = /^(?:rückmeldung|update|ich melde mich)\s+in\s+(\d{1,4})\s*(?:minuten|minutes|min)$/iu.exec(s)
  if (by && +by[1]! > 0 && +by[1]! <= 1440) return { kind: 'arrival', plan: { kind: 'callback', minutes: +by[1]! } }
  const report = /^bericht (teilweise|kein zutritt|ersatzteil|erledigt):\s*(.{3,500})$/iu.exec(text.trim())
  if (report) {
    const outcomes: Record<string, ContractorOutcome> = {
      teilweise: 'partial',
      'kein zutritt': 'no_access',
      ersatzteil: 'needs_part',
      erledigt: 'done',
    }
    return {
      kind: 'action',
      action: { kind: 'report', outcome: outcomes[report[1]!.toLowerCase()]!, note: report[2]! },
    }
  }
  const question = /^(?:frage|question)\s*[: ,]\s*(.{3,500})$/iu.exec(text.trim())
  if (question) return { kind: 'question', text: question[1]! }
  if (text.trim().endsWith('?') && text.trim().length >= 4 && text.trim().length <= 500)
    return { kind: 'question', text: text.trim() }
}
export function createCrewChat(
  deps: HttpDeps,
  db: WhatsAppStore,
  enrolled: ReadonlyMap<string, ContractorId>,
  speech?: CrewSpeech,
) {
  const now = () => +deps.clock.now()
  const member = (phone: string) => enrolled.get(phone)
  const allowed = (phone: string, id: ContractorId) =>
    member(phone) === id && !!deps.directory.getContractor(id) && !db.peer(phone)
  const jobs = (world: WorldState, id: ContractorId) =>
    Object.values(world.tickets).filter((t) => active(t) && t.contractorId === id)
  const jobFrom = (w: WorldState, s: CrewScope) =>
    s.ticket && Object.hasOwn(w.tickets, s.ticket) ? w.tickets[s.ticket] : undefined
  // Reassignment, even back to the same firm, invalidates a queued command.
  function assignment(t: TicketState) {
    const log = t.caseIds[0] && deps.engine.eventsOfCase(t.caseIds[0])
    if (!log) return
    const dispatched = log.findLast(
      (e) =>
        (e.payload.type === 'ticket.dispatch_requested' || e.payload.type === 'ticket.dispatched') &&
        e.payload.ticketId === t.id,
    )
    return dispatched ?? log.findLast((e) => e.payload.type === 'ticket.accepted' && e.payload.ticketId === t.id)
  }
  function visit(t: TicketState) {
    const id = t.caseIds[0]
    return (
      id &&
      deps.engine
        .eventsOfCase(id)
        .findLast(
          ({ payload: p }) =>
            (p.type === 'ticket.scheduled' || p.type === 'ticket.work_reported') && p.ticketId === t.id,
        )
    )
  }
  function authorized(phone: string, s: CrewScope, world = deps.engine.world()) {
    if (!allowed(phone, s.member)) return false
    if (
      s.listed &&
      s.listed.join() !==
        jobs(world, s.member)
          .map((t) => ref(t))
          .sort()
          .join()
    )
      return false
    if (!s.ticket) return true
    const t = jobFrom(world, s)
    return (
      !!t &&
      active(t) &&
      t.contractorId === s.member &&
      !!s.assignment &&
      assignment(t)?.id === s.assignment &&
      visit(t)?.id === s.visit
    )
  }
  function capture(m: CrewMessage): CrewScope | undefined {
    const id = member(m.from)
    if (!id) return
    const base = { member: id }
    if (!allowed(m.from, id)) return base
    if (m.context?.message_uuid && !selectCommand.test(m.text?.trim() ?? '')) {
      const quoted = db.crew.quoted(m.from, m.context.message_uuid)
      return quoted?.member === id && quoted.ticket && authorized(m.from, quoted) ? quoted : base
    }
    const all = jobs(deps.engine.world(), id)
    const selected = db.crew.selected(m.from, id)
    const pick = selectCommand.exec(m.text?.trim() ?? '')
    const matches = pick ? all.filter((t) => ref(t) === pick[1]!.toUpperCase()) : []
    const job = pick
      ? matches.length === 1
        ? matches[0]
        : undefined
      : selected
        ? all.find(
            (t) =>
              t.id === selected.ticket &&
              assignment(t)?.id === selected.assignment &&
              selected.selectedAt <= Date.parse(m.timestamp),
          )
        : all.length === 1
          ? all[0]
          : undefined
    if (!job) return base
    const epoch = assignment(job)
    if (!epoch || Date.parse(epoch.at) > Date.parse(m.timestamp)) return base
    const visitEvent = visit(job)
    if (visitEvent && Date.parse(visitEvent.at) > Date.parse(m.timestamp)) return base
    const revision = job.arrival?.revision
    const origin =
      revision &&
      job.caseIds[0] &&
      deps.engine
        .eventsOfCase(job.caseIds[0])
        .find(
          (e) =>
            e.payload.type === 'ticket.updated' &&
            e.payload.ticketId === job.id &&
            e.payload.changes.arrival?.revision === revision,
        )
    return {
      member: id,
      ticket: job.id,
      assignment: epoch.id,
      visit: visitEvent?.id,
      revision: revision ?? null,
      ...(origin && Date.parse(origin.at) > Date.parse(m.timestamp) ? { predatesRevision: true } : {}),
    }
  }
  async function ingest(m: CrewMessage, s: CrewScope) {
    if (!allowed(m.from, s.member)) return
    const at = Date.parse(m.timestamp),
      key = 'crew:' + s.member + ':' + m.message_uuid,
      base = { member: s.member }
    const reply = (text: string, scope: CrewScope = base) => db.enqueueCrew(key, m.from, text, scope, at + 86_400_000)
    if (now() >= at + 86_400_000 || db.hasReply(key)) return
    const text = m.message_type === 'text' ? (m.text?.trim() ?? '') : ''
    const all = jobs(deps.engine.world(), s.member)
    if (listCommand.test(text)) {
      return reply(
        all.length
          ? 'Deine Aufträge: ' + all.map((t) => '#' + ref(t)).join(', ') + '. Wähle mit AUFTRAG #CODE. ' + help
          : 'Dir ist aktuell kein offener Auftrag zugewiesen.',
        { ...base, listed: all.map((t) => ref(t)).sort() },
      )
    }
    if (now() - at > 5 * 60_000)
      return reply('Diese Nachricht ist verspätet eingegangen. Bitte sende deinen aktuellen Einsatzstand erneut.')
    const current = () => authorized(m.from, s)
    const t = jobFrom(deps.engine.world(), s)
    if (!t || !current()) return reply(stale)
    if (selectCommand.test(text)) {
      db.crew.select(m.from, s.member, t.id, s.assignment!, at)
      return reply('Auftrag #' + ref(t) + ' ist ausgewählt. ' + help, s)
    }
    if (/^status[.!]?$/iu.test(text)) {
      const state: Record<string, string> = {
        dispatching: 'angeboten',
        dispatched: 'angeboten',
        accepted: 'angenommen',
        scheduled: 'Termin vereinbart',
        awaiting_follow_up: 'Nacharbeit',
      }
      return reply('Auftrag #' + ref(t) + ' · ' + state[t.status] + '. ' + help, s)
    }
    const confirm = /^(?:bestätigen|bestaetigen|confirm)\s+([A-F0-9]{8})$/iu.exec(text)
    let command: Command | undefined
    if (confirm) {
      const draft = db.crew.readDraft(m.from, confirm[1]!.toUpperCase(), now())
      if (
        !draft ||
        draft.scope.member !== s.member ||
        draft.scope.ticket !== s.ticket ||
        draft.scope.assignment !== s.assignment ||
        draft.scope.visit !== s.visit ||
        draft.scope.predatesRevision ||
        draft.scope.revision !== s.revision
      )
        return reply('Die Bestätigung passt zu keinem aktuellen Entwurf. Bitte sende deine Nachricht erneut.')
      command = JSON.parse(draft.command) as Command
    } else if (m.message_type === 'audio') {
      const transcript = await speech?.(m, current)
      if (!current()) return reply(stale)
      command = transcript && transcript.length <= 600 ? parse(transcript) : undefined
      if (command?.kind === 'arrival' && s.predatesRevision) return reply(stale, s)
      if (!command)
        return reply(
          'Ich konnte die Sprachnachricht keinem Auftragsschritt zuordnen. Bitte antworte als Text. ' + help,
          s,
        )
      const token = digest(key).slice(0, 8).toUpperCase()
      let wording: string
      if (command.kind === 'question') {
        command = { kind: 'question', text: scrub(t, command.text) }
        wording = 'Frage ans Team: ' + command.text
      } else if (command.kind === 'action') {
        if (command.action.kind === 'report') {
          command.action.note = scrub(t, command.action.note)
          wording = 'Bericht (' + command.action.outcome + '): ' + command.action.note
        } else wording = command.action.kind === 'accept' ? 'Auftrag annehmen' : 'Auftrag ablehnen'
      } else
        wording =
          command.plan.kind === 'arrived'
            ? 'Ankunft vor Ort melden'
            : command.plan.kind === 'callback'
              ? 'Rückmeldung in ' + command.plan.minutes + ' Minuten'
              : 'Ankunft in ' + command.plan.earliest + ' bis ' + command.plan.latest + ' Minuten'
      db.crew.draft(m.from, token, s, JSON.stringify(command), now() + 300_000)
      return reply(
        'Verstanden für #' +
          ref(t) +
          ': ' +
          wording +
          '. Sende BESTÄTIGEN ' +
          token +
          ' innerhalb von fünf Minuten. Minutenangaben gelten ab Bestätigung.',
        s,
      )
    } else command = parse(text)
    if (!command) {
      if (/\b(?:in|ankunft|eta)\s+\d{1,4}\s*(?:minuten|minutes|min)\b/iu.test(text))
        return reply('Wann kommst du frühestens und spätestens an? Sende zum Beispiel „in 20 bis 30 Minuten“.', s)
      return reply(help, s)
    }
    if (command.kind === 'arrival') {
      if (s.predatesRevision) return reply(stale, s)
      const result = await reportArrival(
        deps,
        t.id,
        s.member,
        { requestId: m.message_uuid, previousRevision: s.revision ?? null, plan: command.plan },
        current,
      )
      if (result !== 'ok')
        return reply(
          t.caseIds.some((id) => deps.engine.world().cases[id]?.channel === 'whatsapp')
            ? stale
            : 'Für diesen Auftrag ist kein aktiver Gäste-WhatsApp-Chat verbunden. Melde den Termin im Crew-Portal.',
          s,
        )
    } else if (command.kind === 'action') {
      if (command.action.kind === 'report' && command.action.outcome === 'done' && requiresCompletionVideo(t))
        return reply(
          'Für diesen Reparaturabschluss braucht der Auftrag ein geprüftes Video. Bitte reiche es im Crew-Portal ein.',
          s,
        )
      const receipt =
        'crew:' + s.member + ':' + t.id + ':wa-' + m.message_uuid + ':' + digest(JSON.stringify(command.action))
      await submitCrewAction(deps, s.member, t.id, command.action, receipt, (w) => authorized(m.from, s, w))
      const recorded = t.caseIds.some((id) =>
        deps.engine
          .eventsOfCase(id)
          .some((e) => e.payload.type === 'contractor.message_received' && e.payload.channelMessageId === receipt),
      )
      if (!recorded) return reply(stale)
    } else {
      const bundleKey = 'crew-whatsapp-question/' + m.message_uuid
      const exists = () =>
        Object.values(deps.engine.world().questions).some((q) => q.ticketId === t.id && q.bundleKey === bundleKey)
      db.crew.rememberQuestion(bundleKey, m.from, s, at + 86_400_000)
      if (!exists()) {
        const text = scrub(t, command.text)
        if (!text) return reply('Die Frage konnte nicht sicher übernommen werden. Bitte nutze den Ticketdesk.')
        const written = await deps.engine.submit(
          [
            {
              actor: { kind: 'contractor', contractorId: s.member },
              payload: {
                type: 'question.asked',
                questionId: deps.ids.next('question'),
                ticketId: t.id,
                caseIds: t.caseIds,
                kind: 'other',
                subject: { kind: 'free' },
                team: 'local_ops',
                urgency: 'now',
                bundleKey,
                text,
                why: 'Diese Antwort geht per WhatsApp an die zugewiesene Fachkraft.',
                scopeHint: { level: 'building', buildingId: t.scope.buildingId },
              },
            },
          ],
          (w) => authorized(m.from, s, w) && w.tickets[t.id] === t && !exists(),
          { atomic: true },
        )
        if (!written.length && !exists()) return reply(stale)
      }
    }
    const world = deps.engine.world()
    const updated = jobFrom(world, s)
    const askForTime =
      command.kind === 'action' &&
      command.action.kind === 'accept' &&
      updated &&
      crewArrival(deps, world, updated)?.revision === null
    reply(
      command.kind === 'question'
        ? 'Deine Frage liegt beim Einsatzteam im Ticketdesk.'
        : askForTime
          ? 'Du hast den Auftrag übernommen. Wann kommst du beim Gast an? Antworte zum Beispiel „in 30 bis 45 Minuten“. Ist die Ankunft noch offen, sende „Rückmeldung in 10 Minuten“.'
          : 'Die Rückmeldung wurde im Auftrag gespeichert.',
      updated && current() ? { ...s, revision: updated.arrival?.revision ?? null } : base,
    )
    if (confirm) db.crew.clearDraft(m.from, confirm[1]!.toUpperCase())
  }
  function scrub(t: TicketState, line: string) {
    return t.caseIds.reduce((v, id) => {
      const cs = deps.engine.world().cases[id]
      return cs && deps.redactor ? String(deps.redactor.forReservation(cs.reservationId)(v)) : ''
    }, line)
  }
  function captureAnswer(e: EventEnvelope) {
    if (e.payload.type !== 'question.answered') return
    const q = deps.engine.world().questions[e.payload.questionId]
    const destination = q && db.crew.question(q.bundleKey)
    if (
      !destination ||
      !q.ticketId ||
      now() >= destination.expires ||
      !authorized(destination.phone, destination.scope)
    )
      return
    const t = deps.engine.world().tickets[q.ticketId]
    if (!t || t.id !== destination.scope.ticket) return
    const text = scrub(t, e.payload.answerText).slice(0, 500)
    if (text)
      db.enqueueCrew(
        'crew-answer:' + e.id,
        destination.phone,
        'Antwort aus dem Ticketdesk zu #' + ref(t) + ': ' + text,
        destination.scope,
        destination.expires,
      )
  }
  return { member, capture, ingest, authorized, captureAnswer }
}

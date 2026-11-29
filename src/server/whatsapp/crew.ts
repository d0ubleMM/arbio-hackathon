import { createHash } from 'node:crypto'
import {
  type ContractorId,
  type EventEnvelope,
  type HttpDeps,
  type TicketState,
  type WorldState,
} from '@core/contracts'
import { crewArrival, reportArrival } from '../crew/arrival'
import { actionAllowed, submitCrewAction } from '../crew/submit-action'
import type { WhatsAppStore } from './store'
import { sameCrewJob, type CrewScope } from './crew-state'
import {
  asksJobs,
  asksStatus,
  agreement,
  crewText,
  readCrewCommand,
  type CrewInterpreter,
  type Command,
} from './crew-language'
import { crewVisitEvidenceTurn, visitMediaHelp } from './crew-visit-media'
import { currentCrewVisit } from '../crew/visit-evidence'
import { crewVideoReport, type CrewMediaReader } from './crew-video'
import type { WhatsAppMediaMessage } from './media'

export type CrewMessage = WhatsAppMediaMessage & {
  from: string
  text?: string
  timestamp: string
  context?: { message_uuid?: string }
}
export type CrewSpeech = (message: CrewMessage, authorized: () => boolean) => Promise<string | undefined>
export type CrewTools = { transcribe?: CrewSpeech; readMedia?: CrewMediaReader; interpret?: CrewInterpreter }
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
export const crewTicketRef = (id: string) => digest(id).slice(0, 8).toUpperCase()
const roster = (jobs: TicketState[]) => JSON.stringify(jobs.map((t) => t.id).sort())
const ref = (t: TicketState) => crewTicketRef(t.id)
const acceptsUpdates = (t: TicketState) =>
  ['dispatching', 'dispatched', 'accepted', 'scheduled', 'awaiting_follow_up'].includes(t.status)
const visible = (t: TicketState) => !t.mergedInto && (acceptsUpdates(t) || t.status === 'done_unconfirmed')
const selectCommand = /^(?:(?:auftrag|job)\s+#?|#)([a-f0-9]{8})$/iu
const stale = 'Dieser Auftrag oder die Einsatzzeit hat sich geändert. Frag mich nach deinen aktuellen Aufträgen.'
const help =
  'Schreib mir, ob du den Einsatz übernehmen kannst, wann du ankommst oder wie die Arbeit ausgegangen ist. Du kannst hier auch dein Reparaturvideo schicken oder dem Einsatzteam eine Frage stellen. ' + visitMediaHelp
const states: Record<string, string> = {
  dispatching: 'angeboten',
  dispatched: 'angeboten',
  accepted: 'angenommen',
  scheduled: 'Termin vereinbart',
  awaiting_follow_up: 'Nacharbeit',
  done_unconfirmed: 'Arbeit gemeldet. Die Bestätigung des Gasts steht aus',
}
const outcomes = {
  done: 'erledigt',
  partial: 'teilweise erledigt',
  needs_part: 'Ersatzteil fehlt',
  no_access: 'kein Zutritt',
  wrong_team: 'anderes Gewerk nötig',
  not_done: 'nicht erledigt',
}
export function createCrewChat(
  deps: HttpDeps,
  db: WhatsAppStore,
  enrolled: ReadonlyMap<string, ContractorId>,
  tools: CrewTools = {},
) {
  const now = () => +deps.clock.now()
  const member = (phone: string) => enrolled.get(phone)
  const allowed = (phone: string, id: ContractorId) =>
    member(phone) === id && !!deps.directory.getContractor(id) && !db.peer(phone)
  const jobs = (world: WorldState, id: ContractorId) =>
    Object.values(world.tickets).filter((t) => visible(t) && t.contractorId === id)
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
      visible(t) &&
      t.contractorId === s.member &&
      (!s.caseIds || JSON.stringify(s.caseIds) === JSON.stringify(t.caseIds)) &&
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
              (selected.roster ? selected.roster === roster(all) : all.length === 1) &&
              t.id === selected.ticket &&
              assignment(t)?.id === selected.assignment &&
              selected.selectedAt <= Date.parse(m.timestamp),
          )
        : all.length === 1
          ? all[0]
          : undefined
    if (!job) return base
    const scope = scopeFor(job, id, Date.parse(m.timestamp))
    if (selected && selected.ticket === scope.ticket && selected.assignment === scope.assignment) scope.evidenceSelected = true
    if (agreement.test(m.text?.trim() ?? '')) {
      const last = db.crew.recentVoicePrompt(m.from, Date.parse(m.timestamp))
      if (last && sameCrewJob(last, scope)) return last
    }
    return scope
  }
  function scopeFor(job: TicketState, id: ContractorId, at: number): CrewScope {
    const epoch = assignment(job)
    if (!epoch || Date.parse(epoch.at) > at) return { member: id }
    const visitEvent = visit(job)
    if (visitEvent && Date.parse(visitEvent.at) > at) return { member: id }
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
      caseIds: [...job.caseIds],
      evidenceVisitId: job.caseIds.length === 1 ? currentCrewVisit(deps, id, job.id, job.caseIds[0]!, undefined, at)?.visitId : undefined,
      visit: visitEvent?.id,
      revision: revision ?? null,
      ...(origin && Date.parse(origin.at) > at ? { predatesRevision: true } : {}),
    }
  }
  async function ingest(m: CrewMessage, s: CrewScope) {
    if (!allowed(m.from, s.member)) return
    const at = Date.parse(m.timestamp),
      key = 'crew:' + s.member + ':' + m.message_uuid,
      base = { member: s.member }
    // A new reply must deliberately reference a photo; unrelated follow-ups cannot become photo prompts.
    const reply = (text: string, scope: CrewScope = base) =>
      db.enqueueCrew(key, m.from, text, { ...scope, voicePhoto: undefined, beforePhotoId: undefined }, at + 86_400_000)
    if (now() >= at + 86_400_000 || db.hasReply(key)) return
    const text = m.message_type === 'text' ? (m.text?.trim() ?? '') : ''
    const all = jobs(deps.engine.world(), s.member)
    const listJobs = (choose = false) => {
      if (!all.length) return reply('Dir ist aktuell kein offener Auftrag zugewiesen.')
      const scoped = all
        .map((job) => ({ job, scope: scopeFor(job, s.member, now()) }))
        .filter((row) => row.scope.ticket)
      if (scoped.length === 1) {
        const { job, scope } = scoped[0]!
        const summary = 'Dein Auftrag #' + ref(job) + ' · ' + scrub(job, job.title) + ' · ' + states[job.status] + '.'
        const guidance = choose ? 'Wenn du diesen Auftrag meinst, antworte direkt auf diese Nachricht.' : help
        return reply(acceptsUpdates(job) ? summary + ' ' + guidance : summary, { ...scope, jobCard: true })
      }
      reply('Du hast mehrere Aufträge. Antworte direkt auf die Nachricht zu dem Einsatz, den du meinst.', {
        ...base,
        listed: all.map((t) => ref(t)).sort(),
      })
      for (const { job, scope } of scoped)
        db.enqueueCrew(
          key + '/' + job.id,
          m.from,
          'Auftrag #' + ref(job) + ' · ' + scrub(job, job.title) + ' · ' + states[job.status] + '.',
          { ...scope, jobCard: true },
          at + 86_400_000,
        )
    }
    if (asksJobs(text)) return listJobs()
    if (now() - at > 5 * 60_000)
      return reply('Diese Nachricht ist verspätet eingegangen. Bitte sende deinen aktuellen Einsatzstand erneut.')
    const current = (world = deps.engine.world()) => authorized(m.from, s, world)
    const t = jobFrom(deps.engine.world(), s)
    const prefix = 'crew:' + s.member + ':' + s.ticket + ':wa-' + m.message_uuid + ':'
    const receipt = prefix + 'reply'
    if (
      t &&
      t.contractorId === s.member &&
      assignment(t)?.id === s.assignment &&
      t.caseIds.some((id) =>
        deps.engine
          .eventsOfCase(id)
          .some(
            ({ payload: p }) =>
              p.type === 'contractor.message_received' &&
              p.ticketId === t.id &&
              p.contractorId === s.member &&
              p.channelMessageId.startsWith(prefix),
          ),
      )
    )
      return reply('Deine Rückmeldung ist bereits im Auftrag gespeichert.')
    if (!t || !current()) {
      if (s.ticket || m.context?.message_uuid || selectCommand.test(text)) return reply(stale)
      const canChoose = all.length > 1 || (all[0] && scopeFor(all[0], s.member, at).ticket)
      return canChoose ? listJobs(true) : reply(stale)
    }
    const selecting = selectCommand.test(text)
    if (selecting || (s.jobCard && m.context?.message_uuid))
      db.crew.select(m.from, s.member, t.id, s.assignment!, at, roster(all))
    const latestScope = () => {
      const updated = deps.engine.world().tickets[t.id]
      if (!updated || updated.contractorId !== s.member || !visible(updated) || assignment(updated)?.id !== s.assignment)
        return base
      return scopeFor(updated, s.member, now())
    }
    const status = () => reply('Auftrag #' + ref(t) + ' · ' + states[t.status] + '.', s)
    if (!acceptsUpdates(t) || asksStatus(text)) return status()
    if (selecting) return reply('Auftrag #' + ref(t) + ' ist ausgewählt. ' + help, s)
    const selectionCurrent = () => {
      if (!current()) return false
      if (m.context?.message_uuid) return true
      if (!s.evidenceSelected) return false
      const selection = db.crew.selected(m.from, s.member)
      return !!selection && selection.ticket === s.ticket && selection.assignment === s.assignment && selection.selectedAt <= at &&
        (selection.roster ? roster(jobs(deps.engine.world(), s.member)) === selection.roster : all.length === 1)
    }
    const evidence = await crewVisitEvidenceTurn(deps, db, tools.readMedia, m, s, t, selectionCurrent)
    if (evidence) return evidence.scope
      ? db.enqueueCrew(key, m.from, evidence.text, evidence.scope, at + 86_400_000)
      : reply(evidence.text, s)
    const legacyConfirm = /^(?:bestätigen|bestaetigen|confirm)\s+([A-F0-9]{8})$/iu.exec(text)
    const token = legacyConfirm?.[1]?.toUpperCase() ?? (agreement.test(text) ? s.draftToken : undefined)
    let command: Command | undefined
    if (token) {
      const draft = db.crew.readDraft(m.from, token, now())
      if (
        !draft ||
        !sameCrewJob(draft.scope, s) ||
        draft.scope.predatesRevision ||
        s.predatesRevision ||
        s.revision !== (t.arrival?.revision ?? null)
      )
        return reply('Die Bestätigung passt zu keinem aktuellen Entwurf. Bitte sende deine Nachricht erneut.')
      command = JSON.parse(draft.command) as Command
    } else if (m.message_type === 'audio') {
      const transcript = await tools.transcribe?.(m, current)
      if (!current()) return reply(stale)
      if (transcript && asksStatus(transcript)) return status()
      command =
        transcript && transcript.length <= 600 ? await readCrewCommand(deps, t, transcript, tools.interpret) : undefined
      if (!current()) return reply(stale)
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
          wording = 'Bericht (' + outcomes[command.action.outcome] + '): ' + command.action.note
        } else if (command.action.kind === 'schedule')
          wording = 'Termin von ' + command.action.window.from + ' bis ' + command.action.window.to
        else wording = command.action.kind === 'accept' ? 'Auftrag annehmen' : 'Auftrag ablehnen'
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
          '. Stimmt das? Antworte direkt auf diese Nachricht, zum Beispiel mit „Ja, genau“. Alternativ: BESTÄTIGEN ' +
          token +
          ' innerhalb von fünf Minuten. Minutenangaben gelten ab Bestätigung.',
        { ...s, draftToken: token },
      )
    } else {
      const content = m.message_type === 'video' ? m.video?.caption?.trim() : text
      if (content) command = await readCrewCommand(deps, t, content, tools.interpret)
    }
    if (!current()) return reply(stale)
    if (command?.kind === 'action' && !actionAllowed(t, command.action))
      return reply('Dieser Schritt passt gerade nicht zum Auftrag. Der aktuelle Stand ist ' + states[t.status] + '.', s)
    if (m.message_type === 'video' || (command?.kind === 'action' && command.action.kind === 'report')) {
      const report =
        command?.kind === 'action' && command.action.kind === 'report'
          ? { ...command.action, note: scrub(t, command.action.note) }
          : undefined
      const result = await crewVideoReport(deps, db, tools.readMedia, {
        ticket: t,
        scope: s,
        source: m,
        action: report,
        receipt,
        current,
      })
      if (result) {
        if (token) db.crew.clearDraft(m.from, token)
        return reply(result, latestScope())
      }
    }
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
      const action =
        command.action.kind === 'report' ? { ...command.action, note: scrub(t, command.action.note) } : command.action
      const recordedId = receipt
      await submitCrewAction(deps, s.member, t.id, action, recordedId, (w) => authorized(m.from, s, w))
      const recorded = t.caseIds.some((id) =>
        deps.engine
          .eventsOfCase(id)
          .some((e) => e.payload.type === 'contractor.message_received' && e.payload.channelMessageId === recordedId),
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
          (w) => w.tickets[t.id] === t && acceptsUpdates(t) && authorized(m.from, s, w) && !exists(),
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
      latestScope(),
    )
    if (token) db.crew.clearDraft(m.from, token)
  }
  function scrub(t: TicketState, line: string) {
    return String(crewText(deps, t, line))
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

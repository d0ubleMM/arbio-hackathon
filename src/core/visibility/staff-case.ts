import type {
  CaseId,
  CaseState,
  DecisionRow,
  EventEnvelope,
  EventPayload,
  FactAssertion,
  FactSpec,
  FactValue,
  PlaybookSet,
  StaffCaseView,
  StaffId,
  ViewDeps,
  WorldState,
} from '@core/contracts'
import { pick } from '@shared/i18n'
import { STAFF_LANGUAGE } from './labels'
import {
  buildingNameOf,
  takenOverByStaff,
  humanize,
  lookup,
  oneLine,
  playbookOf,
  openQuestionsOf,
  requireCase,
  staffName,
  ticketsOf,
  unitLabelOf,
} from './shared'
import { questionCard, ticketRow } from './staff-rows'
import { timelineEntry } from './timeline'

/** Everything about one case for the back office. */

/** Whether a stored event concerns this case (the caller may pass more than the case's own events). */
function touchesCase(event: EventEnvelope, c: CaseState, world: WorldState): boolean {
  const p: EventPayload = event.payload
  if (p.type === 'contractor.message_received' && p.visitEvidence) return p.visitEvidence.caseId === c.id
  const tickets = new Set<string>(c.ticketIds)
  const questions = new Set<string>(c.questionIds)
  if ('caseId' in p && p.caseId === c.id) return true
  if ('caseIds' in p && p.caseIds.includes(c.id)) return true
  if ('ticketId' in p && p.ticketId !== undefined && tickets.has(p.ticketId)) return true
  if ('questionId' in p && p.questionId !== undefined && questions.has(p.questionId)) return true
  switch (p.type) {
    case 'ticket.merged':
      return tickets.has(p.survivorTicketId) || p.mergedTicketIds.some((id) => tickets.has(id))
    case 'issue.detected':
    case 'issue.resolved':
      return c.issueKeys.includes(p.issueKey)
    case 'external.message_received':
      return p.relatesTo.caseId === c.id || (p.relatesTo.ticketId !== undefined && tickets.has(p.relatesTo.ticketId)) || p.relatesTo.reservationId === c.reservationId
    case 'outbound.requested':
      return p.relatesTo.caseId === c.id || (p.relatesTo.ticketId !== undefined && tickets.has(p.relatesTo.ticketId))
    case 'outbound.delivered':
    case 'outbound.failed': {
      const request = lookup(world.effects, p.effectId)?.request
      return request !== undefined && (request.relatesTo.caseId === c.id || (request.relatesTo.ticketId !== undefined && tickets.has(request.relatesTo.ticketId)))
    }
    case 'stay.changed':
      return p.reservationId === c.reservationId
    case 'reservation.upserted':
      return p.reservation.id === c.reservationId
    case 'job.updated':
      return p.job.reservationId === c.reservationId
    default:
      return false
  }
}

function decisionRows(events: readonly EventEnvelope[], caseId: CaseId): DecisionRow[] {
  return events.flatMap((event): DecisionRow[] => {
    const p = event.payload
    if (p.type !== 'decision.recorded' || p.caseId !== caseId) return []
    return [
      {
        at: event.at,
        chosen: p.chosen,
        allowedCount: p.allowed.length,
        confidence: p.confidence,
        rationale: p.rationale,
        model: `${p.model.provider}/${p.model.model}`,
        policy: p.policy,
        executed: p.executed,
      },
    ]
  })
}

/** Live staff messages carry no name in the transcript; the log knows who wrote them. */
function staffAuthors(events: readonly EventEnvelope[]): Map<string, StaffId> {
  const authors = new Map<string, StaffId>()
  for (const event of events) {
    if (event.payload.type === 'staff.message_sent') authors.set(event.payload.messageId, event.payload.staffId)
  }
  return authors
}

function messages(c: CaseState, events: readonly EventEnvelope[], deps: ViewDeps): StaffCaseView['messages'] {
  const authors = staffAuthors(events)
  const feedback = new Set(events.flatMap(({ payload }) =>
    payload.type === 'guest.message_received' && payload.supersededWorkCheck ? [payload.messageId] : []))
  return c.transcript.map((entry) => {
    const author = authors.get(entry.id)
    const sentBy = entry.sentBy ?? (author === undefined ? undefined : staffName(deps.directory, author))
    return {
      id: entry.id,
      from: entry.from,
      ...(feedback.has(entry.id) && { earlierWorkCheckFeedback: true }),
      ...(sentBy === undefined ? {} : { sentBy }),
      ...(entry.historical === true ? { historical: true } : {}),
      text: entry.text,
      at: entry.at,
      mediaIds: [...entry.mediaIds],
    }
  })
}

// ---------------------------------------------------------------------------------------------------
// Facts in plain words
// ---------------------------------------------------------------------------------------------------

/** The case's own playbook first; facts can also come from another playbook or be reserved (no spec). */
function factSpecOf(key: string, c: CaseState, playbooks: PlaybookSet): FactSpec | undefined {
  const own = playbookOf(c, playbooks)?.facts.find((f) => f.key === key)
  return own ?? playbooks.all.flatMap((p) => p.facts).find((f) => f.key === key)
}

const VALUE_PLACEHOLDER = /\{\{\s*value\s*\}\}/

/** "Room temperature: about {{value}} °C" becomes "Room temperature". */
function summaryLabel(template: string): string | undefined {
  const placeholder = VALUE_PLACEHOLDER.exec(template)
  const before = placeholder === null ? template : template.slice(0, placeholder.index)
  const head = before.includes(':') ? before.slice(0, before.lastIndexOf(':')) : before
  const words = head.trim() === '' ? template.replace(VALUE_PLACEHOLDER, '') : head
  const cleaned = words.replace(/\s+/g, ' ').replace(/[\s:,.;–-]+$/, '').trim()
  return cleaned === '' ? undefined : cleaned
}

/** The first sentence of the question put to the guest, short. */
function questionLabel(question: string): string | undefined {
  const first = /^[^?.!]*[?.!]?/.exec(question.trim())?.[0] ?? ''
  return first.trim() === '' ? undefined : oneLine(first, 60)
}

function factLabel(key: string, spec: FactSpec | undefined): string {
  const summary = spec?.summary === undefined ? undefined : summaryLabel(pick(spec.summary, STAFF_LANGUAGE))
  const asked = spec?.askGuest === undefined ? undefined : questionLabel(pick(spec.askGuest, STAFF_LANGUAGE))
  return summary ?? asked ?? humanize(key)
}

/** Enum values in words: the playbook's option label, else the option itself without underscores. */
function readableValue(value: FactValue, spec: FactSpec | undefined): FactValue {
  if (spec?.type !== 'enum') return value
  const word = (option: string): string => {
    if (spec.options !== undefined && !spec.options.includes(option)) return option
    const label = spec.optionLabels === undefined ? undefined : lookup(spec.optionLabels, option)
    return label === undefined ? humanize(option) : pick(label, STAFF_LANGUAGE)
  }
  if (typeof value === 'string') return word(value)
  return Array.isArray(value) ? value.map(word) : value
}

function factRow(f: FactAssertion, c: CaseState, playbooks: PlaybookSet): StaffCaseView['facts'][number] {
  const spec = factSpecOf(f.key, c, playbooks)
  return { key: f.key, label: factLabel(f.key, spec), value: readableValue(f.value, spec), provenance: f.provenance, at: f.at }
}

function summary(c: CaseState): string[] {
  const handover = c.handover === undefined ? [] : [`Handover (${c.handover.reason}):`, ...c.handover.summary]
  return [...c.guestSummary, ...handover]
}

function caseMedia(c: CaseState, events: EventEnvelope[]): StaffCaseView['media'] {
  const media: StaffCaseView['media'] = c.media.map(m => ({
    mediaId: m.mediaId, kind: m.kind, capturedLive: m.origin === 'live_session' && m.capturedLive, at: m.at,
    ...(m.analysis && { verdict: m.analysis.verdict }),
  }))
  const seen = new Set(media.map(item => item.mediaId))
  const reported = new Set(events.flatMap(({payload}) =>
    payload.type === 'ticket.work_reported' ? payload.details.proofMediaIds ?? [] : []))
  for (const {payload, at} of events) {
    if (payload.type !== 'contractor.message_received' || !payload.channelMessageId.startsWith('crew:')) continue
    for (const mediaId of payload.mediaIds) {
      if (seen.has(mediaId) || !reported.has(mediaId)) continue
      media.push({mediaId, kind:'video', capturedLive:false, at})
      seen.add(mediaId)
    }
  }
  return media
}

export function staffCase(world: WorldState, caseId: CaseId, events: EventEnvelope[], deps: ViewDeps): StaffCaseView {
  const c = requireCase(world, caseId)
  const own = [...events].filter((e) => touchesCase(e, c, world)).sort((a, b) => a.seq - b.seq)
  const reservation = deps.directory.getReservation(c.reservationId)
  const guest = reservation === undefined ? undefined : deps.directory.getGuest(reservation.guestId)
  return {
    caseId: c.id,
    unitId: c.unitId,
    buildingId: c.buildingId,
    unitLabel: unitLabelOf(deps.directory, c.unitId),
    buildingName: buildingNameOf(deps.directory, c.buildingId),
    guestName: guest?.displayName ?? '',
    language: c.language,
    status: c.status,
    category: c.category,
    handledBy: takenOverByStaff(c) ? 'team' : 'assistant',
    summary: summary(c),
    facts: Object.values(c.facts).map((f) => factRow(f, c, deps.playbooks)),
    messages: messages(c, own, deps),
    notes: c.notes.map((n) => ({ ...n })),
    media: caseMedia(c, own),
    tickets: ticketsOf(world, c).map((t) => ticketRow(world, t, deps, own)),
    questions: openQuestionsOf(world, c).map((q) => questionCard(world, q, deps.directory)),
    decisions: decisionRows(own, c.id),
    timeline: own.map((e) => timelineEntry(e, deps.directory)),
    signals: c.signals.map((s) => ({ ...s })),
  }
}

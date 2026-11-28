/** What changed between two observations: the replay screen highlights exactly these rows. */
import type { Change, SimObservation } from './types.ts'

const TICKET_FIELDS = ['status', 'assignee', 'priority', 'scopeLevel', 'team', 'dueBy', 'title'] as const

/** "2026-11-28T16:00:00+01:00" -> "28.11. 16:00" for change summaries; other values unchanged. */
function show(v: unknown): string {
  if (v === undefined || v === null || v === '') return '–'
  const s = String(v)
  const m = /^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(s)
  return m ? `${m[2]}.${m[1]}. ${m[3]}` : s
}

export function messageKey(m: SimObservation['guestMessages'][number]): string {
  return m.messageId ? `msg:${m.messageId}` : `msg:${m.reservationResourceId}:${m.at}:${m.from}:${m.text.slice(0, 40)}`
}

export function contactKey(c: SimObservation['contacted'][number]): string {
  return `contact:${c.party}:${c.at}:${c.channel}`
}

export function diffObservations(prev: SimObservation | null, next: SimObservation): Change[] {
  const out: Change[] = []
  const before = prev ?? { now: next.now, contacted: [], cases: [], tickets: [], questions: [], guestMessages: [] }

  const oldTickets = new Map(before.tickets.map((t) => [t.ticketId, t]))
  for (const t of next.tickets) {
    const o = oldTickets.get(t.ticketId)
    if (!o) {
      out.push({ kind: 'ticket_new', key: t.ticketId, summary: `New ticket: ${t.title}`, reason: t.lastChange?.reason })
      continue
    }
    const fields = TICKET_FIELDS.filter((f) => (o[f] ?? null) !== (t[f] ?? null))
    const reasonChanged = (o.lastChange?.at ?? null) !== (t.lastChange?.at ?? null)
    if (fields.length || reasonChanged)
      out.push({
        kind: 'ticket_changed',
        key: t.ticketId,
        summary: `${t.title}: ${fields.length ? fields.map((f) => `${f} ${show(o[f])} → ${show(t[f])}`).join(', ') : 'updated'}`,
        fields: [...fields],
        reason: t.lastChange?.reason,
      })
  }

  const oldCases = new Map(before.cases.map((c) => [c.caseId, c]))
  for (const c of next.cases) {
    const o = oldCases.get(c.caseId)
    if (!o) out.push({ kind: 'case_new', key: c.caseId, summary: `New case: ${c.headline}` })
    else {
      const fields = (['status', 'handledBy', 'category', 'headline'] as const).filter((f) => o[f] !== c[f])
      if (fields.length) out.push({ kind: 'case_changed', key: c.caseId, summary: `${c.headline}: ${fields.map((f) => `${f} ${show(o[f])} → ${show(c[f])}`).join(', ')}`, fields: [...fields] })
    }
  }

  const oldMsgs = new Set(before.guestMessages.map(messageKey))
  for (const m of next.guestMessages) {
    const k = messageKey(m)
    if (!oldMsgs.has(k)) out.push({ kind: 'message', key: k, summary: `${m.from} → ${m.reservationResourceId}: ${m.text}` })
  }

  const oldContacts = new Set(before.contacted.map(contactKey))
  for (const c of next.contacted) {
    const k = contactKey(c)
    if (!oldContacts.has(k)) out.push({ kind: 'contacted', key: k, summary: `Contacted ${c.party} (${c.channel}): ${c.text}` })
  }

  const oldQ = new Map(before.questions.map((q) => [q.questionId, q]))
  for (const q of next.questions) {
    const o = oldQ.get(q.questionId)
    if (!o) out.push({ kind: 'question_new', key: q.questionId, summary: `Back office question: ${q.text}` })
    else if (o.status !== q.status || o.waitingGuests !== q.waitingGuests)
      out.push({ kind: 'question_changed', key: q.questionId, summary: `${q.text}: ${o.status} → ${q.status}, waiting ${q.waitingGuests}`, fields: ['status', 'waitingGuests'] })
  }
  return out
}

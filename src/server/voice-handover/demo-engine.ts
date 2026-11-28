import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Engine } from '../../core/contracts/api'
import type { EventEnvelope, EventPayload, NewEvent } from '../../core/contracts/events'
import {
  asId, isoTime, type BuildingId, type CaseId, type Clock, type IdGenerator, type IdKinds,
  type ReservationId, type StaffId, type TicketId, type UnitId,
} from '../../core/contracts/ids'
import type { ExternalTicket } from '../../core/contracts/ports'
import type { Directory, Reservation, Unit } from '../../core/contracts/reference'
import type { RateLimiter, RedactedText, Redactor, TokenService } from '../../core/contracts/security'
import type { WorldState } from '../../core/contracts/state'

const script = {
  de: {
    opening: 'Der Wasserhahn im Bad tropft weiter, obwohl du ihn geschlossen hast. Ich kann jemanden vom Team dazuholen.',
    followUp: 'Ich bin da. Wenn du mit jemandem aus unserem Team sprechen möchtest, sag einfach Bescheid.',
    returned: 'Ich bin wieder für dich da. Wenn du nach dem Gespräch noch etwas brauchst, sag mir Bescheid.',
  },
  en: {
    opening: 'The bathroom tap is still dripping, even after you closed it. I can bring someone from the team into the call.',
    followUp: 'I’m here. If you’d like to speak with someone from our team, just let me know.',
    returned: 'I’m back. If you need anything else after the call, just let me know.',
  },
} as const

const caseId = asId<CaseId>('case-demo-tap')
const reservationId = asId<ReservationId>('reservation-demo')
const unitId = asId<UnitId>('unit-demo-02')
const buildingId = asId<BuildingId>('building-demo')
const staffId = asId<StaffId>('staff-demo')
const system = { kind: 'system', component: 'voice-demo' } as const
const hash = (s: string) => createHash('sha256').update(s).digest()

/** A loopback-only, synthetic fixture. The normal HTTP handlers and coordinator own all call decisions. */
export function createVoiceHandoverDemo(options: { clock?: Clock; language?: 'de' | 'en' } = {}) {
  const clock = options.clock ?? { now: () => new Date() }
  const language = options.language ?? 'de'
  const start = clock.now().valueOf()
  const time = (ms: number) => isoTime(new Date(ms))
  let lastId = 0
  const ids: IdGenerator = { next<K extends keyof IdKinds>(kind: K) { return asId<IdKinds[K]>(kind + '-' + ++lastId) } }
  const nextStay: Reservation = {
    id: asId('next-demo-stay'), unitId, guestId: asId('next-demo-guest'), checkIn: time(start + 86_400_000),
    checkOut: time(start + 259_200_000), channel: 'direct', status: 'upcoming', nights: 2, guestCount: 2,
    totalPrice: { amountMinor: 18000, currency: 'EUR' },
  }
  const stay: Reservation = { ...nextStay, id: reservationId, guestId: asId('guest-demo'),
    status: 'in_house', checkIn: time(start - 86_400_000), checkOut: time(start + 20 * 3_600_000) }
  const unit: Unit = { id: unitId, buildingId, label: 'Studio 02', floor: '1', secrets: [], referenceMedia: [],
    attributes: { 'bathroom.tap.model': 'Einhebelmischer M2', 'boiler.model': 'Speicher B80',
      'boiler.location': 'Abstellraum', 'water.main_valve_location': 'Schrank unter dem Waschbecken' } }
  const directory: Pick<Directory, 'nextCheckIn' | 'getReservation' | 'getUnit'> = {
    getReservation: id => id === reservationId ? structuredClone(stay) : id === nextStay.id ? structuredClone(nextStay) : undefined,
    getUnit: id => id === unitId ? structuredClone(unit) : undefined,
    nextCheckIn: (unit, after) => unit === unitId && nextStay.checkIn > after ? { ...nextStay } : undefined,
  }

  const expiresAt = time(start + 4 * 3_600_000)
  const guestToken = randomBytes(32).toString('base64url')
  const staffSession = randomBytes(32).toString('base64url')
  const [guestHash, staffHash] = [guestToken, staffSession].map(hash)
  const valid = (s: string, digest: Buffer) =>
    s.length === 43 && clock.now().valueOf() < Date.parse(expiresAt) && timingSafeEqual(hash(s), digest)
  const tokens: Pick<TokenService, 'verifyGuestToken' | 'verifyStaffSession'> = {
    verifyGuestToken: s => valid(s, guestHash) ? { reservationId, expiresAt } : undefined,
    verifyStaffSession: s => valid(s, staffHash) ? { staffId } : undefined,
  }
  // The demo has two authenticated participants. Each can send up to 24 turns per minute.
  const budgets = new Map<string, { when: number; count: number }>()
  const rateLimiter: RateLimiter = { take(key, cost = 1) {
    const now = clock.now().valueOf()
    const previous = budgets.get(key)
    const current = previous && now < previous.when + 60_000 ? previous : { when: now, count: 0 }
    if (current.count + cost > 24) return { ok: false, retryAfterSeconds: Math.ceil((current.when + 60_000 - now) / 1000) }
    budgets.set(key, { when: current.when, count: current.count + cost })
    return { ok: true }
  } }
  // No address, guest name or secret is seeded. Transcription remains local. Mask common accidental identifiers.
  const redact = (s: string) => s
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/gu, '[EMAIL]')
    .replace(/\b(wifi[- ]?(?:passwort|password)|wlan[- ]?passwort|password|passwort|door[- ]?code|türcode|zugangscode)\b[ \t]*(?:(?:ist|is|lautet)\b[ \t]*)?[:=]?[ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)/giu, '$1 [SECRET]')
    .replace(/\b(?:DE\d{2}(?:\s*\d){18}|[A-Z]{2}\d{2}[A-Z\d]{10,30})\b/gu, '[ACCOUNT]')
    .replace(/\+?\d(?:[\s().-]*\d){3,}/gu, '[NUMBER]') as RedactedText
  const redactor: Redactor = { generic: redact, forReservation: () => redact }
  const initialIndexes = { issues: {}, devices: {} }
  let world: WorldState = { ...initialIndexes, seq: 0, cases: {}, tickets: {}, questions: {}, effects: {}, knowledge: {}, ruleProposals: {}, approvedRules: [] }
  const ledger: EventEnvelope[] = []
  let speechWindow = new AbortController()
  const assistantActive = (w: WorldState) => {
    const c = w.cases[caseId]
    return c?.owner.kind === 'agent' && c.status !== 'handed_over' && c.status !== 'resolved'
  }
  function scriptedReply(which: keyof typeof script.de): NewEvent {
    return { actor: { kind: 'agent', component: 'decision' }, payload: {
      type: 'agent.message_sent', caseId, messageId: ids.next('message'), kind: 'info', text: script[language][which],
    } }
  }
  let external = new Map<TicketId, ExternalTicket & { externalId: string }>()
  const ticketSystem = { name: 'loopback-ticket-system', list: () => structuredClone([...external.values()]) }

  function append(input: NewEvent[]): EventEnvelope[] {
    // Commit the simulated external mirror and the event batch together, including its receipts.
    const next = structuredClone(world)
    const mirror = new Map(external)
    const stored: EventEnvelope[] = []
    const tasks = [...input]
    for (const event of tasks) {
      const p = event.payload
      if (p.type === 'ticket.created' && Object.values(next.tickets).some(t => t.id === p.ticketId || t.dedupeKey === p.dedupeKey)) continue
      if (p.type === 'ticket.accepted' && next.tickets[p.ticketId]?.status === 'accepted' && next.tickets[p.ticketId].contractorId === p.contractorId) continue
      if (p.type === 'ticket.closed' && next.tickets[p.ticketId]?.status === 'closed' && next.tickets[p.ticketId].closedReason === p.reason) continue
      if (p.type === 'ticket.reopened' && next.tickets[p.ticketId]?.status === 'open') continue
      const at = isoTime(clock.now())
      const e: EventEnvelope = { ...event, at, id: ids.next('event'), seq: ++next.seq }
      stored.push(e)
      const c = next.cases[caseId]
      if (p.type === 'case.opened') {
        if (p.caseId !== caseId || p.channel !== 'voice' || c) throw new Error('Unknown or duplicate demo case')
        const guestCaseDefaults = { source: 'guest' as const, notes: [], issueKeys: [] }
        next.cases[p.caseId] = {
          ...guestCaseDefaults, id: p.caseId, reservationId: p.reservationId, unitId: p.unitId, buildingId: p.buildingId, channel: p.channel,
          language: p.language, status: 'open', owner: { kind: 'agent' }, playbookId: null, category: null,
          facts: {}, factHistory: [], guestSummary: [], tone: 'calm', wantsHuman: false, transcript: [], media: [], selfHelp: [],
          ticketIds: [], questionIds: [], compensation: [], systemActions: [], verifications: [], signals: [],
          resolution: { reopenCount: 0 }, guestContactCount: 0, openedAt: at, lastGuestActivityAt: at, lastSeq: e.seq,
        }
        continue
      }
      // This fixture represents precisely one reservation and has no catch-all tenant or case.
      if (('caseId' in p && p.caseId !== caseId) || ('caseIds' in p && !p.caseIds.includes(caseId))) {
        throw new Error('Unknown demo case')
      }
      c.lastSeq = e.seq
      switch (p.type) {
        case 'guest.message_received':
          c.transcript.push({ id: p.messageId, from: 'guest', text: p.text, at, via: p.via, mediaIds: p.mediaIds })
          c.guestContactCount++
          c.lastGuestActivityAt = at
          break
        case 'staff.message_sent':
          c.transcript.push({ id: p.messageId, from: 'staff', text: p.text, at, mediaIds: [] })
          break
        case 'agent.message_sent':
          c.transcript.push({ id: p.messageId, from: 'agent', text: p.text, at, kind: p.kind, mediaIds: [] })
          c.lastAgentActivityAt = at
          break
        case 'self_help.attempted':
          c.selfHelp.push({ stepId: p.stepId, attempt: p.attempt, via: p.via, at })
          break
        case 'self_help.result': {
          const step = c.selfHelp.findLast(s => s.stepId === p.stepId)
          if (step) { step.worked = p.worked; step.observation = p.observation }
          break
        }
        case 'facts.asserted':
          for (const assertion of p.assertions) { c.facts[assertion.key] = assertion; c.factHistory.push(assertion) }
          if (p.guestSummary) c.guestSummary = p.guestSummary
          break
        case 'human.requested': c.wantsHuman = true; break
        case 'case.handed_over': c.status = 'handed_over'; c.handover = { reason: p.reason, summary: p.summary, at }; break
        case 'case.taken_over': c.owner = { kind: 'staff', staffId: p.staffId }; c.status = 'handed_over'; break
        case 'case.returned_to_agent': c.owner = { kind: 'agent' }; c.status = 'open'; delete c.handover; break
        case 'case.resolved': c.status = 'resolved'; c.resolution = { ...c.resolution, confirmedBy: p.confirmedBy, resolvedAt: at }; break
        case 'question.asked':
          next.questions[p.questionId] = { ...p, id: p.questionId, status: 'open', askedAt: at }
          c.questionIds.push(p.questionId)
          break
        case 'question.answered': {
          const q = next.questions[p.questionId]
          if (!q) throw new Error('Unknown demo question')
          q.status = 'answered'
          q.answer = { ...p, at }
          break
        }
        case 'ticket.created': {
          const t = next.tickets[p.ticketId] = { ...p, id: p.ticketId, status: 'open', declinedBy: [], channelMessageIds: [],
            reports: [], remindersSent: 0, changes: [], createdAt: at, updatedAt: at }
          c.ticketIds.push(t.id)
          const externalId = 'job-' + t.id
          mirror.set(t.id, { externalId, title: t.title, description: t.brief.problem.join('\n'), team: t.team, priority: t.priority,
            status: t.status, scopeLabel: t.scope.level, buildingId: t.scope.buildingId, unitId: 'unitId' in t.scope ? t.scope.unitId : undefined, dueBy: t.dueBy })
          tasks.push({ actor: system, causedBy: e.id, payload: { type: 'ticket.external_synced', system: ticketSystem.name,
            operation: 'create', ticketId: t.id, externalId } })
          break
        }
        case 'ticket.external_synced':
          next.tickets[p.ticketId].externalId = p.externalId
          break
        case 'ticket.accepted':
        case 'ticket.closed':
        case 'ticket.reopened': {
          const t = next.tickets[p.ticketId]
          const copy = mirror.get(p.ticketId)
          if (!t || !copy) throw new Error('Unknown demo ticket')
          t.status = p.type === 'ticket.accepted' ? 'accepted' : p.type === 'ticket.closed' ? 'closed' : 'open'
          t.updatedAt = at
          if (p.type === 'ticket.accepted') { t.contractorId = p.contractorId; t.acceptedAt = at }
          if (p.type === 'ticket.closed') { t.closedAt = at; t.closedReason = p.reason }
          if (p.type === 'ticket.reopened') { delete t.closedAt; delete t.closedReason; delete t.acceptedAt }
          mirror.set(t.id, { ...copy, status: t.status })
          tasks.push({ actor: system, causedBy: e.id, payload: { type: 'ticket.external_synced', system: ticketSystem.name,
            operation: p.type === 'ticket.closed' ? 'close' : 'update', ticketId: t.id, externalId: copy.externalId } })
          break
        }
      }
    }
    if (assistantActive(world) && !assistantActive(next)) speechWindow.abort()
    if (!assistantActive(world) && assistantActive(next)) speechWindow = new AbortController()
    world = next
    external = mirror
    ledger.push(...stored)
    return structuredClone(stored)
  }

  const engine: Pick<Engine, 'world' | 'submit' | 'eventsOfCase'> = {
    world: () => structuredClone(world),
    eventsOfCase: id => id === caseId ? structuredClone(ledger) : [],
    submit: async (input, when) => {
      if (when && !when(world)) return []
      const types = input.map(e => e.payload.type)
      const guestTurn = types.includes('guest.message_received') && !types.includes('case.handed_over')
      if (types.includes('case.returned_to_agent')) return append([...input, scriptedReply('returned')])
      if (assistantActive(world) && guestTurn) return append([...input, scriptedReply('followUp')])
      return append(input)
    },
  }

  const guest = { kind: 'guest', reservationId } as const
  const stepId = language === 'de' ? 'Wasserhahn vollständig schließen' : 'Close the tap fully'
  const seed = (payload: EventPayload): NewEvent => ({ actor: system, payload })
  append([
    seed({ type: 'case.opened', caseId, reservationId, unitId, buildingId, channel: 'voice', language }),
    { actor: guest, payload: { type: 'guest.message_received', caseId, messageId: ids.next('message'), via: 'voice', mediaIds: [],
      text: language === 'de' ? 'Der Wasserhahn im Bad tropft.' : 'The bathroom tap is dripping.' } },
    seed({ type: 'self_help.attempted', caseId, stepId, attempt: 1, via: 'chat' }),
    { actor: guest, payload: { type: 'self_help.result', caseId, stepId, worked: false, via: 'guest_report',
      observation: language === 'de' ? 'Er tropft weiter.' : 'The tap is still dripping.' } },
    scriptedReply('opening'),
  ])

  // Only exact, prewritten assistant copy crosses this boundary. Guest markers support interrupting playback.
  function speechView() {
    const allowed: readonly string[] = Object.values(script[language])
    const messages = world.cases[caseId].transcript.flatMap<{ id: string; from: 'guest' | 'assistant'; text: string }>(m => {
      if (m.from === 'guest') return [{ id: m.id, from: 'guest', text: '' }]
      if (m.from === 'agent' && allowed.includes(m.text)) return [{ id: m.id, from: 'assistant', text: m.text }]
      return []
    })
    return { messages, language, handledBy: assistantActive(world) ? 'assistant' as const : 'team' as const, signal: speechWindow.signal }
  }

  return { speechView, engine, directory, ids, clock, tokens, rateLimiter, redactor, caseId, reservationId, staffId, guestToken, staffSession, ticketSystem }
}

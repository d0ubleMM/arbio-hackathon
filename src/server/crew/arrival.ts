import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  isoTime,
  type AgentMessageSent,
  type CaseState,
  type ContractorId,
  type EventPayload,
  type HttpDeps,
  type MessageId,
  type NewEvent,
  type TicketId,
  type TicketState,
  type VisitArrival,
  type WorldState,
} from '@core/contracts'
import { scopeCovers } from '@core/ticket-desk'

const minutes = z.number().int().min(0).max(1440)
export const arrivalCommand = z.strictObject({
  requestId: z.uuid(),
  previousRevision: z.uuid().nullable(),
  plan: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('window'), earliest: minutes, latest: minutes.min(1) }),
      z.strictObject({ kind: z.literal('arrived') }),
      z.strictObject({ kind: z.literal('callback'), minutes: minutes.min(1) }),
    ])
    .refine((p) => p.kind !== 'window' || p.latest > p.earliest),
})
const system = { kind: 'system', component: 'visit-coordination' } as const
const event = (payload: EventPayload): NewEvent => ({ actor: system, payload })
const after = (now: Date, minutes: number) => isoTime(new Date(+now + minutes * 60_000))
type Guest = VisitArrival['guests'][number]
type Notice = NonNullable<AgentMessageSent['arrivalNotice']>
const working = (t: TicketState) =>
  ['dispatching', 'dispatched', 'accepted', 'scheduled', 'awaiting_follow_up'].includes(t.status) && !t.mergedInto

function guests(deps: HttpDeps, world: WorldState, ticket: TicketState) {
  if (!working(ticket) || !ticket.contractorId) return []
  const active = ticket.caseIds
    .map((id) => world.cases[id])
    .filter((c): c is CaseState => {
      if (!c || c.status === 'resolved' || c.channel !== 'whatsapp' || !scopeCovers(ticket.scope, c)) return false
      const stay = deps.directory.getReservation(c.reservationId)
      return (
        !!stay &&
        stay.guestId === c.guestId &&
        stay.unitId === c.unitId &&
        ['upcoming', 'in_house'].includes(stay.status) &&
        Date.parse(stay.checkOut) > +deps.clock.now()
      )
    })
  // One WhatsApp conversation per stay. Keep a previously notified case when two cases share a booking.
  const chosen = new Map<string, CaseState>()
  const prior = new Set(ticket.arrival?.guests.map((g) => g.caseId))
  for (const c of active.sort((a, b) => Number(prior.has(b.id)) - Number(prior.has(a.id)) || b.lastSeq - a.lastSeq)) {
    if (!chosen.has(c.reservationId)) chosen.set(c.reservationId, c)
  }
  return [...chosen.values()]
}
export function crewArrival(deps: HttpDeps, world: WorldState, t: TicketState) {
  const cases = guests(deps, world, t)
  if (!cases.length) return undefined
  const a = t.arrival
  if (!a || a.contractorId !== t.contractorId) return { revision: null }
  return {
    revision: a.revision,
    plan: a.plan,
    responses: a.guests
      .filter((g) => cases.some((c) => c.id === g.caseId))
      .map((g) => ({ answer: g.answer, constraint: g.constraint, followUpAt: g.followUpAt, overdue: !!g.overdue })),
  }
}
function local(deps: HttpDeps, c: CaseState, at: string) {
  const zone = deps.directory.getBuilding(c.buildingId)?.timezone ?? 'UTC'
  return new Intl.DateTimeFormat(c.language.startsWith('de') ? 'de-DE' : 'en-GB', {
    timeZone: zone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(at))
}
function notice(deps: HttpDeps, c: CaseState, tag: Notice, text: string) {
  return event({
    type: 'agent.message_sent',
    caseId: c.id,
    kind: 'status',
    messageId: deps.ids.next('message'),
    text,
    relatesTo: { ticketId: tag.ticketId },
    arrivalNotice: tag,
  })
}
function planText(deps: HttpDeps, c: CaseState, a: VisitArrival, revised: boolean) {
  const de = c.language.startsWith('de')
  const lead = de
    ? revised
      ? 'Die Einsatzzeit hat sich geändert.'
      : 'Unser Vor-Ort-Team hat deinen Auftrag übernommen.'
    : revised
      ? 'The timing of your visit has changed.'
      : 'Our on-site team has taken your job.'
  if (a.plan.kind === 'arrived')
    return de
      ? 'Unser Einsatzteam ist jetzt vor Ort. Wenn du etwas abstimmen möchtest, schreib uns hier.'
      : 'Our on-site team has arrived. Message us here if you need to coordinate.'
  if (a.plan.kind === 'callback') {
    const by = local(deps, c, a.plan.by)
    return (
      lead +
      (de
        ? ' Die Ankunftszeit steht noch nicht fest. Wir melden uns bis ' + by + ' wieder hier.'
        : ' We do not have an arrival time yet. We will update you here by ' + by + '.')
    )
  }
  const span = [a.plan.from, a.plan.to].map((at) => local(deps, c, at))
  return (
    lead +
    (de
      ? ' Das Team rechnet mit der Ankunft zwischen ' +
        span.join(' und ') +
        '. Passt dir das, oder musst du vorher los?'
      : ' We expect to arrive between ' + span.join(' and ') + '. Does that work, or do you need to leave earlier?')
  )
}
function withdraw(deps: HttpDeps, guest: Guest): NewEvent[] {
  return guest.questionId && deps.engine.world().questions[guest.questionId]?.status === 'open'
    ? [event({ type: 'question.withdrawn', questionId: guest.questionId, reason: 'no_longer_needed' })]
    : []
}
export async function reportArrival(
  deps: HttpDeps,
  id: TicketId,
  member: ContractorId,
  data: z.infer<typeof arrivalCommand>,
  session: () => boolean,
) {
  const world = deps.engine.world(),
    ticket = world.tickets[id]
  if (!ticket || ticket.contractorId !== member || !session()) return 'missing'
  const signature = createHash('sha256')
    .update(JSON.stringify([data.previousRevision, data.plan]))
    .digest('hex')
  const receipt = () => {
    for (const c of ticket.caseIds)
      for (const { payload: p } of deps.engine.eventsOfCase(c))
        if (
          p.type === 'ticket.updated' &&
          p.ticketId === id &&
          p.changes.arrival?.revision === data.requestId &&
          p.changes.arrival.contractorId === member
        )
          return p.changes.arrival.signature === signature ? 'ok' : 'conflict'
    return undefined
  }
  const previous = receipt()
  if (previous) return previous
  const cases = guests(deps, world, ticket)
  if (!cases.length || (ticket.arrival?.revision ?? null) !== data.previousRevision) return 'conflict'
  const now = deps.clock.now(),
    input = data.plan
  const plan: VisitArrival['plan'] =
    input.kind === 'window'
      ? { kind: 'window', from: after(now, input.earliest), to: after(now, input.latest) }
      : input.kind === 'callback'
        ? { kind: 'callback', by: after(now, input.minutes) }
        : { kind: 'arrived', at: isoTime(now) }
  const by = plan.kind === 'window' ? plan.to : plan.kind === 'callback' ? plan.by : plan.at
  if (
    cases.some((c) => {
      const stay = deps.directory.getReservation(c.reservationId)!
      return (
        Date.parse(by) > Date.parse(stay.checkOut) ||
        (plan.kind === 'window' &&
          ticket.needsAccess &&
          ticket.scope.level !== 'building' &&
          Date.parse(plan.from) < Date.parse(stay.checkIn))
      )
    })
  )
    return 'conflict'
  const arrival: VisitArrival = {
    revision: data.requestId,
    signature,
    plan,
    contractorId: member,
    guests: cases.map((c) => ({ caseId: c.id, answer: 'pending', followUpAt: by })),
  }
  const actor = { kind: 'contractor', contractorId: member } as const
  const events: NewEvent[] = (ticket.arrival?.guests ?? []).flatMap((g) => withdraw(deps, g))
  if (['dispatched', 'dispatching'].includes(ticket.status))
    events.push({
      actor,
      payload: { type: 'ticket.accepted', ticketId: id, contractorId: member, includesArrival: true },
    })
  events.push({
    actor,
    payload: {
      type: 'ticket.updated',
      ticketId: id,
      changes: { arrival },
      reason: 'Einsatzteam hat die Zeit für Ankunft oder Rückmeldung angegeben.',
    },
  })
  for (const c of cases)
    events.push(
      notice(
        deps,
        c,
        { ticketId: id, revision: arrival.revision, kind: plan.kind === 'window' ? 'plan' : 'info' },
        planText(deps, c, arrival, !!ticket.arrival),
      ),
    )
  const written = await deps.engine.submit(
    events,
    (w) =>
      session() &&
      w.tickets[id] === ticket &&
      cases.every((c) => w.cases[c.id] === c) &&
      guests(deps, w, ticket).length === cases.length,
    { atomic: true },
  )
  return written.length ? 'ok' : (receipt() ?? 'conflict')
}
export function currentArrivalNotice(deps: HttpDeps, caseId: string, tag: Notice) {
  const world = deps.engine.world(),
    t = world.tickets[tag.ticketId],
    a = t?.arrival
  if (
    !t ||
    !a ||
    a.revision !== tag.revision ||
    a.contractorId !== t.contractorId ||
    !guests(deps, world, t).some((c) => c.id === caseId)
  )
    return false
  const g = a.guests.find((g) => g.caseId === caseId)
  if (!g) return false
  if (a.plan.kind === 'arrived') return tag.kind === 'info'
  if (tag.kind === 'overdue') return !!g.overdue
  return !g.overdue && Date.parse(g.followUpAt) > +deps.clock.now() && (tag.kind !== 'plan' || g.answer === 'pending')
}
function followUpQuestion(deps: HttpDeps, c: CaseState, t: TicketState, g: Guest, reason: string) {
  const questionId = deps.ids.next('question')
  return {
    questionId,
    events: [
      ...withdraw(deps, g),
      event({
        type: 'question.asked',
        questionId,
        caseIds: [c.id],
        ticketId: t.id,
        kind: 'exception',
        subject: { kind: 'free' },
        team: 'guest_comms',
        urgency: 'now',
        text: reason,
        why: 'Die Gästekommunikation koordiniert die Rückmeldung mit dem zugewiesenen Einsatzteam.',
        scopeHint: { level: 'unit', unitId: c.unitId, buildingId: c.buildingId },
        bundleKey: 'visit/' + t.id + '/' + c.id + '/' + questionId,
      }),
    ],
  }
}
function updated(t: TicketState, a: VisitArrival, g: Guest, reason: string) {
  return event({
    type: 'ticket.updated',
    ticketId: t.id,
    changes: { arrival: { ...a, guests: a.guests.map((x) => (x.caseId === g.caseId ? g : x)) } },
    reason,
  })
}
const affirmation =
  /^(?:ja|yes|passt(?: mir)?|ja,? (?:das )?passt|that works(?: for me)?|works for me|sounds good|okay|ok)[.! ]*$/iu
const negative = /^(?:nein|no|nope|leider nein|passt nicht|das passt (?:mir )?nicht)[.! ]*$/iu
const availabilityWording =
  /^(?:(?:ich bin|wir sind) (?:dann )?(?:nicht da|unterwegs|außer haus)|(?:ich kann|wir können) (?:dann |zu dieser zeit )?nicht vor ort sein|(?:i|we) (?:can't|cannot|won't) be (?:there|home)|(?:früher|später) bitte|(?:earlier|later) please|das (?:zeitfenster|passt mir) (?:passt )?nicht)[.! ]*$/iu

// Crew only need the availability clause. Additional personal details stay in the case transcript.
function timeConstraint(text: string) {
  const time = '(?:[01]?\\d|2[0-3])(?:[.:][0-5]\\d)?(?:\\s*(?:Uhr|am|pm))?'
  const clause = new RegExp(
    '^(?:(?:ich|wir) (?:muss|müssen|kann|können|bin|sind) (?:um|bis|ab|erst ab|nur bis|vor|nach) ' +
      time +
      '(?: (?:los|gehen|weg|da|zu Hause|wieder da))?|(?:i|we) (?:have to leave|need to leave|can only stay|will be out) (?:at|by|until|after|before) ' +
      '(?:' +
      time +
      '|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve))(?![\\p{L}\\d:])',
    'iu',
  ).exec(text)
  return clause?.[0].trim() ? clause[0].trim() + '.' : undefined
}

/** Interpret timing only against the actual WhatsApp prompt that reached this conversation. */
export function looksLikeVisitReply(text: string) {
  return affirmation.test(text) || negative.test(text) || availabilityWording.test(text) || !!timeConstraint(text)
}

export async function arrivalReply(deps: HttpDeps, c: CaseState, tag: Notice, text: string, messageId: MessageId) {
  const yes = affirmation.test(text)
  const constraint = timeConstraint(text)
  const timing = Boolean(constraint) || availabilityWording.test(text)
  const change = timing || negative.test(text)
  if (!yes && !change) return false
  const world = deps.engine.world(),
    t = world.tickets[tag.ticketId],
    a = t?.arrival
  const g = a?.guests.find((g) => g.caseId === c.id)
  const de = c.language.startsWith('de')
  const answer = yes ? 'fits' : 'change'
  if (tag.kind !== 'plan' && (!timing || !a || a.plan.kind === 'arrived')) {
    if (!yes && !negative.test(text)) return false
    // A short reply to an update belongs to this visit even when another question is open.
    const followUp = de
      ? 'Was stimmt an der Einsatzmeldung für dich nicht? Schreib uns bitte kurz, was wir mit dem Team klären sollen.'
      : 'What is wrong with the visit update? Please tell us what you would like us to check with the team.'
    const stored = await deps.engine.submit(
      [
        {
          actor: { kind: 'guest', reservationId: c.reservationId },
          payload: {
            type: 'guest.message_received',
            caseId: c.id,
            messageId,
            text,
            via: 'chat',
            mediaIds: [],
            arrivalReply: tag.ticketId,
          },
        },
        ...(!yes ? [event({
          type: 'agent.message_sent', caseId: c.id, kind: 'info',
          messageId: deps.ids.next('message'), text: followUp,
        })] : []),
      ],
      (w) => w.cases[c.id] === c,
      { atomic: true },
    )
    if (!stored.length) throw Error('Concurrent timing acknowledgment')
    return true
  }
  if (
    !t ||
    !a ||
    !g ||
    a.revision !== tag.revision ||
    a.contractorId !== t.contractorId ||
    !guests(deps, world, t).some((cs) => cs.id === c.id) ||
    a.plan.kind === 'arrived' ||
    g.overdue ||
    Date.parse(g.followUpAt) <= +deps.clock.now()
  ) {
    const stale = de
      ? 'Danke für deine Rückmeldung. Diese Zeitangabe ist überholt. Bitte beziehe dich auf die neueste Nachricht oder sende ANRUF für das Team.'
      : 'Thanks for replying. That timing is out of date. Please refer to the latest message or send CALL to reach our team.'
    const events: NewEvent[] = [
      {
        actor: { kind: 'guest', reservationId: c.reservationId },
        payload: {
          type: 'guest.message_received',
          caseId: c.id,
          messageId,
          text,
          via: 'chat',
          mediaIds: [],
          arrivalReply: tag.ticketId,
        },
      },
      event({
        type: 'agent.message_sent',
        caseId: c.id,
        kind: 'info',
        messageId: deps.ids.next('message'),
        text: stale,
      }),
    ]
    if (!(await deps.engine.submit(events, (w) => w.cases[c.id] === c, { atomic: true })).length)
      throw Error('Concurrent timing reply')
    return true
  }
  const next: Guest = { ...g, answer }
  const events: NewEvent[] = [
    {
      actor: { kind: 'guest', reservationId: c.reservationId },
      payload: {
        type: 'guest.message_received',
        caseId: c.id,
        messageId,
        text,
        via: 'chat',
        mediaIds: [],
        arrivalReply: t.id,
      },
    },
  ]
  if (answer === 'fits') {
    events.push(...withdraw(deps, g))
    delete next.questionId
    delete next.constraint
    next.followUpAt = a.plan.kind === 'window' ? a.plan.to : a.plan.by
  }
  let reply = de
    ? 'Danke, das Team weiß, dass dir die Ankunftszeit passt. Änderungen teilen wir dir hier mit.'
    : 'Thanks, the team knows this arrival time works for you. We will let you know here if it changes.'
  if (answer === 'change') {
    next.constraint = constraint ?? (de ? 'Gast bittet um eine andere Zeit.' : 'Guest needs a different time.')
    next.followUpAt = after(
      deps.clock.now(),
      Math.max(0, Math.min(15, (Date.parse(g.followUpAt) - +deps.clock.now()) / 60000)),
    )
    const by = local(deps, c, next.followUpAt)
    const q = followUpQuestion(
      deps,
      c,
      t,
      g,
      'Bitte den Zeitwunsch mit dem Einsatzteam klären und dem Gast bis ' + by + ' antworten. Gast: ' + next.constraint,
    )
    next.questionId = q.questionId
    events.push(...q.events)
    reply = de
      ? 'Danke für den Hinweis. Unser Gästeservice klärt deinen Zeitwunsch mit dem Einsatzteam und meldet sich hier bis ' +
        by +
        '.'
      : 'Thanks for letting us know. Guest services will check your availability with the on-site team and update you here by ' +
        by +
        '.'
  }
  events.push(
    updated(
      t,
      a,
      next,
      answer === 'fits'
        ? 'Gast bestätigt die Ankunftszeit.'
        : 'Gast bittet um eine andere Ankunftszeit: ' + next.constraint,
    ),
    notice(deps, c, { ...tag, kind: 'reply' }, reply),
  )
  if (!(await deps.engine.submit(events, (w) => w.tickets[t.id] === t && w.cases[c.id] === c, { atomic: true })).length)
    throw Error('Concurrent timing reply')
  return true
}
export async function checkArrivalDeadlines(deps: HttpDeps) {
  for (const id of Object.keys(deps.engine.world().tickets) as TicketId[]) {
    for (const initial of deps.engine.world().tickets[id]?.arrival?.guests ?? []) {
      const w = deps.engine.world(),
        t = w.tickets[id],
        a = t?.arrival,
        g = a?.guests.find((g) => g.caseId === initial.caseId)
      if (!t || !a || a.plan.kind === 'arrived' || !g || g.overdue || Date.parse(g.followUpAt) > +deps.clock.now())
        continue
      const c = guests(deps, w, t).find((c) => c.id === g.caseId)
      if (!c) continue
      const q = followUpQuestion(
        deps,
        c,
        t,
        g,
        'Rückmeldung fällig. Bitte jetzt beim Einsatzteam nachfragen und den Gast persönlich informieren.' +
          (g.constraint ? ' Zeitwunsch: ' + g.constraint : ''),
      )
      const text = c.language.startsWith('de')
        ? 'Wir haben noch keine neue Bestätigung vom Einsatzteam. Unser Gästeservice ist informiert und klärt den Stand für dich.'
        : 'We have no further confirmation from the on-site team yet. Guest services has been alerted and will check for you.'
      await deps.engine.submit(
        [
          ...q.events,
          updated(
            t,
            a,
            { ...g, overdue: true, questionId: q.questionId },
            'Gästerückmeldung überfällig. Gästeservice informiert.',
          ),
          notice(deps, c, { ticketId: id, revision: a.revision, kind: 'overdue' }, text),
        ],
        (state) => state.tickets[id] === t && state.cases[c.id] === c,
        { atomic: true },
      )
    }
  }
}

/** Persist an actionable staff task before acknowledging an undelivered guest update in the outbox. */
export async function reviewVisitDelivery(deps: HttpDeps, caseId: CaseState['id'], tag: Notice, reference: string) {
  const w = deps.engine.world(),
    t = w.tickets[tag.ticketId],
    a = t?.arrival,
    c = w.cases[caseId]
  const g = a?.guests.find((g) => g.caseId === caseId)
  if (
    !c ||
    !a ||
    !g ||
    !t ||
    a.revision !== tag.revision ||
    a.contractorId !== t.contractorId ||
    !guests(deps, w, t).some((guest) => guest.id === caseId)
  )
    return true
  const key = 'visit-delivery/' + reference
  if (Object.values(w.questions).some((q) => q.bundleKey === key)) return true
  const text =
    'Zustellung der WhatsApp-Einsatzmeldung ungeklärt. Bitte den Zustellstatus prüfen und den Gast bei Bedarf über den Buchungskanal erreichen.' +
    (g.constraint ? ' Zeitwunsch: ' + g.constraint : '')
  const q = followUpQuestion(deps, c, t, g, text)
  const events = q.events.map((e) =>
    e.payload.type === 'question.asked' ? { ...e, payload: { ...e.payload, bundleKey: key } } : e,
  )
  const written = await deps.engine.submit(
    [...events, updated(t, a, { ...g, questionId: q.questionId }, 'WhatsApp-Zustellung muss geprüft werden.')],
    (state) => state.tickets[t.id] === t && state.cases[c.id] === c,
    { atomic: true },
  )
  return written.length > 0
}

import { createHash } from 'node:crypto'
import { asId, type CaseId, type CaseState, type HttpDeps, type QuestionId, type WorldState } from '@core/contracts'
import { guestOwnsCase } from '@core/guest-access'
import { DESK_PLAYBOOK, scopeCovers } from '@core/ticket-desk'
import { legId } from './provider'

function intakeTicket(world: WorldState, c: CaseState) {
  const matches = c.ticketIds
    .map((id) => world.tickets[id])
    .filter((t) =>
      t &&
      t.derivedFrom.playbookId === DESK_PLAYBOOK &&
      t.derivedFrom.workRuleId === 'whatsapp_intake' &&
      t.caseIds.length === 1 && t.caseIds[0] === c.id &&
      t.scope.level === 'reservation' && scopeCovers(t.scope, c) &&
      !t.mergedInto && !['closed', 'declined', 'done_unconfirmed'].includes(t.status),
    )
  return matches.length === 1 ? matches[0].id : undefined
}

/** The persisted staff question is also the receipt, including after it is answered or withdrawn. */
export async function fileMissedWhatsAppCall(
  deps: Pick<HttpDeps, 'engine' | 'directory' | 'clock'>,
  { caseId, guestLeg }: { caseId: CaseId; guestLeg: string },
  isCurrent: () => boolean,
): Promise<'done' | 'obsolete' | 'retry'> {
  if (!legId.safeParse(guestLeg).success) return 'obsolete'
  const key = createHash('sha256').update(caseId + '/' + guestLeg.toLowerCase()).digest('hex')
  const questionId = asId<QuestionId>('wa-missed-' + key)
  function current(world: WorldState) {
    const c = world.cases[caseId]
    const stay = c && deps.directory.getReservation(c.reservationId)
    if (
      !c || c.channel !== 'whatsapp' || c.status === 'resolved' ||
      !stay || !guestOwnsCase(c, stay) || !['in_house', 'upcoming'].includes(stay.status) ||
      !(Date.parse(stay.checkOut) > +deps.clock.now()) ||
      stay.unitId !== c.unitId || deps.directory.getUnit(c.unitId)?.buildingId !== c.buildingId ||
      !isCurrent()
    ) return
    return c
  }
  const world = deps.engine.world()
  if (world.questions[questionId]) return 'done'
  const c = current(world)
  if (!c) return 'obsolete'
  const ticketId = intakeTicket(world, c)
  const de = c.language.startsWith('de')
  await deps.engine.submit([{
    actor: { kind: 'system', component: 'whatsapp-calling' },
    payload: {
      type: 'question.asked',
      questionId,
      caseIds: [caseId],
      ...(ticketId ? { ticketId } : {}),
      team: 'guest_comms',
      urgency: 'now',
      kind: 'exception',
      subject: { kind: 'free' },
      text: de
        ? 'WhatsApp-Anruf verpasst. Was braucht der Gast laut Chat noch vom Serviceteam?'
        : 'Missed WhatsApp call. What help does the guest still need in this chat?',
      why: de
        ? 'Für diesen Anruf liegt keine bestätigte Verbindung zum Serviceteam vor. Bitte prüfe den bisherigen Verlauf.'
        : 'The call has no confirmed connection to the service team. Please review the conversation.',
      scopeHint: { level: 'unit', unitId: c.unitId, buildingId: c.buildingId },
      bundleKey: 'whatsapp-missed-call/' + key,
    },
  }], (latest) => {
    const live = current(latest)
    return !!live && !latest.questions[questionId] &&
      live.reservationId === c.reservationId && live.guestId === c.guestId &&
      live.unitId === c.unitId && live.buildingId === c.buildingId &&
      intakeTicket(latest, live) === ticketId
  }, { atomic: true })
  const latest = deps.engine.world()
  if (latest.questions[questionId]) return 'done'
  return current(latest) ? 'retry' : 'obsolete'
}

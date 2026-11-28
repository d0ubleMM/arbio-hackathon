import { asId } from '@core/contracts'
import type { CaseId, MessageId, PlanId, PolicyVerdict, TicketId } from '@core/contracts'
import { AGENT, KOWALCZYK, RECONCILER, S01, Story, at, boilerBrief, guestActor } from './test-support'

/**
 * S01, "The heating stops on a cold Saturday", as a sequence of events. Each stage returns the story so far,
 * so tests can look at the guest view after any of them. Times are UTC (Berlin is UTC+1).
 */

export type S01Stage = 'opened' | 'plan' | 'dispatched' | 'scheduled' | 'check' | 'resolved'

export const S01_STAGES: S01Stage[] = ['opened', 'plan', 'dispatched', 'scheduled', 'check', 'resolved']

export const S01_TICKET_TITLE =
  'DRINGEND: keine Heizung mit kleinem Kind, kranker Person oder unter 17 °C – eigene Heizung der Wohnung heute prüfen und instand setzen'
export const S01_GUEST_LABEL = 'We send a heating technician as a priority'
export const S01_WINDOW = { from: at('2026-11-28T15:00:00.000Z'), to: at('2026-11-28T17:00:00.000Z') }
export const S01_TICKET_CHANGE_REASON = 'Weekend emergency slot at 16:00 taken; call-out surcharge approved by Property Management'

const ALLOW: PolicyVerdict = { outcome: 'allow', ruleIds: ['agent.propose_plan'], reasons: ['Plan rests on facts the guest will confirm'] }

export interface S01Ids {
  caseId: CaseId
  ticketId: TicketId
  planId: PlanId
}

function opened(story: Story): S01Ids {
  const caseId = story.openCase(S01, '2026-11-28T09:00:00.000Z')
  return { caseId, ticketId: story.ids.next('ticket'), planId: story.ids.next('plan') }
}

function plan(story: Story, ids: S01Ids): void {
  story.add(
    '2026-11-28T09:01:00.000Z',
    { type: 'case.classified', caseId: ids.caseId, playbookId: 'heating', category: 'heating', confidence: 0.94, model: { provider: 'mock', model: 'rules' } },
    { kind: 'agent', component: 'perception' },
  )
  const fact = (key: string, value: string | boolean) => ({ key, value, provenance: 'inferred' as const, confidence: 0.9, at: at('2026-11-28T09:01:00.000Z') })
  story.add('2026-11-28T09:01:00.000Z', {
    type: 'facts.asserted',
    caseId: ids.caseId,
    source: 'perception',
    assertions: [
      fact('heating.status', 'all_cold'),
      fact('heating.restored', false),
      fact('heating.boiler_display', 'error_code'),
      fact('heating.error_code', 'F.28'),
      fact('household.small_child', true),
      fact('heating.reset_tried_today', true),
      { key: 'heating.scope', value: 'unit', provenance: 'system', at: at('2026-11-28T09:01:00.000Z') },
    ],
    guestSummary: ['No heating and no hot water since the night; the boiler shows F.28 again after one reset.', 'Your son is 2 years old and it is 15 °C.'],
    tone: 'frustrated',
  })
  story.add(
    '2026-11-28T09:02:00.000Z',
    {
      type: 'decision.recorded',
      caseId: ids.caseId,
      decisionId: story.ids.next('decision'),
      allowed: [{ type: 'propose_plan' }, { type: 'offer_human' }],
      chosen: { type: 'propose_plan' },
      confidence: 0.88,
      rationale: 'Toddler in a cold flat and the reset failed twice: propose the urgent repair now',
      model: { provider: 'mock', model: 'rules' },
      policy: ALLOW,
      executed: true,
    },
    AGENT,
  )
  story.add(
    '2026-11-28T09:02:00.000Z',
    {
      type: 'plan.proposed',
      caseId: ids.caseId,
      planId: ids.planId,
      version: 1,
      understanding: ['The heating and hot water are off; the boiler shows F.28 again after a reset.', 'Your son is 2 years old.'],
      steps: [{ id: 'step_repair', label: S01_GUEST_LABEL, kind: 'dispatch', workRuleId: 'repair_boiler_urgent' }],
      asks: [
        {
          id: 'presence',
          kind: 'presence_window',
          question: 'Is someone at home this afternoon?',
          options: [
            { id: 'home', label: 'Yes, we are at home' },
            { id: 'enter', label: 'No, the technician may come in' },
          ],
        },
      ],
      basedOnFacts: ['heating.status', 'heating.error_code', 'household.small_child'],
      findingMediaIds: [],
    },
    AGENT,
  )
}

function dispatched(story: Story, ids: S01Ids): void {
  story.add('2026-11-28T09:10:00.000Z', { type: 'plan.confirmed', caseId: ids.caseId, planId: ids.planId, version: 1, answers: { presence: 'home' } }, guestActor(S01))
  story.add(
    '2026-11-28T09:11:00.000Z',
    {
      type: 'ticket.created',
      ticketId: ids.ticketId,
      caseIds: [ids.caseId],
      scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
      team: 'maintenance',
      skill: 'heating',
      category: 'heating',
      title: S01_TICKET_TITLE,
      guestLabel: S01_GUEST_LABEL,
      priority: 'emergency',
      dueBy: at('2026-11-28T15:00:00.000Z'),
      needsAccess: true,
      brief: boilerBrief(),
      derivedFrom: { playbookId: 'heating', playbookVersion: 2, workRuleId: 'repair_boiler_urgent' },
      dedupeKey: `unit:${S01.unitId}|heating|repair_boiler_urgent`,
    },
    RECONCILER,
  )
  const effectId = story.ids.next('effect')
  story.add('2026-11-28T09:12:00.000Z', { type: 'ticket.dispatch_requested', ticketId: ids.ticketId, contractorId: KOWALCZYK, effectId }, RECONCILER)
  story.add('2026-11-28T09:12:00.000Z', { type: 'ticket.dispatched', ticketId: ids.ticketId, contractorId: KOWALCZYK, channelMessageId: 'wamid-1' }, { kind: 'agent', component: 'effects' })
}

function scheduled(story: Story, ids: S01Ids): void {
  const contractor = { kind: 'contractor', contractorId: KOWALCZYK } as const
  story.add('2026-11-28T10:40:00.000Z', { type: 'ticket.accepted', ticketId: ids.ticketId, contractorId: KOWALCZYK }, contractor)
  story.add('2026-11-28T10:41:00.000Z', { type: 'ticket.scheduled', ticketId: ids.ticketId, window: S01_WINDOW, source: 'contractor' }, contractor)
  story.add('2026-11-28T10:41:00.000Z', { type: 'ticket.updated', ticketId: ids.ticketId, changes: { brief: boilerBrief(S01_WINDOW) }, reason: S01_TICKET_CHANGE_REASON }, RECONCILER)
}

function check(story: Story, ids: S01Ids): void {
  story.add(
    '2026-11-28T15:45:00.000Z',
    {
      type: 'ticket.work_reported',
      ticketId: ids.ticketId,
      contractorId: KOWALCZYK,
      outcome: 'done',
      details: { cause: 'Zündelektrode defekt', workDone: 'Zündelektrode getauscht, Therme läuft', costEstimate: { amountMinor: 18000, currency: 'EUR' } },
      sourceMessageId: asId<MessageId>('contractor_message_1'),
      confidence: 0.9,
    },
    { kind: 'contractor', contractorId: KOWALCZYK },
  )
  story.add('2026-11-28T15:46:00.000Z', { type: 'resolution.check_sent', caseId: ids.caseId, ticketIds: [ids.ticketId] }, AGENT)
  story.add(
    '2026-11-28T15:46:00.000Z',
    { type: 'agent.message_sent', caseId: ids.caseId, messageId: story.ids.next('message'), kind: 'check', text: 'The technician says the boiler works again. Are the radiators warm?' },
    AGENT,
  )
}

function resolved(story: Story, ids: S01Ids): void {
  story.add('2026-11-28T16:10:00.000Z', { type: 'resolution.reported', caseId: ids.caseId, worked: true }, guestActor(S01))
  story.add('2026-11-28T16:11:00.000Z', { type: 'ticket.closed', ticketId: ids.ticketId, reason: 'guest_confirmed' }, RECONCILER)
  story.add('2026-11-28T16:11:00.000Z', { type: 'case.resolved', caseId: ids.caseId, confirmedBy: 'guest' }, AGENT)
}

const BUILDERS: Record<Exclude<S01Stage, 'opened'>, (story: Story, ids: S01Ids) => void> = { plan, dispatched, scheduled, check, resolved }

/** The S01 story up to and including the given stage. */
export function s01Until(stage: S01Stage, story: Story = new Story()): { story: Story; ids: S01Ids } {
  const ids = opened(story)
  for (const next of S01_STAGES.slice(1, S01_STAGES.indexOf(stage) + 1)) {
    if (next !== 'opened') BUILDERS[next](story, ids)
  }
  return { story, ids }
}

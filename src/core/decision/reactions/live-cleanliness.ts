import { asId } from '@core/contracts'
import type { CaseState, CoreDeps, EventPayload, LiveSessionCompleted, NewEvent, TicketId, TicketState, WorldState } from '@core/contracts'
import { scopeFor } from '../../reconciler/keys'
import { LIVE_CLEANING_RULE, liveCleaningJob, ownCleaningWork } from '../../live-cleanliness'
import { fieldWorkComplete } from '../../ticket-desk'
import { pendingAsk } from '../../visibility/guest-asks'
import { viewOf } from '../case-view'
import { checkResolution } from '../execute-guest'
import { agentMaySpeak, LIVE_ACTOR, guestMessage } from './context'

type Comparison = NonNullable<LiveSessionCompleted['cleanlinessComparison']>

function relevantCleaning(c: CaseState, t: TicketState, comparison: Comparison, key: string): boolean {
  if (!ownCleaningWork(c, t) || t.team !== 'cleaning' || !t.needsAccess) return false
  if (t.id === comparison.sourceTicketId || (liveCleaningJob(t) && t.dedupeKey === key)) return true
  if (!comparison.referenceMediaId) return false
  return t.brief.evidence.some(item => item.mediaId === comparison.referenceMediaId)
}

const findingText = (text: string | undefined): string => (text ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()

/** A later comparison can gain or lose a crew reference. Reuse an open job only if
 * both its reported location and its actual finding still identify the same spot. */
function sameFindingAcrossSources(c: CaseState, ticket: TicketState, sourceId: string | undefined, area: string | undefined, observation: string): boolean {
  if (!area || !observation || !ownCleaningWork(c, ticket) || !liveCleaningJob(ticket) || ticket.team !== 'cleaning' || !ticket.needsAccess ||
      ticket.status === 'closed' || ticket.status === 'done_unconfirmed') return false
  const [kind, recordedCase, recordedSource] = ticket.dedupeKey.split('|')
  if (kind !== 'live-cleaning' || recordedCase !== encodeURIComponent(c.id) || recordedSource === undefined ||
      Boolean(recordedSource) === Boolean(sourceId)) return false
  return findingText(ticket.brief.problem[0]) === findingText(area) &&
    findingText(ticket.brief.problem[1]) === findingText(observation)
}

export function cleaningOutcome(world: WorldState, p: LiveSessionCompleted, deps: CoreDeps): NewEvent[] {
  const emit = (payloads: EventPayload[]): NewEvent[] => payloads.map(payload => ({ actor: LIVE_ACTOR, payload }))
  const comparison = p.cleanlinessComparison
  const c = world.cases[p.caseId]
  if (!c || !comparison || c.liveSession?.sessionId !== p.sessionId || !agentMaySpeak(c)) return []
  const german = c.language.startsWith('de')
  const note = (de: string, en: string, kind: 'question' | 'status' = 'question') =>
    guestMessage(deps, c, kind, german ? de : en, { mediaPurpose: 'cleanliness' })
  const source = comparison.sourceTicketId ? world.tickets[asId<TicketId>(comparison.sourceTicketId)] : undefined
  const area = comparison.verdict === 'dirty' ? comparison.room || comparison.currentDirt?.area : comparison.currentDirt?.area || comparison.room
  const place = area?.trim().toLowerCase() || comparison.referenceMediaId || ''
  const key = `live-cleaning|${encodeURIComponent(c.id)}|${encodeURIComponent(comparison.sourceTicketId ?? '')}|${encodeURIComponent(place)}`
  const tickets = c.ticketIds.map(id => world.tickets[id]).filter(t => !!t)
  const matching = tickets.filter(t => relevantCleaning(c, t, comparison, key))
  const relevant = source ?? matching.findLast(t => t.status === 'done_unconfirmed')
  const done = relevant?.status === 'done_unconfirmed' && relevant.reports.some(r => r.outcome === 'done')
  const lastDone = relevant?.reports.filter(r => r.outcome === 'done').at(-1)?.at
  // A session already in progress at the time of the work report cannot establish a new visit was unsuccessful.
  if (done && (!lastDone || !c.liveSession.startedAt || c.liveSession.startedAt < lastDone)) return []
  const dirty = comparison.verdict === 'dirty' || !!comparison.currentDirt
  if (dirty && place) {
    const observation = comparison.currentDirt?.observation || comparison.observation
    const active = matching.find(t => t.status !== 'closed' && t.status !== 'done_unconfirmed') ??
      tickets.find(t => sameFindingAcrossSources(c, t, comparison.sourceTicketId, area, observation))
    if (active) return emit([note('Für die gezeigte Stelle ist die Reinigung bereits beauftragt.', 'There is already a cleaning request for the spot you showed.', 'status')])
    const scope = scopeFor('reservation', c)
    const ticketId = deps.ids.next('ticket')
    const job: EventPayload = {
      type: 'ticket.created', ticketId, caseIds: [c.id], scope, team: 'cleaning', skill: 'cleaning', category: 'cleanliness',
      title: german ? 'Gezeigte Stelle nachreinigen' : 'Clean the spot shown by the guest',
      guestLabel: german ? 'Reinigung der gezeigten Stelle' : 'Cleaning the spot you showed',
      priority: 'normal', needsAccess: true,
      derivedFrom: { playbookId: 'cleanliness', playbookVersion: 1, workRuleId: LIVE_CLEANING_RULE }, dedupeKey: key,
      brief: { problem: [area, observation].filter((x): x is string => !!x), tried: [], equipment: [], missingEquipment: [],
        evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
    }
    return emit([job, note('Danke fürs Zeigen. Ich habe für diese Stelle einen Reinigungsauftrag angelegt. Das Team stimmt den Besuch mit dir ab.',
      'Thank you for showing me. I’ve opened a cleaning request for that spot. The team will arrange the visit with you.', 'status')])
  }
  if (comparison.verdict === 'unclear') {
    const next = comparison.nextView || (german ? 'Kannst du die betroffene Stelle aus der Nähe bei gutem Licht zeigen?' : 'Could you show the affected spot closer up with good light?')
    return emit([note('Der Ausschnitt reicht für einen Vergleich noch nicht aus. ' + next, 'I can’t compare that view reliably yet. ' + next)])
  }
  const response = note('Danke fürs Zeigen. Im gezeigten Bereich sehe ich keine Verschmutzung. Meintest du eine andere Stelle?',
    'Thank you for showing me. I can’t see any dirt in that area. Was there another spot you meant?')
  if (!done || !fieldWorkComplete(world, c)) return emit([response])
  const view = viewOf(world, c.id, deps)
  if (!view) return []
  const context = { world, language: c.language, playbook: view.playbook ?? undefined, rules: deps.policyRules }
  const ask = pendingAsk(c, context)
  if (ask && ['verification', 'plan', 'compensation', 'human_offer', 'self_help_result'].includes(ask.kind)) return []
  const finding = note('Danke fürs Zeigen. Der Bereich wirkt jetzt sauber.', 'Thank you for showing me. The area looks clean now.', 'status')
  return [...emit([finding]), ...checkResolution(view)]
}

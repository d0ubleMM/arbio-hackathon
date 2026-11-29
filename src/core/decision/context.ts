import { isConversationTurn } from '../guest-turns'
import type { AllowedAction, CaseId, CoreDeps, DecisionContext, FactValue, Redactor, TranscriptEntry, WorldState } from '@core/contracts'
import { viewOf } from './case-view'
import { effectiveFacts, isKnownValue } from './facts'
import { allowedActions } from './menu'

const TRANSCRIPT_WINDOW = 8

function speaker(from: TranscriptEntry['from']): DecisionContext['recentTranscript'][number]['from'] {
  // The company's earlier automatic replies spoke for the company, like the agent does now.
  return from === 'automation' ? 'agent' : from
}

/** Fact values can hold the guest's own words: they pass the redactor like the transcript. */
function redactValue(value: FactValue, redact: (text: string) => string): FactValue {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(item => redact(item))
  return value
}

/** What the decision model sees: no personal data, no secrets, only the last few messages. */
export function buildContext(
  world: WorldState,
  caseId: CaseId,
  deps: CoreDeps,
  redactor: Redactor,
  menu?: AllowedAction[],
): DecisionContext {
  const view = viewOf(world, caseId, deps)
  if (view === undefined) throw new Error(`buildContext: unknown case ${caseId}`)
  const c = view.case
  const redact = redactor.forReservation(c.reservationId)
  const playbook = view.playbook
  const facts = effectiveFacts(view)
  const staffReturnNote = c.activeStaffReturnNoteId === undefined ? undefined
    : c.notes.find((note) => note.kind === 'staff_return' && note.refId === c.activeStaffReturnNoteId)
  const missing =
    playbook === null
      ? []
      : [...deps.playbook.missingFacts(playbook, facts, 'self_help'), ...deps.playbook.missingFacts(playbook, facts, 'plan')].map(spec => spec.key)
  const redactStaffNote = staffReturnNote && (redactor.forReservations?.(deps.directory.listReservations().map(({ id }) => id)) ?? redact)
  return {
    caseId,
    language: c.language,
    status: c.status,
    playbook:
      playbook === null ? null : { id: playbook.id, category: playbook.category, title: playbook.title.en, description: playbook.description },
    facts: Object.values(facts)
      .filter(assertion => isKnownValue(assertion.value))
      .map(assertion => ({ key: assertion.key, value: redactValue(assertion.value, redact), provenance: assertion.provenance })),
    missingFacts: [...new Set(missing)],
    signals: [...new Set(c.signals.map(signal => signal.kind))],
    recentTranscript: c.transcript.filter(isConversationTurn).slice(-TRANSCRIPT_WINDOW).map(entry => ({ from: speaker(entry.from), text: redact(entry.text), at: entry.at })),
    ...(staffReturnNote && redactStaffNote ? { staffReturnNote: redactStaffNote(staffReturnNote.text) } : {}),
    allowed: menu ?? allowedActions(world, caseId, deps),
  }
}

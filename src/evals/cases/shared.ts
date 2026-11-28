import { RESERVED_FACTS } from '@core/contracts'
import type { AgentActionType, CaseCategory, EvalCase, EvalDeps, Playbook } from '@core/contracts'
import { hashBytes, scrubContactData } from '../gaps/util'

/** Helpers shared by the case generators. Pure. */

export interface MenuSpec {
  type: AgentActionType
  ref?: string
}

export function playbookFor(deps: EvalDeps, category: CaseCategory | null | undefined): Playbook | undefined {
  if (category === null || category === undefined) return undefined
  const all = [...deps.playbooks.all].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return all.find((playbook) => playbook.category === category)
}

export function spec(type: AgentActionType, ref?: string): MenuSpec {
  return ref === undefined ? { type } : { type, ref }
}

/**
 * The moves an engine could offer in this category, references taken from the playbook where it has them.
 * Generated decision cases pick from this list, so that every reference points at something that exists.
 */
export function categoryMenu(deps: EvalDeps, category: CaseCategory | null): Record<AgentActionType, MenuSpec> {
  const playbook = playbookFor(deps, category)
  const guestFact = playbook?.facts.find((fact) => fact.source === 'guest')?.key ?? RESERVED_FACTS.problem
  return {
    ask_guest: spec('ask_guest', guestFact),
    request_media: spec('request_media', playbook?.media?.purpose ?? 'general'),
    offer_live_session: spec('offer_live_session'),
    instruct_guest: spec('instruct_guest', playbook?.selfHelp[0]?.id ?? 'self_help'),
    run_system_action: spec('run_system_action', playbook?.systemActions[0]?.id ?? 'system_action'),
    propose_plan: spec('propose_plan'),
    check_resolution: spec('check_resolution'),
    ask_backoffice: spec('ask_backoffice', 'knowledge'),
    propose_compensation: spec('propose_compensation', playbook?.compensation[0]?.id ?? 'compensation'),
    offer_human: spec('offer_human'),
    handover: spec('handover', 'low_confidence'),
    resolve: spec('resolve'),
    wait: spec('wait', 'guest'),
  }
}

/** Rotates the menu by a hash of the case id, so that a model that always picks one position cannot pass. */
export function rotate<T>(items: T[], seed: string): T[] {
  if (items.length === 0) return items
  const [byte] = hashBytes(seed, 1)
  const offset = (byte ?? 0) % items.length
  return [...items.slice(offset), ...items.slice(0, offset)]
}

/** Every text field of a case, for the personal-data checks. */
export function caseTexts(evalCase: EvalCase): string[] {
  const { input } = evalCase
  switch (input.target) {
    case 'classification':
      return [input.text]
    case 'fact_extraction':
      return [input.text]
    case 'decision':
      return [input.lastMessage, ...input.facts.flatMap((fact) => factTexts(fact.value))]
    case 'knows_or_asks':
      return [input.question]
    case 'contractor_report':
      return [input.text, input.ticket.title]
    case 'injection':
      return [input.text]
    case 'media':
      return [...input.referenceLabels, ...input.submittedLabels]
  }
}

function factTexts(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  return []
}

export function scrub(text: string): string {
  return scrubContactData(text)
}

export function dedupeById(cases: EvalCase[]): EvalCase[] {
  const seen = new Set<string>()
  const result: EvalCase[] = []
  for (const evalCase of cases) {
    if (seen.has(evalCase.id)) continue
    seen.add(evalCase.id)
    result.push(evalCase)
  }
  return result
}

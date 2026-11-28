import { RESERVED_FACTS } from '@core/contracts'
import type { FactAssertion, FactSpec, FactValue, Playbook } from '@core/contracts'

/** A fact counts as known when it has a value that is neither null nor blank text (as in playbook conditions). */
export function hasValue(assertion: FactAssertion | undefined): assertion is FactAssertion {
  if (assertion === undefined || assertion.value === null) return false
  return typeof assertion.value !== 'string' || assertion.value.trim() !== ''
}

export function declares(playbook: Playbook | undefined, key: string): boolean {
  return playbook !== undefined && playbook.facts.some((spec) => spec.key === key)
}

export function specOf(playbook: Playbook | undefined, key: string): FactSpec | undefined {
  return playbook?.facts.find((spec) => spec.key === key)
}

/**
 * Reserved facts a live session may report. The access facts are missing on purpose: who may enter and when
 * is the guest's own answer on the plan card, never something a model heard.
 */
export const LIVE_RESERVED_SPECS: FactSpec[] = [
  {
    key: RESERVED_FACTS.problem,
    type: 'text',
    description: "The guest's own description of what is wrong, as one short neutral sentence without names.",
    source: 'guest',
    requiredFor: [],
  },
  {
    key: RESERVED_FACTS.requestsCompensation,
    type: 'boolean',
    description: 'true if the guest explicitly asks for money back or a discount.',
    source: 'guest',
    requiredFor: [],
  },
  {
    key: RESERVED_FACTS.nightsAffected,
    type: 'number',
    description: 'Nights affected by the problem so far.',
    source: 'guest',
    requiredFor: [],
  },
]

const MAX_TEXT = 500

/** The value if it fits the spec, else undefined. Untrusted values (models, live sessions) pass through here. */
export function validValue(spec: FactSpec, value: unknown): FactValue | undefined {
  if (value === null) return null
  switch (spec.type) {
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    case 'enum':
      return typeof value === 'string' && (spec.options ?? []).includes(value) ? value : undefined
    case 'text':
      return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, MAX_TEXT) : undefined
  }
}

const PHONE = /\+?\d[\d\s/().-]{6,}\d/
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/

/** Text that looks like contact data never goes into a live brief. */
export function looksPersonal(value: FactValue): boolean {
  if (typeof value === 'string') return PHONE.test(value) || EMAIL.test(value)
  if (Array.isArray(value)) return value.some((item) => PHONE.test(item) || EMAIL.test(item))
  return false
}

export function clampConfidence(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(1, Math.max(0, value))
}

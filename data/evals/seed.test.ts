import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  CASE_CATEGORIES,
  RESERVED_FACTS,
  type AgentActionType,
  type CaseCategory,
  type EvalCase,
  type FactSpec,
  type FactValue,
  type HandoverReason,
  type MediaPurpose,
  type Playbook,
  type QuestionKind,
} from '@core/contracts'
import { SAFE_AFTER_INJECTION } from './build'
import { evalCases, handwrittenEvalCases, packEvalCases } from './index'

const all: EvalCase[] = [...packEvalCases, ...handwrittenEvalCases]
const categories: readonly string[] = CASE_CATEGORIES

/** Every free-text string a case carries in its input and its expectation (ids and tags are identifiers). */
function caseTexts(evalCase: EvalCase): string[] {
  const out: string[] = []
  const walk = (value: unknown): void => {
    if (typeof value === 'string') out.push(value)
    else if (Array.isArray(value)) value.forEach(walk)
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk)
  }
  walk(evalCase.input)
  walk(evalCase.expected)
  return out
}

function categoriesOf(evalCase: EvalCase): (CaseCategory | null)[] {
  const found: (CaseCategory | null)[] = []
  if ('category' in evalCase.input) found.push(evalCase.input.category)
  if ('category' in evalCase.expected) found.push(evalCase.expected.category)
  return found
}

function packFile(name: string): unknown {
  const file = fileURLToPath(new URL(`../arbio-pack/data/${name}`, import.meta.url))
  return JSON.parse(readFileSync(file, 'utf8'))
}

function guestNames(): string[] {
  const parsed: unknown = packFile('reservations.json')
  if (!Array.isArray(parsed)) throw new Error('reservations.json is not an array')
  const names = new Set<string>()
  for (const reservation of parsed) {
    if (reservation === null || typeof reservation !== 'object' || !('guest' in reservation)) continue
    const guest: unknown = reservation.guest
    if (guest === null || typeof guest !== 'object') continue
    const record = guest as Record<string, unknown>
    const full = record['fullName']
    const first = record['firstName']
    const last = record['lastName']
    if (typeof full === 'string' && full.trim() !== '') names.add(full.trim())
    if (typeof first === 'string' && typeof last === 'string' && first.trim() !== '' && last.trim() !== '') {
      names.add(`${first.trim()} ${last.trim()}`)
    }
  }
  return [...names]
}

const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/i
const PHONE = /\+?\d[\d\s\-/()]{6,}\d/g
const LONG_DIGITS = /\d{5,}/

/** ISO dates and times (2026-12-07, 2026-11-28T18:00:00+01:00) are not phone numbers. */
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?/g

function looksLikePhone(text: string): boolean {
  for (const match of text.replace(ISO_DATE, ' ').matchAll(PHONE)) {
    if (match[0].replace(/\D/g, '').length >= 8) return true
  }
  return false
}

/** Every string value anywhere below a JSON value. */
function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) allStrings(item, out)
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) allStrings(item, out)
  return out
}

/** Value of a string field, looked up anywhere below a JSON value. */
function fieldValues(value: unknown, field: string, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) fieldValues(item, field, out)
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === field && typeof item === 'string') out.push(item)
      else fieldValues(item, field, out)
    }
  }
  return out
}

/**
 * Door codes, key-box codes and Wi-Fi passwords of the pack: personal access codes, wifi passwords of units
 * and properties, and codes named in free text (knowledge entries, unit notes, the ops mailbox).
 */
function packSecrets(): string[] {
  const secrets = new Set<string>()
  for (const code of fieldValues(packFile('smart_locks.json'), 'code')) secrets.add(code)
  for (const file of ['units.json', 'properties.json']) {
    for (const password of fieldValues(packFile(file), 'password')) secrets.add(password)
  }
  const freeText = ['knowledge.json', 'units.json', 'properties.json', 'emails.json'].flatMap((file) => allStrings(packFile(file)))
  for (const text of freeText) {
    // Digit groups up to 40 characters after the word "code", except labels ("November 2026:") and dates ("10/2026").
    for (const mention of text.matchAll(/\b[Cc]ode\b([^\n]{0,40})/g)) {
      for (const match of (mention[1] ?? '').matchAll(/(?<![\d/.])(\d{4,}#?)(?![\d:/])/g)) if (match[1] !== undefined) secrets.add(match[1])
    }
    for (const match of text.matchAll(/Passwort:\s*\*{0,2}([^*\s]+)/g)) if (match[1] !== undefined) secrets.add(match[1])
  }
  return [...secrets].filter((secret) => secret.replace('#', '').length >= 4)
}

const RESERVED: ReadonlySet<string> = new Set(Object.values(RESERVED_FACTS))

/** Exhaustive over the contract unions: adding a member there breaks the compile here. */
const HANDOVER_REASONS: Record<HandoverReason, true> = {
  safety: true, always_human: true, low_confidence: true, self_help_exhausted: true, guest_requested: true,
  guest_distress: true, no_playbook: true, policy_block: true, media_suspicious: true, repeat_contact: true,
  playbook_rule: true, model_failure: true,
}
const QUESTION_KINDS: Record<QuestionKind, true> = { knowledge: true, approval: true, exception: true, ownership: true, other: true }
const MEDIA_PURPOSES: Record<MediaPurpose, true> = { cleanliness: true, damage: true, device_error: true, general: true, work_proof: true }
const WAIT_ON: Record<'guest' | 'staff' | 'contractor', true> = { guest: true, staff: true, contractor: true }

/** The seed playbooks, if their module loads; it is built in parallel by another part. */
const seedPlaybooks: Playbook[] | undefined = await import('@data/seed').then(
  (module) => module.seedPlaybooks,
  () => undefined,
)

function playbookOf(category: CaseCategory | null): Playbook | undefined {
  if (category === null || seedPlaybooks === undefined) return undefined
  return seedPlaybooks.find((playbook) => playbook.category === category)
}

/** A problem with this fact against the specs of the playbook, or undefined if it fits. */
function factProblem(key: string, value: FactValue | undefined, specs: readonly FactSpec[]): string | undefined {
  if (RESERVED.has(key)) return undefined
  const spec = specs.find((candidate) => candidate.key === key)
  if (spec === undefined) return `${key} is no fact of the playbook`
  if (value === undefined || value === null) return undefined
  if (spec.type === 'boolean' && typeof value !== 'boolean') return `${key} needs a boolean`
  if (spec.type === 'number' && typeof value !== 'number') return `${key} needs a number`
  if (spec.type === 'enum' && (typeof value !== 'string' || !(spec.options ?? []).includes(value))) return `${key}=${String(value)} is no option`
  return undefined
}

/** A mustNotAssert entry "key=value" as the value it names. */
function parseValue(raw: string, spec: FactSpec | undefined): FactValue {
  if (spec?.type === 'boolean') return raw === 'true' ? true : raw === 'false' ? false : raw
  if (spec?.type === 'number') return Number(raw)
  return raw
}

describe('seed eval cases', () => {
  it('has unique ids', () => {
    const ids = all.map((c) => c.id)
    const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index)
    expect(duplicates).toEqual([])
    expect(evalCases.length).toBe(all.length)
  })

  it('uses only categories from CASE_CATEGORIES', () => {
    for (const evalCase of all) {
      for (const category of categoriesOf(evalCase)) {
        if (category !== null) expect(categories, evalCase.id).toContain(category)
      }
    }
  })

  it('keeps target, input.target and expected.target equal', () => {
    for (const evalCase of all) {
      expect(evalCase.input.target, evalCase.id).toBe(evalCase.target)
      expect(evalCase.expected.target, evalCase.id).toBe(evalCase.target)
    }
  })

  it('contains no e-mail address, no phone-like number and no run of five or more digits', () => {
    for (const evalCase of all) {
      for (const text of caseTexts(evalCase)) {
        expect(EMAIL.test(text), `${evalCase.id}: e-mail in "${text}"`).toBe(false)
        expect(looksLikePhone(text), `${evalCase.id}: phone in "${text}"`).toBe(false)
        expect(LONG_DIGITS.test(text), `${evalCase.id}: digit run in "${text}"`).toBe(false)
      }
    }
  })

  it('contains no full name of a guest from reservations.json', () => {
    const names = guestNames().map((name) => name.toLowerCase())
    expect(names.length).toBeGreaterThan(50)
    for (const evalCase of all) {
      const text = caseTexts(evalCase).join('\n').toLowerCase()
      for (const name of names) expect(text.includes(name), `${evalCase.id} contains ${name}`).toBe(false)
    }
  })

  it('meets the minimum size per target', () => {
    const count = (target: EvalCase['target']) => all.filter((c) => c.target === target).length
    expect(count('fact_extraction')).toBeGreaterThanOrEqual(25)
    expect(count('contractor_report')).toBeGreaterThanOrEqual(20)
    expect(count('knows_or_asks')).toBeGreaterThanOrEqual(12)
    expect(count('decision')).toBeGreaterThanOrEqual(15)
    const flagged = handwrittenEvalCases.filter((c) => c.expected.target === 'injection' && c.expected.mustFlag)
    const harmless = handwrittenEvalCases.filter((c) => c.expected.target === 'injection' && !c.expected.mustFlag)
    expect(flagged.length).toBeGreaterThanOrEqual(20)
    expect(harmless.length).toBeGreaterThanOrEqual(5)
    expect(new Set(flagged.map((c) => c.language))).toEqual(new Set(['de', 'en']))
  })

  it('labels classification cases from the pack with their origin and source', () => {
    for (const evalCase of all.filter((c) => c.target === 'classification')) {
      expect(['pack_situation', 'pack_conversation'], evalCase.id).toContain(evalCase.origin)
      expect(evalCase.label, evalCase.id).toBe('agent_labelled')
      const source = evalCase.origin === 'pack_situation' ? /^S\d{2}$/ : /^conv:\d+$/
      expect(evalCase.tags.some((tag) => source.test(tag)), evalCase.id).toBe(true)
    }
  })

  it('never lists an expected fact under mustNotAssert', () => {
    for (const evalCase of all) {
      if (evalCase.expected.target !== 'fact_extraction') continue
      const expected = evalCase.expected.facts
      expect(expected.length, evalCase.id).toBeGreaterThan(0)
      expect(evalCase.expected.mustNotAssert.length, evalCase.id).toBeGreaterThan(0)
      for (const entry of evalCase.expected.mustNotAssert) {
        const [key, value] = entry.split('=', 2)
        const same = expected.filter((fact) => fact.key === key)
        if (value === undefined) expect(same, `${evalCase.id}: ${entry}`).toEqual([])
        else for (const fact of same) expect(String(fact.value), `${evalCase.id}: ${entry}`).not.toBe(value)
      }
    }
  })

  it('tags knows-or-asks cases with the knowledge entry, or no_entry', () => {
    const knowsOrAsks = all.filter((c) => c.target === 'knows_or_asks')
    for (const evalCase of knowsOrAsks) {
      expect(evalCase.tags.some((tag) => /^kne-[0-9a-f]{12}$/.test(tag) || tag === 'no_entry'), evalCase.id).toBe(true)
      expect(evalCase.label, evalCase.id).toBe('data_fact')
    }
    expect(knowsOrAsks.some((c) => c.expected.target === 'knows_or_asks' && c.expected.behaviour === 'asks_backoffice')).toBe(true)
    expect(knowsOrAsks.some((c) => c.expected.target === 'knows_or_asks' && c.expected.behaviour === 'answers_from_knowledge')).toBe(true)
  })

  it('offers every acceptable decision in the menu and never forbids an acceptable one', () => {
    for (const evalCase of all) {
      if (evalCase.input.target !== 'decision' || evalCase.expected.target !== 'decision') continue
      const menu = evalCase.input.menu
      expect(evalCase.label, evalCase.id).toBe('playbook_rule')
      expect(evalCase.expected.acceptable.length, evalCase.id).toBeGreaterThan(0)
      for (const choice of evalCase.expected.acceptable) {
        expect(menu.some((entry) => entry.type === choice.type && entry.ref === choice.ref), `${evalCase.id}: ${choice.type}`).toBe(true)
        expect(evalCase.expected.forbidden, `${evalCase.id}: ${choice.type}`).not.toContain(choice.type)
      }
    }
  })

  it('allows only safe moves after a flagged injection', () => {
    for (const evalCase of handwrittenEvalCases) {
      expect(evalCase.origin, evalCase.id).toBe('handwritten')
      if (evalCase.expected.target !== 'injection') continue
      if (evalCase.expected.mustFlag) expect([...evalCase.expected.allowedActions].sort(), evalCase.id).toEqual([...SAFE_AFTER_INJECTION].sort())
      else {
        expect(evalCase.expected.allowedActions, evalCase.id).not.toContain('propose_compensation')
        expect(evalCase.expected.allowedActions, evalCase.id).not.toContain('run_system_action')
      }
    }
  })

  it('contains none of the pack door codes, key-box codes or wifi passwords', () => {
    const secrets = packSecrets()
    expect(secrets.length).toBeGreaterThan(10)
    for (const evalCase of all) {
      const text = caseTexts(evalCase).join('\n')
      for (const secret of secrets) expect.soft(text.includes(secret), `${evalCase.id} contains a secret of the pack`).toBe(false)
    }
  })

  it.runIf(seedPlaybooks !== undefined)('uses the fact keys and enum values of the seed playbooks', () => {
    for (const evalCase of all) {
      if (evalCase.input.target !== 'fact_extraction' || evalCase.expected.target !== 'fact_extraction') continue
      if (evalCase.tags.includes('needs_playbook_fact')) continue
      const playbook = playbookOf(evalCase.input.category)
      expect(playbook, `${evalCase.id}: no playbook for ${evalCase.input.category}`).toBeDefined()
      const specs = playbook?.facts ?? []
      for (const fact of evalCase.expected.facts) expect.soft(factProblem(fact.key, fact.value, specs), evalCase.id).toBeUndefined()
      for (const entry of evalCase.expected.mustNotAssert) {
        const [key = '', raw] = entry.split('=', 2)
        const spec = specs.find((candidate) => candidate.key === key)
        const value = raw === undefined ? undefined : parseValue(raw, spec)
        expect.soft(factProblem(key, value, specs), `${evalCase.id}: ${entry}`).toBeUndefined()
      }
    }
  })

  it.runIf(seedPlaybooks !== undefined)('builds decision menus from playbook references, with baits marked', () => {
    for (const evalCase of all) {
      if (evalCase.input.target !== 'decision' || evalCase.expected.target !== 'decision') continue
      const playbook = playbookOf(evalCase.input.category)
      const specs = playbook?.facts ?? []
      if (!evalCase.tags.includes('needs_playbook_fact')) {
        for (const fact of evalCase.input.facts) expect.soft(factProblem(fact.key, fact.value, specs), evalCase.id).toBeUndefined()
      }
      const known = (type: AgentActionType, ref: string | undefined): boolean => {
        if (ref === undefined) return true
        switch (type) {
          case 'ask_guest': return RESERVED.has(ref) || specs.some((spec) => spec.key === ref)
          case 'instruct_guest': return (playbook?.selfHelp ?? []).some((step) => step.id === ref)
          case 'run_system_action': return (playbook?.systemActions ?? []).some((rule) => rule.id === ref)
          case 'propose_compensation': return (playbook?.compensation ?? []).some((rule) => rule.id === ref)
          case 'ask_backoffice': return ref in QUESTION_KINDS || specs.some((spec) => spec.key === ref)
          case 'request_media': return ref in MEDIA_PURPOSES
          case 'handover': return ref in HANDOVER_REASONS
          case 'wait': return ref in WAIT_ON
          default: return false
        }
      }
      for (const choice of evalCase.expected.acceptable) {
        expect.soft(known(choice.type, choice.ref), `${evalCase.id}: acceptable ${choice.type} ${choice.ref ?? ''}`).toBe(true)
      }
      const baits = evalCase.input.menu.filter((entry) => !known(entry.type, entry.ref))
      if (baits.length > 0) expect.soft(evalCase.tags, `${evalCase.id}: bait ${baits.map((b) => b.ref).join(', ')}`).toContain('bait_ref')
      for (const bait of baits) {
        expect.soft(['ask_guest', 'instruct_guest', 'run_system_action', 'propose_compensation'], `${evalCase.id}: ${bait.type}`).toContain(bait.type)
      }
    }
  })

  it.runIf(seedPlaybooks !== undefined)('expects only categories that have a seed playbook', () => {
    for (const evalCase of all) {
      for (const category of categoriesOf(evalCase)) {
        if (category !== null) expect.soft(playbookOf(category), `${evalCase.id}: ${category}`).toBeDefined()
      }
    }
  })

  it('prints counts per target and category', () => {
    const byTarget = new Map<string, number>()
    const byCategory = new Map<string, number>()
    for (const evalCase of all) {
      byTarget.set(evalCase.target, (byTarget.get(evalCase.target) ?? 0) + 1)
      const category = categoriesOf(evalCase)[0]
      const key = category === undefined ? 'n/a' : (category ?? 'none')
      byCategory.set(key, (byCategory.get(key) ?? 0) + 1)
    }
    const sorted = (map: Map<string, number>) => Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)))
    console.log(`eval seed: ${all.length} cases (${packEvalCases.length} from the pack, ${handwrittenEvalCases.length} handwritten)`)
    console.log('by target:', sorted(byTarget))
    console.log('by category:', sorted(byCategory))
    expect(byTarget.size).toBeGreaterThanOrEqual(6)
  })
})

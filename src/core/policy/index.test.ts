import { describe, expect, it } from 'vitest'
import type { PolicyApi } from '@core/contracts'
import { POLICY_RULE, POLICY_RULE_LABELS, describePolicyRule, isPolicyRuleId, policyApi } from './index'
import { rulesFixture } from './policy.fixtures'

describe('policy module', () => {
  it('exports policyApi with exactly the functions of the contract', () => {
    const api: PolicyApi = policyApi
    expect(Object.keys(api).sort()).toEqual(['computeCompensation', 'describeRule', 'evaluate', 'parseRules', 'verificationValid'])
    for (const member of Object.values(api)) expect(typeof member).toBe('function')
  })

  it('accepts its own test rules, so that the tests run against rules the parser lets through', () => {
    expect(policyApi.parseRules(rulesFixture())).toEqual(rulesFixture())
  })
})

describe('policy rule ids', () => {
  const ids = Object.values(POLICY_RULE)

  it('are stable strings, including the ones other modules were told about', () => {
    for (const id of ['money.hard_cap', 'money.auto_limit_case', 'money.auto_limit_reservation', 'money.fix_first', 'action.always_human', 'system.verification', 'contractor.cost_limit']) {
      expect(ids).toContain(id)
    }
  })

  it('are unique and follow the pattern area.rule_name', () => {
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^[a-z]+\.[a-z_]+$/)
  })

  it('all have a back-office label in English and German', () => {
    expect(Object.keys(POLICY_RULE_LABELS).sort()).toEqual([...ids].sort())
    for (const id of ids) {
      const label = POLICY_RULE_LABELS[id]
      expect(label.en.length).toBeGreaterThan(0)
      expect(label.de?.length ?? 0).toBeGreaterThan(0)
      expect(label.de).not.toBe(label.en)
    }
  })

  it('are described in the language asked for, falling back to English', () => {
    expect(describePolicyRule('system.verification', 'en')).toBe('The guest has to confirm a one-time code first')
    expect(describePolicyRule('system.verification', 'de')).toBe('Der Gast muss zuerst einen Einmalcode bestätigen')
    expect(describePolicyRule('system.verification', 'de-AT')).toBe('Der Gast muss zuerst einen Einmalcode bestätigen')
    expect(describePolicyRule('system.verification', 'fr')).toBe('The guest has to confirm a one-time code first')
  })

  it('leaves an id it does not know unchanged', () => {
    expect(describePolicyRule('money.some_future_rule', 'de')).toBe('money.some_future_rule')
    expect(describePolicyRule('constructor', 'en')).toBe('constructor')
    expect(isPolicyRuleId('toString')).toBe(false)
    expect(isPolicyRuleId('money.hard_cap')).toBe(true)
  })
})

describe('policyApi.describeRule', () => {
  it('describes every rule id in German and in English', () => {
    for (const id of Object.values(POLICY_RULE)) {
      const german = policyApi.describeRule(id, 'de')
      const english = policyApi.describeRule(id, 'en')
      expect(german).toBe(POLICY_RULE_LABELS[id].de)
      expect(english).toBe(POLICY_RULE_LABELS[id].en)
      expect(german).not.toBe(id)
      expect(english).not.toBe(german)
    }
  })

  it('describes the new rules for the back office', () => {
    expect(policyApi.describeRule('money.fix_first', 'de')).toMatch(/^Erst reparieren/)
    expect(policyApi.describeRule('money.senior_approval', 'en')).toMatch(/Finance/)
    expect(policyApi.describeRule('contractor.owner_consent', 'de')).toMatch(/Eigentümer/)
    expect(policyApi.describeRule('consent.verification', 'de-AT')).toMatch(/Einmalcode/)
  })

  it('falls back to English for other languages and returns an unknown id unchanged', () => {
    expect(policyApi.describeRule('money.hard_cap', 'it')).toBe(POLICY_RULE_LABELS['money.hard_cap'].en)
    expect(policyApi.describeRule('money.does_not_exist', 'de')).toBe('money.does_not_exist')
  })
})

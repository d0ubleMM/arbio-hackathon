import { describe, expect, it } from 'vitest'
import { policyApi, PolicyRulesError } from './index'
import { deepFreeze, rulesFixture } from './policy.fixtures'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** A copy of the valid rules with one value replaced (or removed when the value is undefined). */
function rulesWith(path: string, value: unknown): unknown {
  const root: unknown = structuredClone(rulesFixture())
  const keys = path.split('.')
  const last = keys.pop()
  let node: unknown = root
  for (const key of keys) {
    if (!isRecord(node)) throw new Error(`no object at ${key} of ${path}`)
    node = node[key]
  }
  if (!isRecord(node) || last === undefined) throw new Error(`cannot set ${path}`)
  if (value === undefined) delete node[last]
  else node[last] = value
  return root
}

function pathOfFailure(raw: unknown): string {
  try {
    policyApi.parseRules(raw)
  } catch (error) {
    if (error instanceof PolicyRulesError) return error.path
    throw error
  }
  return 'accepted'
}

const MONEY_PATHS = [
  'money.autoApproveMaxPerCase',
  'money.autoApproveMaxPerReservation',
  'money.perCategory.cleanliness.autoApproveMax',
  'money.staffSecondFactorAbove',
  'contractor.costApprovalAbove',
]

const NOT_AN_AMOUNT: [string, unknown][] = [
  ['negative', -1],
  ['fractional', 1999.5],
  ['NaN', Number.NaN],
  ['infinite', Number.POSITIVE_INFINITY],
  ['beyond the safe integer range', 2 ** 53],
  ['a string', '5000'],
  ['null', null],
  ['missing', undefined],
]

describe('parseRules: valid input', () => {
  it('accepts the rules and returns an equal copy that shares nothing with the input', () => {
    const raw = rulesFixture()
    const parsed = policyApi.parseRules(raw)
    expect(parsed).toEqual(raw)
    expect(parsed).not.toBe(raw)
    expect(parsed.money).not.toBe(raw.money)
    expect(parsed.money.perCategory).not.toBe(raw.money.perCategory)
    expect(parsed.alwaysHumanCategories).not.toBe(raw.alwaysHumanCategories)
  })

  it('accepts rules that went through JSON', () => {
    const viaJson: unknown = JSON.parse(JSON.stringify(rulesFixture()))
    expect(policyApi.parseRules(viaJson)).toEqual(rulesFixture())
  })

  it('does not mutate its input', () => {
    const raw = deepFreeze(rulesFixture())
    expect(() => policyApi.parseRules(raw)).not.toThrow()
  })

  it.each(MONEY_PATHS)('accepts zero for %s', (path) => {
    expect(pathOfFailure(rulesWith(`${path}.amountMinor`, 0))).toBe('accepted')
  })

  it('accepts empty lists and an empty per-category table', () => {
    expect(pathOfFailure(rulesWith('money.perCategory', {}))).toBe('accepted')
    expect(pathOfFailure(rulesWith('alwaysHumanCategories', []))).toBe('accepted')
    expect(pathOfFailure(rulesWith('verification.requiredFor', []))).toBe('accepted')
  })
})

describe('parseRules: amounts are non-negative integers in minor units', () => {
  for (const path of MONEY_PATHS) {
    it.each(NOT_AN_AMOUNT)(`rejects a ${path} that is %s`, (_label, value) => {
      expect(pathOfFailure(rulesWith(`${path}.amountMinor`, value))).toBe(`${path}.amountMinor`)
    })

    it(`rejects ${path} in a currency other than EUR`, () => {
      expect(pathOfFailure(rulesWith(`${path}.currency`, 'USD'))).toBe(`${path}.currency`)
    })
  }

  it('rejects a bare number where an amount with currency is expected', () => {
    expect(pathOfFailure(rulesWith('money.autoApproveMaxPerCase', 5000))).toBe('money.autoApproveMaxPerCase')
  })
})

describe('parseRules: shares and thresholds lie within 0..1', () => {
  const RANGED = ['money.maxShareOfReservationTotal', 'confidence.actAbove', 'confidence.handoverBelow']

  it.each(RANGED)('accepts the boundaries 0 and 1 for %s', (path) => {
    expect(pathOfFailure(rulesWith(path, 0))).toBe('accepted')
    expect(pathOfFailure(rulesWith(path, 1))).toBe('accepted')
    expect(pathOfFailure(rulesWith(path, 0.5))).toBe('accepted')
  })

  it.each(RANGED)('rejects values outside 0..1 for %s', (path) => {
    expect(pathOfFailure(rulesWith(path, -0.0001))).toBe(path)
    expect(pathOfFailure(rulesWith(path, 1.0001))).toBe(path)
    expect(pathOfFailure(rulesWith(path, 30))).toBe(path)
    expect(pathOfFailure(rulesWith(path, Number.NaN))).toBe(path)
    expect(pathOfFailure(rulesWith(path, '0.3'))).toBe(path)
    expect(pathOfFailure(rulesWith(path, undefined))).toBe(path)
  })
})

describe('parseRules: counts and durations', () => {
  const COUNTS = [
    'version',
    'selfHelp.maxAttemptsPerCase',
    'verification.maxAttempts',
    'media.maxUploadBytes',
    'signals.repeatContactOffer',
    'signals.repeatContactHandover',
  ]
  const DURATIONS = [
    'verification.validForMinutes',
    'media.maxVideoSeconds',
    'media.complaintWindowHoursAfterCheckIn',
    'contractor.reminderAfterMinutes',
    'contractor.escalateAfterMinutes',
    'signals.longWaitMinutes',
  ]

  it.each(COUNTS)('requires %s to be a non-negative integer', (path) => {
    expect(pathOfFailure(rulesWith(path, 0))).toBe('accepted')
    expect(pathOfFailure(rulesWith(path, -1))).toBe(path)
    expect(pathOfFailure(rulesWith(path, 2.5))).toBe(path)
    expect(pathOfFailure(rulesWith(path, undefined))).toBe(path)
  })

  it.each(DURATIONS)('requires %s to be a non-negative, finite number', (path) => {
    expect(pathOfFailure(rulesWith(path, 0))).toBe('accepted')
    expect(pathOfFailure(rulesWith(path, 7.5))).toBe('accepted')
    expect(pathOfFailure(rulesWith(path, -1))).toBe(path)
    expect(pathOfFailure(rulesWith(path, Number.POSITIVE_INFINITY))).toBe(path)
    expect(pathOfFailure(rulesWith(path, undefined))).toBe(path)
  })

  it('requires booleans to be booleans', () => {
    expect(pathOfFailure(rulesWith('contractor.externalNeedsApproval', 'yes'))).toBe('contractor.externalNeedsApproval')
    expect(pathOfFailure(rulesWith('systemActions.send_unit_info.staffApproval', 0))).toBe('systemActions.send_unit_info.staffApproval')
    expect(pathOfFailure(rulesWith('systemActions.send_unit_info.staffApproval', undefined))).toBe('systemActions.send_unit_info.staffApproval')
  })
})

describe('parseRules: nothing is allowed by omission or by a typing mistake', () => {
  it('requires an entry for every system action', () => {
    expect(pathOfFailure(rulesWith('systemActions.resend_access_code', undefined))).toBe('systemActions.resend_access_code')
    expect(pathOfFailure(rulesWith('systemActions', {}))).toBe('systemActions.resend_access_code')
  })

  it('rejects a system action the contract does not know', () => {
    expect(pathOfFailure(rulesWith('systemActions.open_all_doors', { staffApproval: false }))).toBe('systemActions.open_all_doors')
  })

  it('rejects a misspelt key instead of dropping the safeguard it was meant to set', () => {
    const misspelt = rulesWith('systemActions.resend_access_code', { verifcation: 'reveal_access_secret', staffApproval: false })
    expect(pathOfFailure(misspelt)).toBe('systemActions.resend_access_code.verifcation')
  })

  it('rejects unknown keys at every level', () => {
    expect(pathOfFailure(rulesWith('surprise', true))).toBe('surprise')
    expect(pathOfFailure(rulesWith('money.autoApproveMax', { amountMinor: 1, currency: 'EUR' }))).toBe('money.autoApproveMax')
    expect(pathOfFailure(rulesWith('money.autoApproveMaxPerCase.amount', 1))).toBe('money.autoApproveMaxPerCase.amount')
    expect(pathOfFailure(rulesWith('money.perCategory.wifi.max', 1))).toBe('money.perCategory.wifi.max')
  })

  it('rejects verification purposes the contract does not know', () => {
    expect(pathOfFailure(rulesWith('systemActions.resend_access_code.verification', 'none'))).toBe('systemActions.resend_access_code.verification')
    expect(pathOfFailure(rulesWith('verification.requiredFor', ['entry_consent', 'anything']))).toBe('verification.requiredFor[1]')
  })

  it('rejects missing sections', () => {
    for (const section of ['money', 'systemActions', 'alwaysHumanCategories', 'confidence', 'selfHelp', 'verification', 'media', 'contractor', 'signals']) {
      expect(pathOfFailure(rulesWith(section, undefined))).toBe(section)
    }
  })

  it('rejects categories that are not strings', () => {
    expect(pathOfFailure(rulesWith('alwaysHumanCategories', ['gas_or_fire', 7]))).toBe('alwaysHumanCategories[1]')
    expect(pathOfFailure(rulesWith('alwaysHumanCategories', 'gas_or_fire'))).toBe('alwaysHumanCategories')
  })
})

describe('parseRules: error reporting', () => {
  const NOT_RULES: [string, unknown][] = [
    ['null', null],
    ['undefined', undefined],
    ['a string', '{"version":1}'],
    ['a number', 1],
    ['an array', []],
  ]

  it.each(NOT_RULES)('rejects %s at the root', (_label, raw) => {
    expect(pathOfFailure(raw)).toBe('(root)')
  })

  it('throws an Error whose message names the path of the first problem', () => {
    const raw = rulesWith('money.maxShareOfReservationTotal', 1.5)
    expect(() => policyApi.parseRules(raw)).toThrow(PolicyRulesError)
    expect(() => policyApi.parseRules(raw)).toThrow(/^Invalid policy rules at money\.maxShareOfReservationTotal: /)
    expect(() => policyApi.parseRules(raw)).toThrow(Error)
  })

  it('reports the first of several problems and counts the rest', () => {
    const raw: unknown = structuredClone(rulesFixture())
    if (!isRecord(raw) || !isRecord(raw.money) || !isRecord(raw.confidence) || !isRecord(raw.signals)) throw new Error('fixture changed')
    raw.signals.longWaitMinutes = -5
    raw.confidence.actAbove = 2
    raw.money.maxShareOfReservationTotal = -1
    expect(pathOfFailure(raw)).toBe('money.maxShareOfReservationTotal')
    expect(() => policyApi.parseRules(raw)).toThrow(/\(and 2 more problems\)$/)
  })

  it('mentions a single further problem in the singular', () => {
    const raw: unknown = structuredClone(rulesFixture())
    if (!isRecord(raw) || !isRecord(raw.confidence)) throw new Error('fixture changed')
    raw.confidence.actAbove = 2
    raw.confidence.handoverBelow = 2
    expect(() => policyApi.parseRules(raw)).toThrow(/\(and 1 more problem\)$/)
  })
})

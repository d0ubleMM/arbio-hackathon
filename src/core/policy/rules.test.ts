import { describe, expect, it } from 'vitest'
import { CASE_CATEGORIES, type Team } from '@core/contracts'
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
  'money.seniorApprovalAbove',
  'contractor.costApprovalAbove',
  'contractor.ownerConsentAbove',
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
    expect(pathOfFailure(rulesWith('money.fixFirst', 'yes'))).toBe('money.fixFirst')
    expect(pathOfFailure(rulesWith('money.fixFirst', undefined))).toBe('money.fixFirst')
    expect(pathOfFailure(rulesWith('money.fixFirst', true))).toBe('accepted')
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
    for (const section of ['money', 'systemActions', 'alwaysHumanCategories', 'confidence', 'selfHelp', 'verification', 'media', 'contractor', 'signals', 'responseTargets', 'backOffice']) {
      expect(pathOfFailure(rulesWith(section, undefined))).toBe(section)
    }
  })

  it('rejects categories that are not strings', () => {
    expect(pathOfFailure(rulesWith('alwaysHumanCategories', ['gas_or_fire', 7]))).toBe('alwaysHumanCategories[1]')
    expect(pathOfFailure(rulesWith('alwaysHumanCategories', 'gas_or_fire'))).toBe('alwaysHumanCategories')
  })
})

describe('parseRules: categories come from CASE_CATEGORIES', () => {
  const entry = { autoApproveMax: { amountMinor: 1000, currency: 'EUR' } }

  it('accepts a per-category limit and an always-human entry for every category', () => {
    const allLimits = Object.fromEntries(CASE_CATEGORIES.map((category) => [category, entry]))
    expect(pathOfFailure(rulesWith('money.perCategory', allLimits))).toBe('accepted')
    expect(pathOfFailure(rulesWith('alwaysHumanCategories', [...CASE_CATEGORIES]))).toBe('accepted')
  })

  it('rejects a per-category limit for a category that does not exist, at the key itself', () => {
    expect(pathOfFailure(rulesWith('money.perCategory.hot_tub', entry))).toBe('money.perCategory.hot_tub')
    expect(pathOfFailure(rulesWith('money.perCategory.Wifi', entry))).toBe('money.perCategory.Wifi')
    expect(pathOfFailure(rulesWith('money.perCategory.constructor', entry))).toBe('money.perCategory.constructor')
  })

  it('rejects an always-human category that does not exist', () => {
    expect(pathOfFailure(rulesWith('alwaysHumanCategories', ['gas_or_fire', 'fire']))).toBe('alwaysHumanCategories[1]')
    expect(pathOfFailure(rulesWith('alwaysHumanCategories', ['Gas_or_fire']))).toBe('alwaysHumanCategories[0]')
  })
})

describe('parseRules: teams', () => {
  const TEAM_PATHS = ['money.approvalTeam', 'money.seniorApprovalTeam', 'contractor.approvalTeam', 'backOffice.nightPhoneTeam']
  const TEAMS: Team[] = ['maintenance', 'cleaning', 'local_ops', 'guest_comms', 'guest_experience', 'central_ops', 'finance']

  it.each(TEAM_PATHS)('accepts every team for %s', (path) => {
    for (const team of TEAMS) expect(pathOfFailure(rulesWith(path, team))).toBe('accepted')
  })

  it.each(TEAM_PATHS)('rejects something that is not a team for %s', (path) => {
    for (const value of ['accounting', 'Finance', '', 7, null, undefined]) expect(pathOfFailure(rulesWith(path, value))).toBe(path)
  })
})

describe('parseRules: response targets', () => {
  it('accepts minutes or the same working day for each priority', () => {
    expect(pathOfFailure(rulesWith('responseTargets.emergency', { withinMinutes: 0 }))).toBe('accepted')
    expect(pathOfFailure(rulesWith('responseTargets.low', { sameWorkingDay: true }))).toBe('accepted')
    expect(pathOfFailure(rulesWith('responseTargets.normal', { withinMinutes: 7.5 }))).toBe('accepted')
  })

  it('needs a target for every priority and knows no other priorities', () => {
    for (const priority of ['emergency', 'high', 'normal', 'low']) {
      expect(pathOfFailure(rulesWith(`responseTargets.${priority}`, undefined))).toBe(`responseTargets.${priority}`)
    }
    expect(pathOfFailure(rulesWith('responseTargets.urgent', { withinMinutes: 0 }))).toBe('responseTargets.urgent')
  })

  it('rejects a target that is neither, or both, naming the field to fix where there is one', () => {
    const NOT_A_TARGET: [unknown, string][] = [
      [{}, 'responseTargets.high.withinMinutes'],
      [{ sameWorkingDay: false }, 'responseTargets.high.sameWorkingDay'],
      [{ withinMinutes: 5, sameWorkingDay: true }, 'responseTargets.high.sameWorkingDay'],
      [{ within: 5 }, 'responseTargets.high.withinMinutes'],
      [120, 'responseTargets.high'],
      ['same day', 'responseTargets.high'],
      [null, 'responseTargets.high'],
    ]
    for (const [target, path] of NOT_A_TARGET) expect(pathOfFailure(rulesWith('responseTargets.high', target))).toBe(path)
  })

  it('says what a target looks like when the value is not one at all', () => {
    expect(() => policyApi.parseRules(rulesWith('responseTargets.high', 120))).toThrow(/withinMinutes.*sameWorkingDay: true/)
  })

  it('rejects minutes that are no duration, at the minutes', () => {
    for (const minutes of [-1, Number.NaN, Number.POSITIVE_INFINITY, '120']) {
      expect(pathOfFailure(rulesWith('responseTargets.high', { withinMinutes: minutes }))).toBe('responseTargets.high.withinMinutes')
    }
  })
})

describe('parseRules: back-office hours', () => {
  it('accepts IANA time zones', () => {
    for (const zone of ['Europe/Berlin', 'Europe/Vienna', 'UTC', 'America/Argentina/Buenos_Aires', 'Etc/GMT+1']) {
      expect(pathOfFailure(rulesWith('backOffice.timezone', zone))).toBe('accepted')
    }
  })

  it('rejects what is not an IANA time zone', () => {
    for (const zone of ['Mars/Olympus', '+01:00', 'GMT+1 ', '', 'Europe/', '/Berlin', 7, null]) {
      expect(pathOfFailure(rulesWith('backOffice.timezone', zone))).toBe('backOffice.timezone')
    }
  })

  it('accepts times of day as HH:mm and a window across midnight', () => {
    expect(pathOfFailure(rulesWith('backOffice.from', '00:00'))).toBe('accepted')
    expect(pathOfFailure(rulesWith('backOffice.to', '23:59'))).toBe('accepted')
    const overnight = rulesWith('backOffice', { timezone: 'Europe/Vienna', from: '22:00', to: '06:00', nightPhoneTeam: 'guest_comms' })
    expect(pathOfFailure(overnight)).toBe('accepted')
  })

  it.each(['7:00', '07:0', '24:00', '07:60', '0700', '07:00:00', ' 07:00', 'seven', ''])('rejects "%s" as a time of day', (time) => {
    expect(pathOfFailure(rulesWith('backOffice.from', time))).toBe('backOffice.from')
    expect(pathOfFailure(rulesWith('backOffice.to', time))).toBe('backOffice.to')
  })

  it('rejects a window that starts when it ends, which could mean always or never', () => {
    expect(pathOfFailure(rulesWith('backOffice.to', '07:00'))).toBe('backOffice.to')
  })

  it('rejects unknown keys', () => {
    expect(pathOfFailure(rulesWith('backOffice.weekendFrom', '09:00'))).toBe('backOffice.weekendFrom')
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

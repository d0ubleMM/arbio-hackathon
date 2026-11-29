import { z } from 'zod'
import { CASE_CATEGORIES } from '@core/contracts'
import type { PolicyRules } from '@core/contracts'
import { SYSTEM_ACTIONS, TEAMS, TICKET_PRIORITIES, VERIFICATION_PURPOSES, type NothingMissing } from './vocabulary'

/** An IANA name such as "Europe/Berlin" or "UTC". Offsets such as "+01:00" are not names. */
const IANA_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/

function isIanaTimeZone(value: string): boolean {
  if (!IANA_NAME.test(value)) return false
  try {
    Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/**
 * Every object is strict: an unknown key is an error, not something to drop. A misspelt optional key (for
 * example "verifcation" on a system action) would otherwise silently remove a safeguard.
 */
const money = z.strictObject({ amountMinor: z.int().nonnegative(), currency: z.literal('EUR') })
const share = z.number().min(0).max(1)
const count = z.int().nonnegative()
const duration = z.number().nonnegative()
const verificationPurpose = z.enum(VERIFICATION_PURPOSES)
const team = z.enum(TEAMS)
const caseCategory = z.enum(CASE_CATEGORIES)
const clockTime = z.string().regex(CLOCK_TIME, 'expected a time of day as HH:mm, from 00:00 to 23:59')
const timeZone = z.string().refine(isIanaTimeZone, 'expected an IANA time zone such as Europe/Berlin')

const responseTarget = z.union([z.strictObject({ withinMinutes: duration }), z.strictObject({ sameWorkingDay: z.literal(true) })], {
  error: 'expected { withinMinutes: <minutes> } or { sameWorkingDay: true }',
})

// "07:00 to 07:00" could mean always or never; a window across midnight (22:00 to 06:00) is fine.
const backOffice = z
  .strictObject({ timezone: timeZone, from: clockTime, to: clockTime, nightPhoneTeam: team })
  .refine((hours) => hours.from !== hours.to, { error: 'from and to must differ', path: ['to'] })

const rulesObject = z.strictObject({
  version: count,
  money: z.strictObject({
    autoApproveMaxPerCase: money,
    autoApproveMaxPerReservation: money,
    maxShareOfReservationTotal: share,
    // Partial: a category without an entry uses autoApproveMaxPerCase. A key outside CASE_CATEGORIES is an error.
    perCategory: z.partialRecord(caseCategory, z.strictObject({ autoApproveMax: money })),
    staffSecondFactorAbove: money,
    approvalTeam: team,
    seniorApprovalAbove: money,
    seniorApprovalTeam: team,
    fixFirst: z.boolean(),
    serviceRecoveryVoucher: money.optional(),
  }),
  // An enum-keyed record is exhaustive: every system action needs an entry, so none is allowed by omission.
  systemActions: z.record(z.enum(SYSTEM_ACTIONS), z.strictObject({ verification: verificationPurpose.optional(), staffApproval: z.boolean() })),
  alwaysHumanCategories: z.array(caseCategory),
  confidence: z.strictObject({ actAbove: share, handoverBelow: share }),
  selfHelp: z.strictObject({ maxAttemptsPerCase: count }),
  verification: z.strictObject({
    validForMinutes: duration,
    maxAttempts: count,
    requiredFor: z.array(verificationPurpose),
  }),
  media: z.strictObject({
    maxVideoSeconds: duration,
    maxUploadBytes: count,
    complaintWindowHoursAfterCheckIn: duration,
  }),
  contractor: z.strictObject({
    costApprovalAbove: money,
    reminderAfterMinutes: duration,
    escalateAfterMinutes: duration,
    externalNeedsApproval: z.boolean(),
    ownerConsentAbove: money,
    approvalTeam: team,
  }),
  signals: z.strictObject({
    repeatContactOffer: count,
    repeatContactHandover: count,
    longWaitMinutes: duration,
  }),
  responseTargets: z.record(z.enum(TICKET_PRIORITIES), responseTarget),
  backOffice,
})

/** What the schema lets through is a PolicyRules ... */
const rulesSchema: z.ZodType<PolicyRules> = rulesObject

/**
 * ... and the schema knows every key of PolicyRules, optional ones included. Because the objects are strict,
 * a key that the contract has and the schema lacks would make valid rules fail at start-up; this turns it
 * into a compile error instead.
 */
type AllKeysRequired<T> = T extends readonly (infer Item)[] ? AllKeysRequired<Item>[] : T extends object ? { [Key in keyof T]-?: AllKeysRequired<T[Key]> } : T
type KeysMissingInSchema = AllKeysRequired<z.output<typeof rulesObject>> extends AllKeysRequired<PolicyRules> ? never : 'the schema lacks a key of PolicyRules'
export type SchemaKnowsEveryKey = NothingMissing<KeysMissingInSchema>

/** Thrown by parseRules. path names the first problem, e.g. "money.autoApproveMaxPerCase.amountMinor". */
export class PolicyRulesError extends Error {
  readonly path: string

  constructor(path: string, problem: string, furtherProblems: number) {
    const more = furtherProblems > 0 ? ` (and ${furtherProblems} more ${furtherProblems === 1 ? 'problem' : 'problems'})` : ''
    super(`Invalid policy rules at ${path}: ${problem}${more}`)
    this.name = 'PolicyRulesError'
    this.path = path
  }
}

function formatPath(segments: readonly PropertyKey[]): string {
  if (segments.length === 0) return '(root)'
  return segments
    .map((segment, index) => (typeof segment === 'string' ? `${index === 0 ? '' : '.'}${segment}` : `[${String(segment)}]`))
    .join('')
}

/** An unknown key is reported at the place of the key itself, not at its parent object. */
function pathOfIssue(issue: z.core.$ZodIssue): PropertyKey[] {
  if (issue.code !== 'unrecognized_keys') return issue.path
  return [...issue.path, ...issue.keys.slice(0, 1)]
}

/**
 * For a value that fits no alternative of a union ({ withinMinutes } or { sameWorkingDay: true }), the
 * alternative with the fewest problems names the field to fix, as long as its problem lies inside the value.
 */
function innermost(issue: z.core.$ZodIssue): { path: PropertyKey[]; message: string } {
  if (issue.code !== 'invalid_union') return { path: pathOfIssue(issue), message: issue.message }
  const closest = [...issue.errors].sort((a, b) => a.length - b.length)[0]
  const first = closest?.[0]
  if (first === undefined || pathOfIssue(first).length === 0) return { path: issue.path, message: issue.message }
  const inner = innermost(first)
  return { path: [...issue.path, ...inner.path], message: inner.message }
}

/** Validates raw policy rules and returns a copy that shares nothing with the input. */
export function parseRules(raw: unknown): PolicyRules {
  const result = rulesSchema.safeParse(raw)
  if (result.success) return result.data
  const [first, ...rest] = result.error.issues
  if (first === undefined) throw new PolicyRulesError('(root)', 'invalid input', 0)
  const problem = innermost(first)
  throw new PolicyRulesError(formatPath(problem.path), problem.message, rest.length)
}

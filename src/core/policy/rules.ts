import { z } from 'zod'
import type { PolicyRules, SystemActionType, VerificationPurpose } from '@core/contracts'

const SYSTEM_ACTIONS = [
  'resend_access_code',
  'share_wifi_credentials',
  'grant_late_checkout',
  'grant_early_checkin',
  'send_unit_info',
] as const satisfies readonly SystemActionType[]

const VERIFICATION_PURPOSES = [
  'reveal_access_secret',
  'accept_compensation',
  'entry_consent',
  'change_reservation',
] as const satisfies readonly VerificationPurpose[]

/** Fails to compile when the contract gains a value that the lists above do not know yet. */
type NothingMissing<Missing extends never> = Missing
type AllSystemActionsListed = NothingMissing<Exclude<SystemActionType, (typeof SYSTEM_ACTIONS)[number]>>
type AllVerificationPurposesListed = NothingMissing<Exclude<VerificationPurpose, (typeof VERIFICATION_PURPOSES)[number]>>

/**
 * Every object is strict: an unknown key is an error, not something to drop. A misspelt optional key (for
 * example "verifcation" on a system action) would otherwise silently remove a safeguard.
 */
const money = z.strictObject({ amountMinor: z.int().nonnegative(), currency: z.literal('EUR') })
const share = z.number().min(0).max(1)
const count = z.int().nonnegative()
const duration = z.number().nonnegative()
const verificationPurpose = z.enum(VERIFICATION_PURPOSES)

const rulesObject = z.strictObject({
  version: count,
  money: z.strictObject({
    autoApproveMaxPerCase: money,
    autoApproveMaxPerReservation: money,
    maxShareOfReservationTotal: share,
    perCategory: z.record(z.string(), z.strictObject({ autoApproveMax: money })),
    staffSecondFactorAbove: money,
  }),
  // An enum-keyed record is exhaustive: every system action needs an entry, so none is allowed by omission.
  systemActions: z.record(
    z.enum(SYSTEM_ACTIONS),
    z.strictObject({ verification: verificationPurpose.optional(), staffApproval: z.boolean() }),
  ),
  alwaysHumanCategories: z.array(z.string()),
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
  }),
  signals: z.strictObject({
    repeatContactOffer: count,
    repeatContactHandover: count,
    longWaitMinutes: duration,
  }),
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
type SchemaKnowsEveryKey = NothingMissing<KeysMissingInSchema>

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
function pathOfIssue(issue: z.core.$ZodIssue): string {
  if (issue.code !== 'unrecognized_keys') return formatPath(issue.path)
  return formatPath([...issue.path, ...issue.keys.slice(0, 1)])
}

/** Validates raw policy rules and returns a copy that shares nothing with the input. */
export function parseRules(raw: unknown): PolicyRules {
  const result = rulesSchema.safeParse(raw)
  if (result.success) return result.data
  const [first, ...rest] = result.error.issues
  if (first === undefined) throw new PolicyRulesError('(root)', 'invalid input', 0)
  throw new PolicyRulesError(pathOfIssue(first), first.message, rest.length)
}

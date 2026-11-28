import * as z from 'zod'
import { CASE_CATEGORIES } from '@core/contracts'
import type {
  CompensationRule,
  Condition,
  DueRule,
  EvidenceSpec,
  FactSpec,
  FactStage,
  MediaPurpose,
  Money,
  Playbook,
  ScopeLevel,
  SelfHelpStep,
  SystemActionRule,
  SystemActionType,
  SystemPrecondition,
  Team,
  TicketPriority,
  WorkRule,
} from '@core/contracts'
import { issueProblems } from './problems'

/**
 * Run-time mirror of the Playbook contract (contracts/playbook.ts).
 *
 * Every object is closed: a key the contract does not know is an error, so a misspelt optional key cannot
 * silently switch a rule off. The compiler keeps the mirror honest: ShapeOf and oneOf stop compiling when
 * the contract gains, loses or renames a property or a union member, and the assertions at the end of the
 * file prove that the types going in and coming out are those of the contract.
 *
 * Beyond the types the schema only rejects what can never be meant: blank ids, keys and English texts,
 * negative durations and amounts, fractions of a cent or of an attempt.
 */

/** One schema per property of a contract type, optional properties included. */
type ShapeOf<T> = { [K in keyof T]-?: z.ZodType<T[K]> }

/** A closed set of strings, written as keys so that the compiler rejects a missing or misspelt member. */
function oneOf<T extends string>(members: Record<T, true>) {
  return z.enum(Object.keys(members) as [T, ...T[]])
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Ids, keys and English texts must contain something; a blank one is as good as missing. */
const filled = z.string().regex(/\S/, 'must not be blank')
const notNegative = z.number().min(0)
const count = z.int('expected a whole number')

/** A blank translation is not a missing one: pick() would show it instead of falling back to English. */
const localizedTextSchema = z.object({ en: filled }).catchall(filled.optional())

/** Money is counted in cents: a fraction here is always a mistake (19.99 instead of 1999). */
const moneySchema = z.strictObject({
  amountMinor: z.int('expected a whole number of cents').min(0),
  currency: z.literal('EUR'),
} satisfies ShapeOf<Money>)

const factValueSchema = z.union(
  [z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()],
  'expected a string, a number, a boolean, a list of strings or null',
)

// ---------------------------------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------------------------------

/** Deepest nesting of all / any / not a playbook may use. A leaf at the top counts as depth 1. */
export const MAX_CONDITION_DEPTH = 12

type Comparison<Op extends string> = Extract<Condition, { op: Op }>

const comparisonSchema = z.discriminatedUnion('op', [
  z.strictObject({
    fact: filled,
    op: oneOf<Comparison<'eq' | 'neq'>['op']>({ eq: true, neq: true }),
    value: factValueSchema,
  } satisfies ShapeOf<Comparison<'eq' | 'neq'>>),
  z.strictObject({
    fact: filled,
    op: oneOf<Comparison<'in' | 'not_in'>['op']>({ in: true, not_in: true }),
    value: z.array(factValueSchema),
  } satisfies ShapeOf<Comparison<'in' | 'not_in'>>),
  z.strictObject({
    fact: filled,
    op: oneOf<Comparison<'gt' | 'gte' | 'lt' | 'lte'>['op']>({ gt: true, gte: true, lt: true, lte: true }),
    value: z.number(),
  } satisfies ShapeOf<Comparison<'gt' | 'gte' | 'lt' | 'lte'>>),
  z.strictObject({
    fact: filled,
    op: oneOf<Comparison<'known' | 'unknown' | 'confirmed'>['op']>({
      known: true,
      unknown: true,
      confirmed: true,
    }),
  } satisfies ShapeOf<Comparison<'known' | 'unknown' | 'confirmed'>>),
])

const NOT_A_CONDITION = 'expected a condition: { fact, op, value? }, { all }, { any }, { not } or { always: true }'

const tooDeepSchema: z.ZodType<Condition> = z.unknown().transform((_value, ctx): Condition => {
  ctx.addIssue({ code: 'custom', message: `conditions are nested deeper than ${MAX_CONDITION_DEPTH} levels` })
  return z.NEVER
})

/**
 * One level of a condition tree whose children are validated by `nested`.
 *
 * The variant is chosen by the key that is present instead of by trying every variant, so a mistake deep
 * inside a tree is reported at its own path and not as "no variant matched" at the top.
 */
function conditionLevel(nested: z.ZodType<Condition>): z.ZodType<Condition> {
  const all = z.strictObject({ all: z.array(nested) } satisfies ShapeOf<Extract<Condition, { all: unknown }>>)
  const any = z.strictObject({ any: z.array(nested) } satisfies ShapeOf<Extract<Condition, { any: unknown }>>)
  const not = z.strictObject({ not: nested } satisfies ShapeOf<Extract<Condition, { not: unknown }>>)
  const always = z.strictObject({
    always: z.literal(true),
  } satisfies ShapeOf<Extract<Condition, { always: unknown }>>)

  const variantOf = (value: unknown): z.ZodType<Condition> | undefined => {
    if (!isRecord(value)) return undefined
    if ('fact' in value || 'op' in value) return comparisonSchema
    if ('all' in value) return all
    if ('any' in value) return any
    if ('not' in value) return not
    if ('always' in value) return always
    return undefined
  }

  return z.unknown().transform((value, ctx): Condition => {
    const variant = variantOf(value)
    if (variant === undefined) {
      ctx.addIssue({ code: 'custom', message: NOT_A_CONDITION })
      return z.NEVER
    }
    const result = variant.safeParse(value)
    if (result.success) return result.data
    for (const problem of result.error.issues.flatMap(issueProblems)) {
      ctx.addIssue({ code: 'custom', message: problem.message, path: problem.path })
    }
    return z.NEVER
  })
}

/**
 * Conditions are a finite chain of levels rather than a recursive schema, so no condition deeper than
 * MAX_CONDITION_DEPTH passes and the recursion in evaluate() is bounded for every parsed playbook.
 */
export const conditionSchema = Array.from({ length: MAX_CONDITION_DEPTH }).reduce<z.ZodType<Condition>>(
  nested => conditionLevel(nested),
  tooDeepSchema,
)

// ---------------------------------------------------------------------------------------------------
// Playbook
// ---------------------------------------------------------------------------------------------------

const factSpecSchema = z.strictObject({
  key: filled,
  type: oneOf<FactSpec['type']>({ enum: true, boolean: true, number: true, text: true }),
  options: z.array(z.string()).optional(),
  description: z.string(),
  source: oneOf<FactSpec['source']>({
    guest: true,
    media: true,
    unit_attribute: true,
    reservation: true,
    contractor: true,
  }),
  attributeKey: z.string().optional(),
  askGuest: localizedTextSchema.optional(),
  summary: localizedTextSchema.optional(),
  optionLabels: z.record(z.string(), localizedTextSchema).optional(),
  requiredFor: z.array(oneOf<FactStage>({ self_help: true, plan: true })),
} satisfies ShapeOf<FactSpec>)

const selfHelpStepSchema = z.strictObject({
  id: filled,
  when: conditionSchema,
  instruction: localizedTextSchema,
  requiresAttributes: z.array(filled),
  successCheck: localizedTextSchema.optional(),
  resolves: z
    .strictObject({ fact: filled, value: factValueSchema } satisfies ShapeOf<NonNullable<SelfHelpStep['resolves']>>)
    .optional(),
  maxAttempts: count.min(0),
  liveCoachable: z.boolean(),
} satisfies ShapeOf<SelfHelpStep>)

const evidenceSpecSchema = z.strictObject({
  id: filled,
  description: localizedTextSchema,
  kind: oneOf<EvidenceSpec['kind']>({ still: true, clip: true }),
  required: z.boolean(),
  hint: localizedTextSchema.optional(),
} satisfies ShapeOf<EvidenceSpec>)

type Due<Kind extends DueRule['kind']> = Extract<DueRule, { kind: Kind }>

const dueRuleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('asap') } satisfies ShapeOf<Due<'asap'>>),
  z.strictObject({ kind: z.literal('within_hours'), hours: notNegative } satisfies ShapeOf<Due<'within_hours'>>),
  z.strictObject({
    kind: z.literal('before_next_checkin'),
    bufferHours: notNegative,
  } satisfies ShapeOf<Due<'before_next_checkin'>>),
  z.strictObject({ kind: z.literal('before_checkout') } satisfies ShapeOf<Due<'before_checkout'>>),
])

const workRuleSchema = z.strictObject({
  id: filled,
  when: conditionSchema,
  team: oneOf<Team>({
    maintenance: true,
    cleaning: true,
    local_ops: true,
    guest_comms: true,
    guest_experience: true,
    central_ops: true,
    finance: true,
  }),
  skill: z.string().optional(),
  scopeLevel: oneOf<ScopeLevel>({ reservation: true, unit: true, building: true }),
  title: localizedTextSchema,
  guestLabel: localizedTextSchema,
  priority: oneOf<TicketPriority>({ emergency: true, high: true, normal: true, low: true }),
  due: dueRuleSchema,
  needsAccess: z.boolean(),
  actFirst: z.boolean(),
  equipment: z.array(filled),
  blockOnMissingEquipment: z.boolean(),
  evidence: z.array(filled),
  likelyParts: z.array(localizedTextSchema).optional(),
} satisfies ShapeOf<WorkRule>)

type Basis<Type extends CompensationRule['basis']['type']> = Extract<CompensationRule['basis'], { type: Type }>

const compensationBasisSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('percent_of_nightly_rate'),
    // Per night affected; more than the whole nightly rate is always a typo (policy caps the total anyway).
    percent: notNegative.max(100),
    nightsFact: filled.optional(),
  } satisfies ShapeOf<Basis<'percent_of_nightly_rate'>>),
  z.strictObject({ type: z.literal('fixed'), amount: moneySchema } satisfies ShapeOf<Basis<'fixed'>>),
])

const compensationRuleSchema = z.strictObject({
  id: filled,
  when: conditionSchema,
  kind: oneOf<CompensationRule['kind']>({ refund: true, discount: true, voucher: true }),
  basis: compensationBasisSchema,
  offer: oneOf<CompensationRule['offer']>({ proactive: true, on_request: true }),
} satisfies ShapeOf<CompensationRule>)

type Precondition<Kind extends SystemPrecondition['kind']> = Extract<SystemPrecondition, { kind: Kind }>

const systemPreconditionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('gap_to_next_checkin_hours_gte'),
    hours: notNegative,
  } satisfies ShapeOf<Precondition<'gap_to_next_checkin_hours_gte'>>),
  z.strictObject({
    kind: z.literal('gap_from_previous_checkout_hours_gte'),
    hours: notNegative,
  } satisfies ShapeOf<Precondition<'gap_from_previous_checkout_hours_gte'>>),
])

const systemActionRuleSchema = z.strictObject({
  id: filled,
  when: conditionSchema,
  action: oneOf<SystemActionType>({
    resend_access_code: true,
    share_wifi_credentials: true,
    grant_late_checkout: true,
    grant_early_checkin: true,
    send_unit_info: true,
  }),
  precondition: systemPreconditionSchema.optional(),
  confirmation: localizedTextSchema,
  refusal: localizedTextSchema.optional(),
} satisfies ShapeOf<SystemActionRule>)

/** The closed vocabulary of CASE_CATEGORIES; a blank category is reported as blank, like a blank id. */
const categorySchema = z.enum(CASE_CATEGORIES, {
  error: issue =>
    typeof issue.input === 'string' && issue.input.trim() === ''
      ? 'must not be blank'
      : `unknown category ${JSON.stringify(issue.input)}: expected one of CASE_CATEGORIES (${CASE_CATEGORIES.join(', ')})`,
})

type Media = NonNullable<Playbook['media']>
type Incident = NonNullable<Playbook['incident']>

export const playbookSchema = z.strictObject({
  id: filled,
  version: count.min(1),
  category: categorySchema,
  title: localizedTextSchema,
  description: z.string(),
  examples: z.array(z.string()),
  safety: z.strictObject({
    emergency: z.boolean(),
    alwaysHuman: z.boolean(),
    guestSafetyNote: localizedTextSchema.optional(),
  } satisfies ShapeOf<Playbook['safety']>),
  facts: z.array(factSpecSchema),
  selfHelp: z.array(selfHelpStepSchema),
  evidence: z.array(evidenceSpecSchema),
  work: z.array(workRuleSchema),
  compensation: z.array(compensationRuleSchema),
  systemActions: z.array(systemActionRuleSchema),
  media: z
    .strictObject({
      purpose: oneOf<MediaPurpose>({
        cleanliness: true,
        damage: true,
        device_error: true,
        general: true,
        work_proof: true,
      }),
      request: oneOf<Media['request']>({ always: true, when_unclear: true, never: true }),
      windowHoursAfterCheckIn: notNegative.optional(),
      offerLiveSessionWhenUnclear: z.boolean(),
    } satisfies ShapeOf<Media>)
    .optional(),
  guestMessaging: z.strictObject({
    neverSay: z.array(z.string()),
    tone: z.string().optional(),
  } satisfies ShapeOf<Playbook['guestMessaging']>),
  handoverWhen: z.array(conditionSchema),
  incident: z
    .strictObject({
      mergeScope: oneOf<Incident['mergeScope']>({ building: true, unit: true }),
      minReports: count.min(1),
      withinHours: notNegative,
    } satisfies ShapeOf<Incident>)
    .optional(),
} satisfies ShapeOf<Playbook>)

type Assert<T extends true> = T

/** Compile-time proof: the schema accepts every Playbook and lets nothing out that is not a Playbook. */
export type MirrorsContract = [
  Assert<Playbook extends z.input<typeof playbookSchema> ? true : false>,
  Assert<z.output<typeof playbookSchema> extends Playbook ? true : false>,
]

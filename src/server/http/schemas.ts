import { z } from 'zod'
import { asId } from '@core/contracts'
import type {
  BuildingId,
  CaseId,
  ContractorId,
  EventId,
  KnowledgeId,
  MediaId,
  PlanId,
  QuestionId,
  RuleProposalId,
  TicketId,
  UnitId,
  Brand,
} from '@core/contracts'

/**
 * Closed schemas for everything a client sends: bodies, path parameters and queries. Every string has a
 * length limit; ids have a fixed alphabet so that they can never carry markup or path segments.
 */

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/

function id<T extends Brand<string, string>>() {
  return z
    .string()
    .regex(ID_PATTERN)
    .transform((value) => asId<T>(value))
}

export const ids = {
  case: id<CaseId>(),
  media: id<MediaId>(),
  plan: id<PlanId>(),
  question: id<QuestionId>(),
  knowledge: id<KnowledgeId>(),
  ruleProposal: id<RuleProposalId>(),
  contractor: id<ContractorId>(),
  ticket: id<TicketId>(),
  unit: id<UnitId>(),
  building: id<BuildingId>(),
}

/** Parses one path parameter; undefined if it does not have the shape of an id. */
export function parseId<T>(schema: z.ZodType<T>, value: string | undefined): T | undefined {
  const parsed = schema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

const text = (max: number) => z.string().trim().min(1).max(max)
/** A media analysis lists a handful of findings; the bound only keeps absurd numbers out. */
const MAX_FINDING_INDEX = 999
const KEY = /^[a-z0-9][a-z0-9_.-]{0,99}$/

export const factValue = z.union([
  z.string().max(1000),
  z.number(),
  z.boolean(),
  z.array(z.string().max(200)).max(20),
  z.null(),
])

export const money = z.strictObject({
  amountMinor: z.number().int().min(0).max(100_000_000),
  currency: z.literal('EUR'),
})

export const knowledgeScope = z.discriminatedUnion('level', [
  z.strictObject({ level: z.literal('unit'), unitId: ids.unit, buildingId: ids.building }),
  z.strictObject({ level: z.literal('building'), buildingId: ids.building }),
  z.strictObject({ level: z.literal('global') }),
])

export const verificationPurpose = z.enum(['reveal_access_secret', 'accept_compensation', 'entry_consent', 'change_reservation'])

const languageTag = z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/)

// ---- guest -------------------------------------------------------------------------------------------

export const guestOpenCase = z.strictObject({
  text: text(4000).optional(),
  language: languageTag.optional(),
})

export const guestMessage = z.strictObject({ text: text(4000), checkId: id<EventId>().optional() })

export const guestAnswer = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fact'), factKey: z.string().regex(KEY), value: factValue, label: text(300) }),
  z.strictObject({ kind: z.literal('self_help_result'), stepId: z.string().regex(KEY), worked: z.boolean() }),
  z.strictObject({ kind: z.literal('resolution'), checkId: id<EventId>().optional(), worked: z.boolean(), note: z.string().trim().max(1000).optional() }),
  z.strictObject({ kind: z.literal('human_offer'), accepted: z.boolean() }),
  z.strictObject({ kind: z.literal('compensation'), ruleId: z.string().regex(KEY), accepted: z.boolean() }),
  z.strictObject({ kind: z.literal('finding'), mediaId: ids.media, index: z.number().int().min(0).max(MAX_FINDING_INDEX), confirmed: z.boolean() }),
])

export const guestPlanConfirm = z.strictObject({
  planId: ids.plan,
  version: z.number().int().min(0).max(10_000),
  answers: z.record(z.string().regex(KEY), z.string().max(300)).refine((answers) => Object.keys(answers).length <= 20),
})

export const guestPlanCorrect = z.strictObject({
  planId: ids.plan,
  version: z.number().int().min(0).max(10_000),
  text: text(2000),
})

export const guestVerificationStart = z.strictObject({ purpose: verificationPurpose })

export const guestVerificationCheck = z.strictObject({
  purpose: verificationPurpose,
  code: z.string().regex(/^[0-9]{4,10}$/),
})

export const mediaKind = z.enum(['photo', 'video', 'audio'])
export const durationSeconds = z.coerce.number().min(0).max(3600)

// ---- staff -------------------------------------------------------------------------------------------

export const staffLogin = z.strictObject({ passcode: z.string().min(1).max(256) })

export const staffInterpret = z.strictObject({ text: text(4000) })

export const staffAnswer = z.strictObject({
  via: z.enum(['tap', 'voice', 'text']),
  answerText: text(4000),
  understoodAs: text(1000),
  value: factValue.optional(),
  decision: z.enum(['approve', 'reject']).optional(),
  amount: money.optional(),
  store: z.strictObject({
    as: z.enum(['fact', 'precedent', 'none']),
    scope: z.union([knowledgeScope, z.strictObject({ level: z.literal('case') })]),
  }),
})

export const staffTakeover = z.strictObject({ via: z.literal('chat').optional() })
export const staffReturn = staffTakeover.extend({ note: z.string().trim().max(1000).optional() })

export const staffMessage = z.strictObject({ text: text(4000), requestId: z.uuid().optional() })

export const staffKnowledgeAdd = z.strictObject({
  key: z.string().regex(KEY),
  value: factValue,
  scope: knowledgeScope,
  note: z.string().trim().max(1000).optional(),
})

export const staffKnowledgeRetire = z.strictObject({ reason: text(500) })

export const staffRuleDecide = z.strictObject({ approved: z.boolean() })

export const analyticsReport = z.enum(['punctuality', 'coverage', 'repeats', 'questions', 'resolution'])

const isoInstant = z.iso.datetime({ offset: true })

export const analyticsQuery = z.strictObject({
  from: isoInstant.optional(),
  to: isoInstant.optional(),
})

// ---- demo --------------------------------------------------------------------------------------------

export const devContractorReply = z
  .strictObject({
    contractorId: ids.contractor,
    text: text(4000).optional(),
    quickReplyId: z.union([z.string().regex(KEY), z.string().regex(/^(?:accept|decline|done):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)]).optional(),
    ticketId: ids.ticket.optional(),
  })
  .refine((body) => body.text !== undefined || body.quickReplyId !== undefined)

export const empty = z.strictObject({})

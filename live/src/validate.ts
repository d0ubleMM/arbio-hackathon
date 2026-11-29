/**
 * Validation of everything that crosses a trust boundary:
 * - tool calls coming from the model (untrusted output),
 * - messages coming from the guest's device (untrusted input),
 * - the brief coming from the case engine (checked once, mostly against personal data).
 */
import { z } from 'zod'
import type {
  LiveBox,
  LiveClientMessage,
  LiveFactSpec,
  LiveFactValue,
  LiveSessionBrief,
  LiveToolCall,
} from './types.ts'

export const GUIDANCE = [
  'closer',
  'further',
  'other_side',
  'hold_still',
  'more_light',
  'show_label',
  'show_whole_room',
  'pan_left',
  'pan_right',
] as const

export const END_REASONS = ['complete', 'guest_ended', 'cannot_see', 'needs_human', 'timeout', 'error'] as const

const shortText = (max: number) => z.string().trim().min(1).max(max)

const boxSchema = z
  .strictObject({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    w: z.number().gt(0).max(1),
    h: z.number().gt(0).max(1),
  })
  .refine((b) => b.x + b.w <= 1.001 && b.y + b.h <= 1.001, 'box leaves the frame')

const factValueSchema = z.union([
  z.string().max(200),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(80)).max(10),
  z.null(),
])

const stepSchema = z.strictObject({ label: shortText(60), state: z.enum(['done', 'current', 'upcoming']) })
const choiceSchema = z.strictObject({ id: z.string().regex(/^[a-z0-9_-]{1,32}$/i), label: shortText(48) })

/** Mirrors the LiveToolCall union of the contract. Unknown tools and unknown fields are rejected. */
export const toolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('say'), text: shortText(600) }),
  z.strictObject({ tool: z.literal('request_camera'), reason: shortText(200) }),
  z.strictObject({ tool: z.literal('guide'), instruction: z.enum(GUIDANCE), target: shortText(80).optional() }),
  z.strictObject({
    tool: z.literal('highlight'),
    box: boxSchema,
    label: shortText(60),
    ttlMs: z.number().int().min(500).max(20_000).optional(),
  }),
  z.strictObject({ tool: z.literal('clear_highlight') }),
  z.strictObject({
    tool: z.literal('capture_still'),
    label: shortText(80),
    evidenceId: z.string().max(64).optional(),
    room: shortText(40).optional(),
    box: boxSchema.optional(),
  }),
  z.strictObject({ tool: z.literal('start_clip'), label: shortText(80), evidenceId: z.string().max(64).optional() }),
  z.strictObject({ tool: z.literal('stop_clip') }),
  z.strictObject({
    tool: z.literal('report_fact'),
    key: z.string().max(64),
    value: factValueSchema,
    confidence: z.number().min(0).max(1),
  }),
  z.strictObject({ tool: z.literal('instruct_step'), stepId: z.string().max(64) }),
  z.strictObject({
    tool: z.literal('report_step_result'),
    stepId: z.string().max(64),
    worked: z.boolean().nullable(),
    observation: shortText(300),
  }),
  z.strictObject({ tool: z.literal('show_steps'), steps: z.array(stepSchema).min(1).max(8) }),
  z.strictObject({
    tool: z.literal('offer_choices'),
    prompt: shortText(140),
    choices: z
      .array(choiceSchema)
      .min(2)
      .max(5)
      .refine((cs) => new Set(cs.map((c) => c.id)).size === cs.length, 'duplicate choice ids'),
  }),
  z.strictObject({
    tool: z.literal('finish'),
    summary: z.array(shortText(240)).min(1).max(8),
    reason: z.enum(END_REASONS),
  }),
])

/** Compile-time check that the schema and the contract union agree. */
type SchemaCall = z.infer<typeof toolCallSchema>
const _sameShape: (c: SchemaCall) => LiveToolCall = (c) => c as LiveToolCall
void _sameShape

export type ToolCheck = { ok: true; call: LiveToolCall } | { ok: false; tool: string; reason: string }

export interface ToolContext {
  brief: LiveSessionBrief
  instructedSteps: ReadonlySet<string>
}

function factValueFits(spec: LiveFactSpec, value: LiveFactValue): boolean {
  if (value === null) return true
  switch (spec.type) {
    case 'boolean':
      return typeof value === 'boolean'
    case 'number':
      return typeof value === 'number'
    case 'enum':
      return typeof value === 'string' && (spec.options ?? []).includes(value)
    case 'text':
      return typeof value === 'string' || (Array.isArray(value) && value.every((v) => typeof v === 'string'))
  }
}

/**
 * Validates one raw tool call from the model against the contract union and against the brief.
 * report_fact only for keys in brief.wantedFacts, instruct_step / report_step_result only for brief.selfHelp ids,
 * evidence ids only from brief.wantedEvidence with the matching kind.
 */
export function checkToolCall(raw: unknown, ctx: ToolContext): ToolCheck {
  const toolName =
    raw && typeof raw === 'object' && typeof (raw as { tool?: unknown }).tool === 'string'
      ? String((raw as { tool: string }).tool).slice(0, 40)
      : '?'
  const parsed = toolCallSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, tool: toolName, reason: `schema: ${issue?.path.join('.') || '-'} ${issue?.message ?? ''}`.trim() }
  }
  const call = parsed.data as LiveToolCall
  const { brief } = ctx
  switch (call.tool) {
    case 'report_fact': {
      const spec = brief.wantedFacts.find((f) => f.key === call.key)
      if (!spec) return { ok: false, tool: call.tool, reason: `fact key not in brief: ${call.key}` }
      if (!factValueFits(spec, call.value)) return { ok: false, tool: call.tool, reason: `value does not fit ${spec.type}` }
      break
    }
    case 'instruct_step': {
      if (!brief.selfHelp.some((s) => s.id === call.stepId))
        return { ok: false, tool: call.tool, reason: `step not in brief: ${call.stepId}` }
      break
    }
    case 'report_step_result': {
      if (!brief.selfHelp.some((s) => s.id === call.stepId))
        return { ok: false, tool: call.tool, reason: `step not in brief: ${call.stepId}` }
      if (!ctx.instructedSteps.has(call.stepId))
        return { ok: false, tool: call.tool, reason: `step was never instructed: ${call.stepId}` }
      break
    }
    case 'capture_still':
    case 'start_clip': {
      if (call.evidenceId !== undefined) {
        const ev = brief.wantedEvidence.find((e) => e.id === call.evidenceId)
        const kind = call.tool === 'capture_still' ? 'still' : 'clip'
        if (!ev) return { ok: false, tool: call.tool, reason: `evidence not in brief: ${call.evidenceId}` }
        if (ev.kind !== kind) return { ok: false, tool: call.tool, reason: `evidence ${ev.id} is a ${ev.kind}` }
      }
      break
    }
    default:
      break
  }
  return { ok: true, call }
}

// ---------------------------------------------------------------------------------------------
// Client messages
// ---------------------------------------------------------------------------------------------

const base64 = (maxBytes: number) =>
  z
    .string()
    .max(Math.ceil((maxBytes * 4) / 3) + 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'not base64')

export function clientMessageSchema(limits: { maxFrameBytes: number; maxStillBytes: number; maxClipBytes: number; maxTextChars: number }) {
  return z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('hello'),
      sessionToken: z.string().min(16).max(200),
      consent: z.strictObject({ recording: z.boolean(), geminiLive: z.boolean().optional() }),
      capabilities: z.strictObject({ camera: z.boolean(), microphone: z.boolean() }),
    }),
    z.strictObject({
      type: z.literal('audio_format'),
      encoding: z.literal('pcm16'),
      sampleRate: z.number().int(),
      channels: z.literal(1),
    }),
    z.strictObject({
      type: z.literal('frame'),
      sceneChanged: z.boolean().optional(),
      detail: z.strictObject({ box: boxSchema, jpegBase64: base64(Math.min(48_000, limits.maxFrameBytes)) }).optional(),
      ts: z.number().finite(),
      width: z.number().int().min(16).max(4096),
      height: z.number().int().min(16).max(4096),
      jpegBase64: base64(limits.maxFrameBytes),
    }),
    z.strictObject({
      type: z.literal('point'),
      mode: z.enum(['point', 'circle']),
      source: z.enum(['hand', 'pointer']),
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      box: boxSchema.optional(),
      ts: z.number().finite(),
      width: z.number().int().min(16).max(4096),
      height: z.number().int().min(16).max(4096),
      jpegBase64: base64(limits.maxFrameBytes),
    }),
    z.strictObject({ type: z.literal('camera'), on: z.boolean() }),
    z.strictObject({ type: z.literal('choice'), id: z.string().max(32) }),
    z.strictObject({ type: z.literal('text'), text: z.string().trim().min(1).max(limits.maxTextChars) }),
    z.strictObject({ type: z.literal('end') }),
    z.strictObject({
      type: z.literal('still'),
      captureId: z.string().max(64),
      width: z.number().int().min(16).max(8192),
      height: z.number().int().min(16).max(8192),
      jpegBase64: base64(limits.maxStillBytes),
    }),
    z.strictObject({ type: z.literal('turn_end') }),
    z.strictObject({
      type: z.literal('clip'),
      captureId: z.string().max(64),
      mime: z.string().max(80),
      durationMs: z.number().int().min(0).max(120_000),
      dataBase64: base64(limits.maxClipBytes),
    }),
  ])
}

export type ClientMessageParse = { ok: true; message: LiveClientMessage } | { ok: false; reason: string }

export function parseClientMessage(
  raw: unknown,
  schema: ReturnType<typeof clientMessageSchema>,
): ClientMessageParse {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, reason: `${issue?.path.join('.') || '-'} ${issue?.message ?? ''}`.trim() }
  }
  return { ok: true, message: parsed.data as LiveClientMessage }
}

// ---------------------------------------------------------------------------------------------
// Brief
// ---------------------------------------------------------------------------------------------

const factSpecSchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9_.-]{1,64}$/i),
  type: z.enum(['enum', 'boolean', 'number', 'text']),
  options: z.array(z.string().max(64)).max(30).optional(),
  description: z.string().max(300),
})

export const briefSchema = z.strictObject({
  caseRef: z.string().min(1).max(100),
  language: z.string().regex(/^[a-z]{2}(-[A-Za-z]{2,4})?$/),
  category: z.string().max(64).nullable(),
  trigger: z.enum(['guest_called', 'clarify_recording', 'assistant_suggested']),
  openPoints: z.array(z.string().max(300)).max(10),
  recentChat: z.array(z.strictObject({ role: z.enum(['guest', 'agent']), text: z.string().min(1).max(300) })).max(8).optional(),
  wantedFacts: z.array(factSpecSchema).max(30),
  knownFacts: z.array(z.strictObject({ key: z.string().max(64), value: factValueSchema })).max(50),
  selfHelp: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9_.-]{1,64}$/i),
        instruction: z.string().min(1).max(400),
        successCheck: z.string().max(300).optional(),
      }),
    )
    .max(10),
  wantedEvidence: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9_.-]{1,64}$/i),
        description: z.string().max(300),
        kind: z.enum(['still', 'clip']),
        required: z.boolean(),
        hint: z.string().max(300).optional(),
      }),
    )
    .max(12),
  reference: z
    .array(z.strictObject({ mediaRef: z.string().max(200), room: z.string().max(60).optional(), label: z.string().max(120).optional(), cleaningComparisonApproved: z.literal(true).optional() }))
    .max(12),
  limits: z.strictObject({
    maxSeconds: z.number().int().min(30).max(3600),
    maxStills: z.number().int().min(0).max(30),
    maxClipSeconds: z.number().int().min(1).max(60),
  }),
})

export function boxIsValid(box: LiveBox): boolean {
  return boxSchema.safeParse(box).success
}

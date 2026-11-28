import { checkWifiTicket } from '../../wifi/ticket'
import type { EngineDeps, EngineIo, EventEnvelope, EventPayload, NewEvent, PayloadOf, WorldState } from '@core/contracts'
import { prepareStoredPhoto } from './photo-metadata'
import { createContext, errorKind, type IoContext } from './context'
import { createContractorIntake } from './contractor-intake'
import { perceiveExternal } from './external'
import { perceiveGuestMedia, prepareGuestMedia, storeGuestMedia } from './guest-media'
import { createFfmpegTools, createPreparingTools, type CommandRunner, type MediaTools } from './media-tools'
import { mirror } from './mirror'
import { performOutbound, performVerification } from './outbound'
import { perceiveCorrection, perceiveGuestMessage, perceiveHistory } from './perceive-text'
import { interpretStaffAnswer } from './staff-answer'
import { performSystemAction } from './system-actions'
import { checkVerification } from './verification'

/**
 * Engine I/O: where stored events meet models, media, messaging and verification. Every method turns outside
 * work into events and never throws; the loop (src/server/engine) appends what it returns.
 */

export interface EngineIoOptions {
  /** ffmpeg by default. Tests pass their own. */
  mediaTools?: MediaTools
  preparePhoto?: typeof prepareStoredPhoto
  /** Runs ffmpeg for the default tools. Tests inject one so that no ffmpeg starts. */
  ffmpegRunner?: CommandRunner
}

/** ffmpeg, cut to the policy's video length whatever length an upload declared. */
function defaultMediaTools(deps: EngineDeps, runner: CommandRunner | undefined): MediaTools {
  const maxVideoSeconds = deps.policyRules.media.maxVideoSeconds
  return createFfmpegTools(runner === undefined ? { maxVideoSeconds } : { maxVideoSeconds, runner })
}

function is<T extends EventPayload['type']>(event: EventEnvelope, type: T): event is EventEnvelope<PayloadOf<T>> {
  return event.payload.type === type
}

async function perceive(ctx: IoContext, event: EventEnvelope, world: WorldState): Promise<NewEvent[]> {
  if (is(event, 'ticket.created')) {
    const ticket = world.tickets[event.payload.ticketId]
    return ticket ? checkWifiTicket(ticket, world, ctx.deps) : []
  }
  if (is(event, 'guest.message_received')) return event.payload.arrivalReply ? [] : perceiveGuestMessage(ctx, event, world)
  if (is(event, 'case.history_imported')) return perceiveHistory(ctx, event, world)
  if (is(event, 'plan.correction_requested')) return perceiveCorrection(ctx, event, event.payload.caseId, event.payload.text, world)
  if (is(event, 'guest.media_received')) return perceiveGuestMedia(ctx, event, world)
  if (is(event, 'external.message_received')) return perceiveExternal(ctx, event, world)
  return []
}

async function perform(ctx: IoContext, event: EventEnvelope, world: WorldState): Promise<NewEvent[]> {
  if (is(event, 'outbound.requested')) return performOutbound(ctx, event, world)
  if (is(event, 'verification.requested')) return performVerification(ctx, event, world)
  if (is(event, 'system_action.requested')) return performSystemAction(ctx, event, world)
  return []
}

/** Last line of defence: whatever goes wrong inside, the loop gets a result. */
async function guarded<T>(ctx: IoContext, what: string, event: { type: string } | undefined, work: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await work()
  } catch (error) {
    ctx.deps.logger.error(`engine io: ${what} failed`, { eventType: event?.type, error: errorKind(error) })
    return fallback
  }
}

/**
 * The engine I/O plus what the engine may do with an upload before its serial queue: the ffmpeg work. Not part
 * of the EngineIo contract; an engine that is given a plain EngineIo simply prepares nothing.
 */
export interface EngineIoWithPreparation extends EngineIo {
  prepareGuestMedia(input: { bytes: Uint8Array; declaredMime: string; kind: 'photo' | 'video' | 'audio'; durationSeconds?: number }): Promise<number | void>
}

export function createEngineIoWith(deps: EngineDeps, options: EngineIoOptions = {}): EngineIoWithPreparation {
  // One ffmpeg at a time, whether it runs ahead of the queue or inside it.
  const tools = createPreparingTools(options.mediaTools ?? defaultMediaTools(deps, options.ffmpegRunner))
  const ctx = createContext(deps, tools)
  const intake = createContractorIntake(ctx)
  const preparePhoto = options.preparePhoto ?? prepareStoredPhoto
  const photos = new WeakMap<object, { bytes: Uint8Array; mime: string }>()
  return {
    async prepareGuestMedia(input) {
      if (input.kind !== 'photo') return prepareGuestMedia(ctx, tools.prepare, input)
      if (input.bytes.length > deps.policyRules.media.maxUploadBytes) return
      const checked = deps.security.uploadValidator.validate(input)
      if (!checked.ok) return
      const prepared = await preparePhoto(input.bytes, checked.mime)
      if (!prepared) return -1
      photos.set(input, prepared)
      return prepared.bytes.length
    },
    perceive: (event, world) => guarded(ctx, 'perceive', event.payload, () => perceive(ctx, event, world), []),
    perform: (event, world) => guarded(ctx, 'perform', event.payload, () => perform(ctx, event, world), []),
    mirror: (batch, world) => guarded(ctx, 'mirror', undefined, () => mirror(ctx, batch, world), []),
    intakeContractorMessages: (messages, world) => guarded(ctx, 'contractor intake', undefined, () => intake(messages, world), []),
    storeGuestMedia: (input, world) => guarded(ctx, 'media upload', undefined, () => storeGuestMedia(ctx, input, world, photos.get(input)), { ok: false, reason: 'storage_failed' }),
    checkVerification: (input, world) => guarded(ctx, 'verification check', undefined, () => checkVerification(ctx, input, world), { ok: false, reason: 'failed', events: [] }),
    interpretStaffAnswer: (input, world) =>
      guarded(ctx, 'staff answer', undefined, () => interpretStaffAnswer(ctx, input, world), {
        answerText: typeof input.text === 'string' ? input.text : '',
        understoodAs: '',
        suggestedStore: { as: 'none', scopeLevel: 'case' },
      }),
  }
}

export function createEngineIo(deps: EngineDeps): EngineIoWithPreparation {
  return createEngineIoWith(deps)
}

export { createFfmpegTools }
export type { CommandRunner, MediaTools, ToolResult } from './media-tools'

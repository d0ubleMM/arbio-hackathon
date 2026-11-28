import type { EngineDeps, EngineIo, EventEnvelope, EventPayload, NewEvent, PayloadOf, WorldState } from '@core/contracts'
import { createContext, errorKind, type IoContext } from './context'
import { createContractorIntake } from './contractor-intake'
import { perceiveExternal } from './external'
import { perceiveGuestMedia, storeGuestMedia } from './guest-media'
import { createFfmpegTools, type CommandRunner, type MediaTools } from './media-tools'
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
  if (is(event, 'guest.message_received')) return perceiveGuestMessage(ctx, event, world)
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

export function createEngineIoWith(deps: EngineDeps, options: EngineIoOptions = {}): EngineIo {
  const ctx = createContext(deps, options.mediaTools ?? defaultMediaTools(deps, options.ffmpegRunner))
  const intake = createContractorIntake(ctx)
  return {
    perceive: (event, world) => guarded(ctx, 'perceive', event.payload, () => perceive(ctx, event, world), []),
    perform: (event, world) => guarded(ctx, 'perform', event.payload, () => perform(ctx, event, world), []),
    mirror: (batch, world) => guarded(ctx, 'mirror', undefined, () => mirror(ctx, batch, world), []),
    intakeContractorMessages: (messages, world) => guarded(ctx, 'contractor intake', undefined, () => intake(messages, world), []),
    storeGuestMedia: (input, world) => guarded(ctx, 'media upload', undefined, () => storeGuestMedia(ctx, input, world), { ok: false, reason: 'storage_failed' }),
    checkVerification: (input, world) => guarded(ctx, 'verification check', undefined, () => checkVerification(ctx, input, world), { ok: false, reason: 'failed', events: [] }),
    interpretStaffAnswer: (input, world) =>
      guarded(ctx, 'staff answer', undefined, () => interpretStaffAnswer(ctx, input, world), {
        answerText: typeof input.text === 'string' ? input.text : '',
        understoodAs: '',
        suggestedStore: { as: 'none', scopeLevel: 'case' },
      }),
  }
}

export function createEngineIo(deps: EngineDeps): EngineIo {
  return createEngineIoWith(deps)
}

export { createFfmpegTools }
export type { CommandRunner, MediaTools, ToolResult } from './media-tools'

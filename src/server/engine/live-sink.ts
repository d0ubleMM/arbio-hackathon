import type {
  CaseId,
  EventEnvelope,
  LiveInspectionResult,
  LiveProgressEvent,
  LiveSessionSink,
  Logger,
  MediaId,
  MediaStore,
  MessageId,
  NewEvent,
  UploadValidator,
  WorldState,
} from '@core/contracts'
import { confirmedReplacement } from '@core/service-recovery/guest-offers'
import { prepareStoredPhoto } from './io/photo-metadata'
import { describeError } from './util'
import { canReviewCompletedWork, createCleaningComparison, type CleaningComparisonDeps } from './live-cleaning-reference'

/** The part of the engine the live sink talks to (an EngineHandle is one). */
export interface LiveSinkHost {
  world(): WorldState
  eventsOfCase(caseId: CaseId): EventEnvelope[]
  submit(events: NewEvent[], when?: (world: WorldState) => boolean): Promise<EventEnvelope[]>
  completeLiveSession(result: LiveInspectionResult): Promise<void>
}

export interface LiveSinkOptions {
  media: MediaStore
  cleaningComparison?: CleaningComparisonDeps
  uploadValidator: UploadValidator
  logger: Logger
  /**
   * The engine, looked up when the sink is used. The live service needs the sink before the engine exists
   * (it is one of the engine's deps), so the composition root passes () => engine.
   */
  host: () => LiveSinkHost | undefined
}

const LIVE_ACTOR = { kind: 'agent', component: 'live' } as const

function requireHost(options: LiveSinkOptions): LiveSinkHost {
  const host = options.host()
  if (host === undefined) throw new Error('the engine is not ready yet')
  return host
}

/**
 * How results of a live session enter the case: stills and clips are validated, stored as media of the case
 * (origin live_session) and announced with guest.media_received; the finished result becomes events through
 * the decision module. caseRef in the brief is the case id (the engine sets it so).
 */
export function createLiveSink(options: LiveSinkOptions): LiveSessionSink {
  const { media, logger, cleaningComparison } = options

  return {
    replacementRemedy(caseRef, sessionId) {
      const c = options.host()?.world().cases[caseRef as CaseId]
      if (c?.liveSession?.status === 'started' && c.liveSession.sessionId === sessionId) return confirmedReplacement(c)
    },
    ...(cleaningComparison && {
      canReviewCompletedWork: (caseRef: string, sessionId: string) =>
        canReviewCompletedWork(cleaningComparison, options.host()?.world(), caseRef as CaseId, sessionId),
      compareCleanliness: createCleaningComparison(cleaningComparison, media, options.uploadValidator, () => options.host()?.world()),
    }),
    async guestVoiceTurn(turn, active) {
      const host = requireHost(options)
      const caseId = turn.caseRef as CaseId
      const c = host.world().cases[caseId]
      if (!c || c.liveSession?.sessionId !== turn.sessionId || !active()) return 'discarded'
      const messageId = turn.messageId as MessageId
      const saved = await host.submit([{ actor: { kind: 'guest', reservationId: c.reservationId }, payload: {
        type: 'guest.message_received', caseId, messageId, via: 'live_session', voiceSource: 'call', serviceReply: false,
        text: turn.text, mediaIds: [], voiceEmotion: turn.emotion,
      } }], world => {
        const current = world.cases[caseId]
        return active() && !!current && current.reservationId === c.reservationId && current.unitId === c.unitId &&
          !host.eventsOfCase(caseId).some(({payload}) => payload.type === 'guest.message_received' && payload.messageId === messageId) && current.liveSession?.status === 'started' && current.liveSession.sessionId === turn.sessionId
      })
      if (!saved.length) return 'discarded'
      return saved.some(({payload}) => payload.type === 'case.handed_over' && payload.caseId === caseId) ? 'handover' : 'accepted'
    },

    async storeMedia(input): Promise<{ mediaRef: string }> {
      const host = requireHost(options)
      const caseId = input.caseRef as CaseId
      const caseState = host.world().cases[caseId]
      if (caseState === undefined || caseState.liveSession?.status !== 'started') throw new Error('no live session is running for this case')
      const checked = options.uploadValidator.validate({ bytes: input.bytes, declaredMime: input.mime, kind: input.kind })
      if (!checked.ok) throw new Error(`live media refused: ${checked.reason}`)
      // A still is stored like an uploaded photo: without whatever metadata the capturing device wrote.
      const prepared = input.kind === 'photo' ? await prepareStoredPhoto(input.bytes, checked.mime) : {bytes:input.bytes, mime:checked.mime}
      if (!prepared) throw new Error('live photo could not be prepared')
      const {bytes, mime} = prepared
      const stored = await media.put({ bytes, mime, kind: input.kind, origin: 'live_session', capturedLive: true, caseId })
      // Not awaited: the session goes on while the engine works through the media in its queue.
      host
        .submit([
          {
            actor: LIVE_ACTOR,
            payload: {
              type: 'guest.media_received',
              caseId,
              mediaId: stored.id,
              kind: stored.kind,
              origin: 'live_session',
              mime: stored.mime,
              bytes: stored.bytes,
              sha256: stored.sha256,
              capturedLive: true,
              ...(stored.durationSeconds === undefined ? {} : { durationSeconds: stored.durationSeconds }),
            },
          },
        ])
        .catch((error: unknown) => logger.error('live sink: media event not stored', { caseId, error: describeError(error) }))
      return { mediaRef: stored.id }
    },

    async loadMedia(mediaRef: string): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
      const id = mediaRef as MediaId
      const meta = await media.getMeta(id)
      if (meta === undefined) return undefined
      const bytes = await media.read(id)
      return bytes === undefined ? undefined : { bytes, mime: meta.mime }
    },

    progress(event: LiveProgressEvent): void {
      logger.info('live session progress', { type: event.type, sessionId: event.sessionId })
    },

    async completed(result: LiveInspectionResult): Promise<void> {
      await requireHost(options).completeLiveSession(result)
    },
  }
}

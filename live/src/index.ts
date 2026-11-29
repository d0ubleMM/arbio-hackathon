/**
 * Live inspection engine: public entry point.
 *
 *   const live = createLiveInspection({ sink, config: configFromEnv(), logger })
 *   attachLiveWebSocket(httpServer, live, { allowedOrigins: ['https://app.example'] })
 *   const { sessionToken } = await live.create(brief)   // hand the token to the guest's page
 */
import type { BrainFactory, LiveConfig, LiveMediaRoom, LiveSessionSink, Logger, VoiceIn, VoiceOut } from './types.ts'
import { consoleLogger } from './types.ts'
import { configFromEnv } from './config.ts'
import { LiveInspectionManager } from './service.ts'
import { createMockBrain } from './brain/mock.ts'
import { localSpeechReady, transcribeLocally } from '../../src/adapters/gradium/local-stt.ts'
import { geminiConversation } from './brain/conversation.ts'
import { createGeminiBrain } from './brain/gemini.ts'
import { createMockVoiceIn, createMockVoiceOut } from './voice/mock.ts'
import { createGradiumVoiceOut } from './voice/gradium.ts'
import { createLocalVoiceIn } from './voice/local.ts'

export type * from './types.ts'
export { attachLiveWebSocket, originAllowed } from './ws.ts'
export { attachRoomAudioWebSocket } from './room-socket.ts'
export { createLiveAssets, HAND_MODEL_URL, type LiveAsset } from './assets.ts'
export { configFromEnv, defaultConfig } from './config.ts'
export { LiveInspectionManager } from './service.ts'
export { createMockBrain } from './brain/mock.ts'
export { createMockVoiceIn, createMockVoiceOut } from './voice/mock.ts'
export { consoleLogger, silentLogger } from './types.ts'

export interface CreateLiveInspectionOptions {
  sink: LiveSessionSink
  config?: LiveConfig
  logger?: Logger
  /** Override single parts (tests, other providers). */
  brainFactory?: BrainFactory
  recognizeEmotion?: import('./voice/local.ts').RecognizeGuestPcm
  voiceIn?: VoiceIn
  voiceOut?: VoiceOut
  /** Optional media room (Vonage Video adapter from src/adapters/vonage-video). Without it nothing changes. */
  room?: LiveMediaRoom
}

export function createLiveInspection(opts: CreateLiveInspectionOptions): LiveInspectionManager {
  const config = opts.config ?? configFromEnv()
  const logger = opts.logger ?? consoleLogger()
  const brainFactory: BrainFactory =
    opts.brainFactory ??
    (config.brain === 'gemini' && config.gemini
      ? (brief) => createGeminiBrain(brief, config.gemini!, logger)
      : (brief) => createMockBrain(brief))
  const localWhisper = localSpeechReady(config.localWhisper) ? config.localWhisper : undefined
  const voiceIn = opts.voiceIn ?? (config.brain === 'mock' && config.voice === 'mock' && !localWhisper
    ? createMockVoiceIn()
    : createLocalVoiceIn(localWhisper, undefined, opts.recognizeEmotion))
  const voiceOut =
    opts.voiceOut ??
    (config.voice === 'gradium' && config.gradium ? createGradiumVoiceOut(config.gradium, logger) : createMockVoiceOut({ msPerChar: config.mockMsPerChar }))
  // Explicit voice/brain overrides also drive the standalone inspection and latency harnesses.
  const native = config.brain === 'gemini' && !opts.brainFactory && !opts.voiceIn && !opts.voiceOut ? config.realtime : undefined
  logger.info('live inspection ready', { brain: config.brain, voiceIn: voiceIn.name, voiceOut: voiceOut.name, model: native?.model ?? config.gemini?.model ?? '-', room: opts.room ? 'yes' : 'no' })
  return new LiveInspectionManager({ config, sink: opts.sink, logger, parts: { brainFactory, voiceIn, voiceOut, ...(native ? { openConversation: geminiConversation(native, undefined, localWhisper
      ? (pcm, lang, signal) => transcribeLocally(localWhisper, pcm, lang, { sampleRate: 24_000, signal }) : undefined) } : {}), ...(opts.room ? { room: opts.room } : {}) } })
}

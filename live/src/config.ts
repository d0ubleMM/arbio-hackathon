import type { LiveConfig } from './types.ts'

/** Defaults for the live engine. Keys come only from the environment and are never logged. */
export function defaultConfig(overrides: Partial<LiveConfig> = {}): LiveConfig {
  const base: LiveConfig = {
    brain: 'mock',
    voice: 'mock',
    tokenTtlSeconds: 15 * 60,
    resumeGraceSeconds: 60,
    helloTimeoutMs: 10_000,
    brainTimeoutMs: 15_000,
    observeEveryMs: 900,
    watchWindowMs: 25_000,
    captureTimeoutMs: 12_000,
    roomConnectTimeoutMs: 45_000,
    verifyEvidence: false,
    fillerAfterMs: 800,
    recordRoom: false,
    retentionDays: 0,
    stopRetryBaseMs: 1000,
    tickMs: 1_000,
    mockMsPerChar: 55,
    limits: {
      maxFrameBytes: 400_000,
      maxStillBytes: 6_000_000,
      maxClipBytes: 12_000_000,
      maxTextChars: 500,
      framesPerSecond: 4,
      messagesPerSecond: 40,
      audioBytesPerSecond: 48_000,
      maxViolations: 50,
    },
  }
  return { ...base, ...overrides, limits: { ...base.limits, ...(overrides.limits ?? {}) } }
}

function pick(env: NodeJS.ProcessEnv, name: string): string {
  return (env[name] ?? '').trim()
}

/** Reads the configuration from environment variables (see .env.example). */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env, overrides: Partial<LiveConfig> = {}): LiveConfig {
  const geminiKey = pick(env, 'GEMINI_API_KEY')
  const gradiumKey = pick(env, 'GRADIUM_API_KEY')
  const localModel = pick(env, 'LOCAL_WHISPER_MODEL')
  const wantBrain = pick(env, 'LIVE_BRAIN') || 'auto'
  const wantVoice = pick(env, 'LIVE_VOICE') || 'auto'

  const brain: LiveConfig['brain'] =
    wantBrain === 'gemini' || (wantBrain === 'auto' && geminiKey) ? 'gemini' : 'mock'
  const voice: LiveConfig['voice'] =
    wantVoice === 'gradium' || (wantVoice === 'auto' && gradiumKey) ? 'gradium' : 'mock'

  if (brain === 'gemini' && !geminiKey) throw new Error('LIVE_BRAIN=gemini needs GEMINI_API_KEY')
  if (voice === 'gradium' && !gradiumKey) throw new Error('LIVE_VOICE=gradium needs GRADIUM_API_KEY')

  return defaultConfig({
    brain,
    voice,
    ...(brain === 'gemini' && pick(env, 'GEMINI_LIVE_ENABLED') !== '0'
      ? { realtime: { apiKey: geminiKey, model: pick(env, 'GEMINI_MODEL_REALTIME') || 'gemini-3.8-live' } } : {}),
    ...(localModel ? { localWhisper: { modelPath: localModel, executable: pick(env, 'LOCAL_WHISPER_BIN') || undefined } } : {}),
    verifyEvidence: pick(env, 'LIVE_VERIFY_EVIDENCE') === '1',
    recordRoom: pick(env, 'LIVE_RECORD_ROOM') === '1',
    ...(Number(pick(env, 'LIVE_RETENTION_DAYS')) > 0 ? { retentionDays: Math.floor(Number(pick(env, 'LIVE_RETENTION_DAYS'))) } : {}),
    ...(pick(env, 'LIVE_FILLER_MS') ? { fillerAfterMs: Math.max(0, Number(pick(env, 'LIVE_FILLER_MS')) || 0) } : {}),
    gemini: geminiKey
      ? {
          apiKey: geminiKey,
          // Team default (research 2026-11-28): gemini-4-hydrogen, GA, multimodal, function calling.
          // Gemini 4 rejects thinking level MINIMAL and ignores temperature; LOW keeps it interactive.
          // Faster and cheaper alternative: GEMINI_MODEL_LIVE_BRAIN=gemini-3.5-flash-lite (MINIMAL thinking).
          model: pick(env, 'GEMINI_MODEL_LIVE_BRAIN') || 'gemini-4-hydrogen',
          visualModel: pick(env, 'GEMINI_MODEL_LIVE_VISION') || pick(env, 'GEMINI_MODEL_LIVE_BRAIN') || 'gemini-3.5-flash-lite',
          // Bounding boxes (box_2d, 0..1000) are documented on gemini-4-hydrogen.
          boxModel: pick(env, 'GEMINI_MODEL_BOXES') || 'gemini-3.5-flash-lite', // same boxes, 3x faster (dev/latency.ts, 28.11.)
          thinkingLevel: pick(env, 'GEMINI_THINKING_LEVEL') || (/^gemini-4/.test(pick(env, 'GEMINI_MODEL_LIVE_BRAIN') || 'gemini-4') ? 'LOW' : ''),
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          timeoutMs: 12_000,
        }
      : undefined,
    gradium: gradiumKey
      ? {
          apiKey: gradiumKey,
          voiceId: pick(env, 'GRADIUM_VOICE_ID'),
          ttsModel: pick(env, 'GRADIUM_TTS_MODEL') || 'default',
          sttUrl: 'wss://api.gradium.ai/api/speech/asr',
          ttsUrl: 'wss://api.gradium.ai/api/speech/tts',
          turnHorizonIndex: 1,
          turnThreshold: 0.7,
        }
      : undefined,
    ...overrides,
  })
}

/**
 * What this adapter relies on in Gradium's API. Every value was read on 2026-11-28 from the page named next
 * to it. Nothing could be tried against the live service (no key at build time), so where two official
 * sources disagree, the choice and its reason are written down here. Change values here, not at call sites.
 */

/** https://docs.gradium.ai/api-reference/introduction ("Server URL"). The sockets use the same host with wss. */
export const GRADIUM_BASE_URL = 'https://api.gradium.ai/api'

/** The only place the key is ever put (https://docs.gradium.ai/api-reference/introduction, "Authentication"). */
export const API_KEY_HEADER = 'x-api-key'

/**
 * REST paths for one finished recording or text, tried in this order.
 *
 * The first entry is the documented path (https://docs.gradium.ai/api-reference/openapi.json). The second is
 * the one Gradium's own tested scripts call (github.com/gradium-ai/skills, gradium-api/SKILL.md). The docs
 * call the first with "curl -L", which suggests it may only forward to the second. A redirect is never
 * followed, because the key header would travel with it: the adapter moves on to the next entry of its own
 * list instead and remembers which one answered.
 */
export const TRANSCRIBE_PATHS: readonly string[] = ['/speech/asr', '/post/speech/asr']
export const SYNTHESIZE_PATHS: readonly string[] = ['/speech/tts', '/post/speech/tts']

/** https://docs.gradium.ai/guides/websocket-lifecycle ("Endpoints"). */
export const STT_SOCKET_PATH = '/speech/asr'
export const TTS_SOCKET_PATH = '/speech/tts'

export const GRADIUM_PROVIDER = 'gradium'
/** "default" is the current production model of both products (text-to-speech guide, "Model selection"). */
export const DEFAULT_MODEL = 'default'

/** Raw PCM rates both sockets take as "pcm_<rate>" (https://docs.gradium.ai/guides/limits, audio formats). */
export const PCM_RATES = [8000, 16000, 22050, 24000, 44100, 48000] as const
export type PcmRate = (typeof PCM_RATES)[number]

/** The speech-to-text model works at 24 kHz in steps of 80 ms and asks for chunks of that length. */
export const STT_NATIVE_RATE: PcmRate = 24000
export const FRAME_SECONDS = 0.08

/**
 * Values the docs list for delay_in_frames (turn-taking recipe). Other numbers between 7 and 56 may work,
 * but only these are named on every page.
 */
export const DELAY_FRAMES = [7, 8, 10, 12, 14, 16, 20, 24, 32, 36, 48] as const

/**
 * Context the model waits for before it emits a word, in 80 ms frames. 16 is what Gradium's tested batch
 * script pins and what its docs call the balanced value. It is always sent explicitly: the server default
 * differs between REST and socket, and timestamps lead the audio by delay x 80 ms.
 */
export const STT_DELAY_FRAMES = 16

/**
 * When the speaker is taken to have finished: the probability of staying silent for the next two seconds is
 * above 0.7 (the policy of Gradium's tested client; the docs start at 0.5) in two steps in a row. Kept on
 * the careful side because people slow down when they dictate digits.
 */
export const TURN_DETECTION = { horizonSeconds: 2, threshold: 0.7, consecutiveSteps: 2 } as const

/** Longest session, REST and socket alike (limits page; 300 s until the release of 2026-09-02). */
export const SESSION_MAX_SECONDS = 3000
/** Default ceiling for one recording: far above any voice note, and it bounds memory and credits (2 per second). */
export const STT_MAX_AUDIO_SECONDS = 600
/** Largest input accepted at all, checked before anything is converted or sent. */
export const STT_MAX_INPUT_BYTES = 128 * 1024 * 1024
/** Keyword boosting takes up to 500 single tokens; 3 is the recommended strength (transcription settings). */
export const STT_MAX_KEYWORDS = 500
export const STT_KEYWORD_BOOST = 3

/**
 * Characters per text-to-speech session on the free plan. A longer session fails with "Session is too long,
 * please upgrade your plan. [1008]". Paid plans have no cap; the docs recommend the same split at sentence
 * boundaries for long texts anyway (https://docs.gradium.ai/guides/limits, per-plan session limits).
 */
export const TTS_SESSION_CHAR_LIMIT = 1500
/** A runaway text would burn credits (1 per character); spoken replies are far shorter. */
export const TTS_MAX_TOTAL_CHARS = 9000
/** Rate of streamed speech. The model generates 48 kHz; half of it is plenty for a voice and halves the traffic. */
export const TTS_STREAM_RATE: PcmRate = 24000
/** "wav" and bare "pcm" come at this rate (text-to-speech guide, "Setup Parameters"). */
export const TTS_NATIVE_RATE: PcmRate = 48000

/**
 * Voices used when neither the call, the options nor the configuration name one.
 *   de  Lorena  aBNlTApBeOlVKa23  "German · Young Adult · Female"  gradium.ai/voices/library/standard-german
 *   en  Harper  4SZHfMpw-p46Ywgs  "English · Adult · Female"       gradium.ai/voices/library/general-american
 * Each is the featured voice of its page and also appears among the flagship voices listed at
 * docs.livekit.io/agents/models/tts/gradium. Nobody on this project has heard them yet: choose by ear in
 * Gradium Studio and set GRADIUM_VOICE_ID (one voice for everything) or options.voices (one per language).
 * French, Spanish and Portuguese texts are read by the English voice until a voice is configured for them.
 */
export const DEFAULT_VOICES = { de: 'aBNlTApBeOlVKa23', en: '4SZHfMpw-p46Ywgs' } as const

export const TIMEOUTS = {
  /** One REST call, including the upload and the whole answer. */
  requestMs: 120_000,
  connectMs: 10_000,
  /** Longest silence of the text-to-speech socket between two messages. */
  idleMs: 30_000,
  /** How long the speech-to-text socket may take to confirm the end of the audio. */
  endMs: 10_000,
  /** How long to wait for "flushed" before a turn is closed with the words received so far. */
  flushMs: 1_500,
  ffmpegMs: 60_000,
} as const

/** Upper bounds for what the provider may send back in one REST answer. */
export const MAX_TRANSCRIPT_RESPONSE_BYTES = 8 * 1024 * 1024
export const MAX_SPEECH_RESPONSE_BYTES = 64 * 1024 * 1024

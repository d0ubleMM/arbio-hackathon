/**
 * Facts about the Gradium API that this adapter relies on, each with the page it was read from
 * (all read on 2026-11-28). Change them here, not in the call sites.
 */

/**
 * REST base URL (https://docs.gradium.ai/api-reference/introduction). The socket URL is the same with wss.
 * "https://eu.api.gradium.ai/api" is the same API pinned to EU clusters (https://docs.gradium.ai/guides/data-residency);
 * pass it as options.baseUrl once the organisation has opted in.
 */
export const GRADIUM_BASE_URL = 'https://api.gradium.ai/api'

/** POST = one finished file, WebSocket = live audio (https://docs.gradium.ai/api-reference/endpoint/stt-post). */
export const SPEECH_TO_TEXT_PATH = '/speech/asr'
/** POST = one finished text (https://docs.gradium.ai/api-reference/endpoint/tts-post). */
export const TEXT_TO_SPEECH_PATH = '/speech/tts'

/** The only header the key is ever placed in (https://docs.gradium.ai/api-reference/introduction#authentication). */
export const API_KEY_HEADER = 'x-api-key'

export const GRADIUM_PROVIDER = 'gradium'
/** "default" selects the current production model on both endpoints; the prefix keeps the audit trail readable. */
export const SPEECH_TO_TEXT_MODEL = 'stt/default'
export const TEXT_TO_SPEECH_MODEL = 'tts/default'

/** Languages both models support (https://docs.gradium.ai/guides/transcription-settings#languages). */
export const GRADIUM_LANGUAGES = ['en', 'fr', 'de', 'es', 'pt'] as const
export type GradiumLanguage = (typeof GRADIUM_LANGUAGES)[number]

/**
 * Default voices by language, used when neither the call nor the configuration names a voice.
 *   de  Annika  Standard German; the customer-service voice in the comparison on
 *               https://gradium.ai/blog/more-than-1000-voices
 *   en  Taylor  "A warm and efficient American adult voice that fits perfectly for automated customer
 *               support", from the voice catalogue in https://docs.gradium.ai/api-reference/openapi.json
 * These are the same two voices the guest playback in guest-speech.ts uses, so that a guest hears one
 * assistant voice everywhere; change them together. GRADIUM_VOICE_ID overrides both.
 * Other languages use the English voice (Gradium voices read all five languages, with an accent).
 */
export const DEFAULT_VOICES: Readonly<Record<'de' | 'en', string>> = {
  de: 'p6Uutkyi3j2iNAUu',
  en: 'EfuzJVuTmw_mA7PC',
}

/**
 * Characters per text-to-speech session on the free plan; a longer session fails with "Session is too long,
 * please upgrade your plan. [1008]". Paid plans have no cap, and the docs recommend the same split at
 * sentence boundaries for long texts (https://docs.gradium.ai/guides/limits#per-plan-session-limits).
 */
export const TTS_MAX_CHARS_PER_REQUEST = 1500
/** Guard against a runaway text burning credits (1 credit per character); far above any spoken reply. */
export const TTS_MAX_TOTAL_CHARS = 6000

/** Longest speech-to-text session in seconds, REST and socket alike (https://docs.gradium.ai/guides/limits). */
export const STT_MAX_AUDIO_SECONDS = 3000
/** Largest recording accepted for transcription before anything is converted or sent. */
export const STT_MAX_INPUT_BYTES = 100 * 1024 * 1024

/**
 * What ffmpeg converts unsupported containers to before upload: 24 kHz mono 16-bit, the vendor's own recipe
 * ("ffmpeg -i input.mp4 -ar 24000 -ac 1 out.wav", gradium-ai/skills, gradium-speech-to-text).
 */
export const STT_UPLOAD_SAMPLE_RATE = 24000

/**
 * Raw PCM rates the socket takes as "pcm_<rate>" (https://docs.gradium.ai/guides/speech-to-text#setup-parameters).
 * Audio at any other rate is resampled to STREAM_FALLBACK_RATE before it is sent.
 */
export const PCM_SAMPLE_RATES = [8000, 16000, 22050, 24000, 44100, 48000] as const
export const STREAM_FALLBACK_RATE = 24000
/** The server works in 80 ms steps and recommends chunks of that length. */
export const STREAM_FRAME_MS = 80

/**
 * Rate of synthesised audio. The model generates 48 kHz; 24 kHz halves what a phone has to download and
 * is what the other voice paths of this project use. Must be one of PCM_SAMPLE_RATES.
 */
export const TTS_SAMPLE_RATE = 24000

export const FFMPEG_TIMEOUT_MS = 60_000

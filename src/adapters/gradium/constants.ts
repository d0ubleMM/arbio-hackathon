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

/**
 * POST = one finished file, WebSocket = live audio (https://docs.gradium.ai/api-reference/endpoint/stt-post).
 * This is the documented path and the default for both. Gradium's own tested scripts (gradium-ai/skills,
 * gradium-api/SKILL.md, August 2026) post files to SPEECH_TO_TEXT_PATH_SKILLS instead; the file path is
 * configurable (options.speechToTextPath) so that switching needs no code change. The socket always uses
 * the documented path.
 */
export const SPEECH_TO_TEXT_PATH = '/speech/asr'
export const SPEECH_TO_TEXT_PATH_SKILLS = '/post/speech/asr'
/** POST = one finished text (https://docs.gradium.ai/api-reference/endpoint/tts-post). Same ambiguity as above. */
export const TEXT_TO_SPEECH_PATH = '/speech/tts'
export const TEXT_TO_SPEECH_PATH_SKILLS = '/post/speech/tts'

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
 * Values of delay_in_frames that Gradium's pages list (https://docs.gradium.ai/guides/transcription-settings);
 * the range 7 to 56 is documented, but only these discrete values are named. More delay = more context =
 * better accuracy, at the cost of latency. The REST default is much larger than the documented 10
 * (gradium-ai/skills, gradium-speech-to-text/SKILL.md), so it is always sent explicitly.
 */
export const DELAY_IN_FRAMES_VALUES = [7, 8, 10, 12, 14, 16, 20, 24, 32, 36, 48] as const
/** 16 to 24 recommended for accuracy on recorded speech (research note R3a). */
export const DEFAULT_DELAY_IN_FRAMES = 16
/**
 * Timestamps run ahead of the audio by about delay_in_frames x 80 ms (same SKILL.md: the same file at delay
 * 10 and 40 shifted by 2.4 s). Every start/stop time is corrected by delay x FRAME_SECONDS.
 */
export const FRAME_SECONDS = 0.08

/**
 * Rate of synthesised audio. The model generates 48 kHz; 24 kHz halves what a phone has to download and
 * is what the other voice paths of this project use. Must be one of PCM_SAMPLE_RATES.
 */
export const TTS_SAMPLE_RATE = 24000

export const FFMPEG_TIMEOUT_MS = 60_000

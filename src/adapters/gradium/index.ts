/**
 * Gradium adapter: hearing (speech to text) and speaking (text to speech) behind the SpeechToText and
 * TextToSpeech ports, plus the local helpers around them. The guest voice playback of the "Gradium guest
 * voice" team (guest-*.ts, local-stt.ts) lives in the same directory and is imported from its own files.
 */
export { createGradiumSpeechToText, modelConfig } from './stt'
export type { GradiumSpeechToText, GradiumStreamOptions, GradiumTranscript } from './stt'
export { createGradiumTextToSpeech } from './tts'
export { toVoiceNote } from './voice-note'
export type { VoiceNote, VoiceNoteOptions } from './voice-note'
export { createLocalSpeechToText } from './offline-stt'
export type { LocalSpeechToTextOptions, LocalTranscriber } from './offline-stt'
export { GradiumError, isGradiumError } from './errors'
export type { GradiumErrorKind } from './errors'
export type { GradiumAdapterOptions, WebSocketConstructorLike, WebSocketLike } from './options'
export type { FfmpegRunner, FfmpegResult, FfmpegLimits } from './ffmpeg'
export { createFfmpegRunner } from './ffmpeg'
export type { TimedSegment } from './timing'
export { splitForSpeech } from './text'
export {
  DEFAULT_VOICES,
  GRADIUM_BASE_URL,
  GRADIUM_LANGUAGES,
  SPEECH_TO_TEXT_PATH,
  SPEECH_TO_TEXT_PATH_SKILLS,
  TEXT_TO_SPEECH_PATH,
  TEXT_TO_SPEECH_PATH_SKILLS,
} from './constants'

/**
 * Runtime configuration, read once from the environment by loadConfig (src/server/config.ts).
 * A partner block is undefined when its key is missing; the server then uses the mock adapter for it
 * (only allowed when demoMode is true) and says so in the start-up log.
 */
export interface GeminiConfig {
  apiKey: string
  /** Fast multimodal model for classification, fact extraction and decisions. */
  modelFast: string
  /** Stronger model for media comparison and video. */
  modelStrong: string
  /** Model for closed-choice decisions (Decisions API). Falls back to modelFast with a schema if unset. */
  modelDecision?: string
  /** Native image generation model for staff Desk artwork. */
  modelImage?: string
}

export interface GradiumConfig {
  apiKey: string
  voiceId?: string
  /** e.g. https://eu.api.gradium.ai/api. Default: the adapter's documented base URL. */
  baseUrl?: string
  /** REST path of file transcription; Gradium's own scripts use /post/speech/asr (GRADIUM_STT_PATH). */
  speechToTextPath?: string
  textToSpeechPath?: string
}

export interface VonageConfig {
  applicationId: string
  /** Path to the application's private key file. The key itself is never placed in the environment. */
  privateKeyPath: string
  apiKey?: string
  apiSecret?: string
  /** Secret used to verify signed webhooks. */
  signatureSecret?: string
  /** The WhatsApp sender number (sandbox number or the company's own). */
  whatsappNumber: string
  sandbox: boolean
}

export interface ClickHouseConfig {
  url: string
  username: string
  password: string
  database: string
}

export interface TavilyConfig {
  apiKey: string
  /** Brand to manufacturer domains for manual lookups, e.g. { Vaillant: ['vaillant.de'] }. Extends the built-in map. */
  manufacturerDomains?: Record<string, readonly string[]>
}

export interface LocalModelConfig {
  /** Base URL of an OpenAI-compatible or Ollama endpoint on this machine or network. */
  url: string
  model: string
  api?: 'openai' | 'ollama'
  /** Hosts allowed besides localhost and private networks. */
  allowedHosts?: string[]
  apiKey?: string
  timeoutMs?: number
}

/** Speech to text on this machine (whisper.cpp), for audio that must not leave the building. */
export interface LocalWhisperConfig {
  /** LOCAL_WHISPER_MODEL */
  modelPath: string
  /** LOCAL_WHISPER_BIN; default whisper-cli on PATH. */
  executable?: string
}

export interface FeatureFlags {
  liveInspection: boolean
  voiceCall: boolean
  externalLookup: boolean
  localDecisionModel: boolean
  mediaAuthenticity: boolean
}

export interface AppConfig {
  guestHelpPhone?: string
  port: number
  /** Public HTTPS base URL of this server (tunnel). Used for webhooks and signed media links. */
  publicBaseUrl: string
  dataDir: string
  demoMode: boolean
  secrets: {
    /** Signs guest tokens, sessions and media links. At least 32 bytes of entropy. */
    app: string
    /** Keys the pseudonyms in the analytics store. */
    pseudonym: string
    staffPasscode: string
    /** Independent authenticator key for sensitive staff voice confirmations, when configured. */
    staffVoiceTotp?: string
  }
  gemini?: GeminiConfig
  gradium?: GradiumConfig
  vonage?: VonageConfig
  /** Verify v2 credentials are independent of the Messages sender and webhook credentials. */
  vonageVerify?: VonageConfig
  clickhouse?: ClickHouseConfig
  tavily?: TavilyConfig
  localModel?: LocalModelConfig
  localWhisper?: LocalWhisperConfig
  features: FeatureFlags
}

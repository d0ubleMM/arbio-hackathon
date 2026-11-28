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
}

export interface GradiumConfig {
  apiKey: string
  voiceId?: string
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
}

export interface LocalModelConfig {
  /** Base URL of an OpenAI-compatible or Ollama endpoint on this machine or network. */
  url: string
  model: string
}

export interface FeatureFlags {
  liveInspection: boolean
  voiceCall: boolean
  externalLookup: boolean
  localDecisionModel: boolean
  mediaAuthenticity: boolean
}

export interface AppConfig {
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
  }
  gemini?: GeminiConfig
  gradium?: GradiumConfig
  vonage?: VonageConfig
  clickhouse?: ClickHouseConfig
  tavily?: TavilyConfig
  localModel?: LocalModelConfig
  features: FeatureFlags
}

import { FileState, GoogleGenAI } from '@google/genai'
import { GeminiError } from './errors'

/**
 * The narrow port between this adapter and the Gemini API: exactly the calls the adapter makes, in the
 * wire shape of the Interactions API and the Decisions API. The default implementation wraps the
 * @google/genai SDK; tests inject a fake.
 *
 * Confirmed against the official documentation (aistudio.google.com/docs, read 2026-11-28) and against
 * the installed SDK 3.6.1 with a recording fetch:
 * - Interactions: POST {base}/v1/interactions, the SDK default since the November 2026 releases.
 * - Decisions: POST {base}/v1beta/decisions, beta only, so the version is set per call.
 * - Files: resumable upload to {base}/upload/v1/files, then GET until the file is ACTIVE.
 */

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'
export type MediaResolution = 'low' | 'medium' | 'high'

/** The subset of JSON Schema that structured output supports and this adapter uses. */
export interface JsonSchema {
  type?: string | string[]
  description?: string
  enum?: (string | number)[]
  properties?: Record<string, JsonSchema>
  required?: string[]
  additionalProperties?: boolean
  items?: JsonSchema
}

export interface TextPart {
  type: 'text'
  text: string
}

export interface ImagePart {
  type: 'image'
  mime_type: string
  /** Base64. Exactly one of data and uri is set. */
  data?: string
  uri?: string
}

export interface VideoPart {
  type: 'video'
  mime_type: string
  data?: string
  uri?: string
  resolution?: MediaResolution
  /** content_layers: which parts of the video the model gets (default would be frames and audio). */
  processing?: { type: 'static'; fps: number; content_layers?: ('frames' | 'audio' | 'transcript')[] }
}

export type InputPart = TextPart | ImagePart | VideoPart

export interface InteractionRequest {
  model: string
  system_instruction: string
  input: InputPart[]
  response_format: { type: 'text'; mime_type: 'application/json'; schema: JsonSchema }
  generation_config?: { thinking_level: ThinkingLevel }
  /** Always false: the provider does not keep the request or the answer (default would be 55 days). */
  store: false
}

export interface InteractionResult {
  /** 'completed' for a full answer; 'incomplete' when the output was cut off. */
  status?: string
  text?: string
}

export interface ImageInteractionRequest {
  model: string
  input: string
  response_format: {
    type: 'image'
    aspect_ratio?: '1:1'
    image_size?: '512' | '1K'
  }
  /** Always false: the provider does not keep the request or the generated image. */
  store: false
}

export interface ImageInteractionResult {
  /** 'completed' for a full answer; 'incomplete' when the output was cut off. */
  status?: string
  image?: {
    data?: string
    mimeType?: string
  }
}

export interface ChoiceQuestion {
  type: 'choice'
  instructions: string
  /** Option key to description. The API sorts keys alphabetically; ties go to the first key. */
  criteria: Record<string, string>
}

export interface DecisionRequest {
  model: string
  input: string
  questions: Record<string, ChoiceQuestion>
}

export interface DecisionResult {
  /** Untrusted: validated by the caller. */
  answers?: unknown
}

export interface UploadedFile {
  name: string
  uri: string
}

export interface CallOptions {
  signal: AbortSignal
}

export interface UploadOptions extends CallOptions {
  /**
   * Called with the provider's name of the file as soon as the file exists there, which is before it can
   * be used and before uploadFile resolves. Whoever uploads must be able to delete the file also when the
   * wait for its processing ends with the deadline or with a failure.
   */
  onCreated?: (name: string) => void
}

export interface GeminiApi {
  createInteraction(request: InteractionRequest, options: CallOptions): Promise<InteractionResult>
  createDecision(request: DecisionRequest, options: CallOptions): Promise<DecisionResult>
  /** Optional: native image generation via the Interactions API (Nano Banana models). */
  createImageInteraction?(request: ImageInteractionRequest, options: CallOptions): Promise<ImageInteractionResult>
  /** Optional: without it large media is sent inline. Resolves once the file can be used in a request. */
  uploadFile?(file: { bytes: Uint8Array; mimeType: string }, options: UploadOptions): Promise<UploadedFile>
  deleteFile?(name: string, options: CallOptions): Promise<void>
}

/** Pinned so that neither GOOGLE_GEMINI_BASE_URL nor GOOGLE_GENAI_API_VERSION can redirect the key. */
const BASE_URL = 'https://generativelanguage.googleapis.com'
/** The Interactions API takes text, image and video input parts only in v1beta (v1 rejects 'text'; checked 2026-11-28). */
const INTERACTIONS_VERSION = 'v1beta'
const DECISIONS_VERSION = 'v1beta'
const FILE_POLL_MS = 1000

/**
 * Retry and deadline live in runtime.ts, not in the SDK. By default the SDK retries 5xx four times with
 * backoff, and in an offline probe of 3.6.1 the per-call timeout_ms of interactions.create never fired
 * while automatic continuation was on. An AbortSignal is honoured on every path, so that is what we pass.
 */
const NO_SDK_RETRY = { strategy: 'none' } as const

/**
 * The SDK object holds the API key as a plain property, so it stays inside this closure and is never
 * returned, stored on an object or logged.
 */
export function createSdkGeminiApi(apiKey: string, fetchImpl: typeof fetch = fetch): GeminiApi {
  const providerFetch: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== BASE_URL || url.username || url.password) throw new GeminiError('invalid_response')
    return fetchImpl(input, { ...init, redirect: 'error' })
  }
  const sdk = new GoogleGenAI({
    apiKey,
    vertexai: false,
    apiVersion: INTERACTIONS_VERSION,
    httpOptions: { baseUrl: BASE_URL, fetch: providerFetch },
  })

  return {
    async createInteraction(request, { signal }) {
      const result = await sdk.interactions.create(request, { signal, retries: NO_SDK_RETRY })
      return { status: result.status, text: result.output_text }
    },

    async createDecision(request, { signal }) {
      const result = await sdk.decisions.create({ ...request, api_version: DECISIONS_VERSION }, { signal, retries: NO_SDK_RETRY })
      return { answers: result.answers }
    },

    async createImageInteraction(request, { signal }) {
      const result = await sdk.interactions.create(request, { signal, retries: NO_SDK_RETRY })
      const output = result.output_image
      return {
        status: result.status,
        ...(output === undefined ? {} : { image: { data: output.data, mimeType: output.mime_type } }),
      }
    },

    async uploadFile(file, { signal, onCreated }) {
      const blob = new Blob([copyToArrayBuffer(file.bytes)], { type: file.mimeType })
      let current = await sdk.files.upload({ file: blob, config: { mimeType: file.mimeType, abortSignal: signal } })
      // From here on the file is at the provider, whatever happens to the wait below.
      if (current.name !== undefined) onCreated?.(current.name)
      while (current.state === FileState.PROCESSING && current.name !== undefined) {
        await pause(FILE_POLL_MS, signal)
        current = await sdk.files.get({ name: current.name, config: { abortSignal: signal } })
      }
      // The provider could not process the file (typically a container or codec it does not take).
      if (current.state === FileState.FAILED) throw new GeminiError('bad_request', { code: 'file_processing_failed' })
      if (current.state !== FileState.ACTIVE || current.name === undefined || current.uri === undefined) {
        throw new GeminiError('invalid_response')
      }
      return { name: current.name, uri: current.uri }
    },

    async deleteFile(name, { signal }) {
      await sdk.files.delete({ name, config: { abortSignal: signal } })
    },
  }
}

/** Blob needs an ArrayBuffer-backed view; the bytes may sit in a shared or larger buffer. */
function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(copy).set(bytes)
  return copy
}

/** Resolves after `ms`, or rejects as soon as the signal aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new GeminiError('timeout'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new GeminiError('timeout'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

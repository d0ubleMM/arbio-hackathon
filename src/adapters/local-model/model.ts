import { z } from 'zod'
import type { AdapterDeps, DecisionContext, DecisionModel, LocalModelConfig, ModelDecision } from '@core/contracts'
import { isCloudModelName, resolveEndpoint, type LocalModelApi } from './endpoint'
import { LocalModelError } from './errors'
import { parseDecision } from './parse'
import { buildMessages, decisionJsonSchema, type ChatMessage } from './prompt'

/**
 * DECISION MODEL ON THE TEAM'S OWN MACHINE (extension, behind the feature flag localDecisionModel).
 *
 * Speaks to an OpenAI-compatible chat completions endpoint (LM Studio, llama.cpp, vLLM, Ollama under /v1)
 * or to Ollama's own /api/chat. The model gets the numbered menu and the redacted context and answers with
 * JSON; output is constrained to a JSON schema where the server can do that. See endpoint.ts for what keeps
 * the conversation in the building and parse.ts for how the answer is validated.
 */

export type JsonMode = 'schema' | 'object' | 'none'

/** LocalModelConfig plus the hints the contract does not carry yet. */
export interface LocalModelSettings extends LocalModelConfig {
  /** Which API the server speaks. Detected from the URL when absent. */
  api?: LocalModelApi
  /** Host names (without port) that count as inside although they are not localhost or a private address. */
  allowedHosts?: string[]
  /** For local servers that insist on a bearer token. It is only ever sent to the checked local URL. */
  apiKey?: string
  /** Default 8000. */
  timeoutMs?: number
  /** Strongest JSON constraint to ask for. A server that refuses it gets the next weaker one. Default "schema". */
  jsonMode?: JsonMode
}

interface HttpReply {
  status: number
  /** Parsed JSON, or undefined if the body was not JSON. */
  body: unknown
}

const DEFAULT_TIMEOUT_MS = 8000
/** How long a server that is not known to be Ollama may take to answer the "where does this model run" question. */
const PROBE_TIMEOUT_MS = 2000
const MAX_REPLY_CHARS = 1_000_000
/** Enough for the answer object; bounds the time a model can spend writing. */
const MAX_OUTPUT_TOKENS = 512
const JSON_MODES: readonly JsonMode[] = ['schema', 'object', 'none']

const OpenAiReply = z.object({ choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })).min(1) })
const OllamaReply = z.object({ message: z.object({ content: z.string() }) })
const RemoteMarkers = z.object({ remote_host: z.string().nullish(), remote_model: z.string().nullish() })

function requireModelName(model: unknown): string {
  const name = typeof model === 'string' ? model.trim() : ''
  if (name === '' || name.length > 200 || /\p{C}/u.test(name)) throw new LocalModelError('invalid_config', 'the model name is missing or malformed')
  if (isCloudModelName(name)) throw new LocalModelError('model_not_local', 'the model name denotes a cloud model, which would send the conversation out')
  return name
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300
}

/** Ollama marks answers and descriptions of models that it only relays to another host. */
function servedElsewhere(body: unknown): boolean {
  const markers = RemoteMarkers.safeParse(body)
  return markers.success && [markers.data.remote_host, markers.data.remote_model].some(value => typeof value === 'string' && value !== '')
}

function openAiContent(body: unknown): string | undefined {
  const reply = OpenAiReply.safeParse(body)
  return reply.success ? (reply.data.choices[0]?.message.content ?? undefined) : undefined
}

function ollamaContent(body: unknown): string | undefined {
  const reply = OllamaReply.safeParse(body)
  return reply.success ? reply.data.message.content : undefined
}

function childOf(parent: AbortSignal): AbortController {
  const child = new AbortController()
  if (parent.aborted) child.abort()
  else parent.addEventListener('abort', () => child.abort(), { once: true })
  return child
}

export function createLocalDecisionModel(config: LocalModelSettings, deps: AdapterDeps): DecisionModel {
  const model = requireModelName(config.model)
  // Throws for a URL outside the building: the adapter cannot even be constructed with one.
  const endpoint = resolveEndpoint(config.url, { api: config.api, allowedHosts: config.allowedHosts })
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const timeoutMs = Math.min(120_000, Math.max(1, config.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' }
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`

  let firstJsonMode = Math.max(0, JSON_MODES.indexOf(config.jsonMode ?? 'schema'))
  let locality: 'unchecked' | 'local' | 'remote' = 'unchecked'

  function remoteModelError(): LocalModelError {
    return new LocalModelError('model_not_local', 'the server relays this model to another host, the conversation would leave the building')
  }

  async function postJson(url: string, payload: unknown, signal: AbortSignal): Promise<HttpReply> {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
        // A local server must not be able to bounce the conversation to another host.
        redirect: 'error',
      })
      const text = await response.text()
      if (text.length > MAX_REPLY_CHARS) throw new LocalModelError('invalid_response', 'the answer of the server is too large')
      return { status: response.status, body: parseJson(text) }
    } catch (error) {
      if (error instanceof LocalModelError) throw error
      if (signal.aborted) throw new LocalModelError('timeout', 'the request was given up')
      throw new LocalModelError('network', 'the local model server could not be reached')
    }
  }

  /**
   * Asks the server where the model runs. An Ollama server must answer; any other server does not know
   * the question, and its silence or error means there is nothing to learn.
   */
  async function relaysToAnotherHost(signal: AbortSignal): Promise<boolean> {
    const mustAnswer = endpoint.api === 'ollama'
    const probe = childOf(signal)
    const timer = mustAnswer ? undefined : setTimeout(() => probe.abort(), PROBE_TIMEOUT_MS)
    try {
      const reply = await postJson(endpoint.showUrl, { model }, probe.signal)
      if (isSuccess(reply.status)) return servedElsewhere(reply.body)
      if (mustAnswer) throw new LocalModelError('http_error', `the model check was answered with status ${reply.status}`, reply.status)
      return false
    } catch (error) {
      if (mustAnswer || signal.aborted) throw error
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  async function ensureModelRunsHere(signal: AbortSignal): Promise<void> {
    if (locality === 'local') return
    if (locality === 'unchecked') locality = (await relaysToAnotherHost(signal)) ? 'remote' : 'local'
    if (locality === 'remote') {
      deps.logger.error('local decision model refused: the model is not served from this machine', { code: 'model_not_local' })
      throw remoteModelError()
    }
  }

  function requestBody(mode: JsonMode, messages: ChatMessage[], schema: Record<string, unknown>): Record<string, unknown> {
    if (endpoint.api === 'ollama') {
      const body: Record<string, unknown> = { model, messages, stream: false, think: false, options: { temperature: 0, num_predict: MAX_OUTPUT_TOKENS } }
      if (mode !== 'none') body.format = mode === 'schema' ? schema : 'json'
      return body
    }
    const body: Record<string, unknown> = { model, messages, temperature: 0, max_tokens: MAX_OUTPUT_TOKENS, stream: false }
    if (mode === 'schema') body.response_format = { type: 'json_schema', json_schema: { name: 'agent_decision', strict: true, schema } }
    if (mode === 'object') body.response_format = { type: 'json_object' }
    return body
  }

  function contentOf(body: unknown): string {
    if (endpoint.api === 'ollama' && servedElsewhere(body)) {
      locality = 'remote'
      throw remoteModelError()
    }
    const content = endpoint.api === 'ollama' ? ollamaContent(body) : openAiContent(body)
    if (content === undefined || content.trim() === '') throw new LocalModelError('invalid_response', 'the server answered without a message')
    return content
  }

  /** Asks with the strongest JSON constraint first and steps down when the server refuses the request as malformed. */
  async function chat(messages: ChatMessage[], schema: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    let reply: HttpReply = { status: 0, body: undefined }
    for (let index = firstJsonMode; index < JSON_MODES.length; index += 1) {
      const mode = JSON_MODES[index] ?? 'none'
      reply = await postJson(endpoint.chatUrl, requestBody(mode, messages, schema), signal)
      if (isSuccess(reply.status)) {
        if (index !== firstJsonMode) deps.logger.info('local decision model: weaker JSON mode in use', { mode })
        firstJsonMode = index
        return contentOf(reply.body)
      }
      if (reply.status !== 400 && reply.status !== 422) break
    }
    throw new LocalModelError('http_error', `the server answered with status ${reply.status}`, reply.status)
  }

  async function run(context: DecisionContext, signal: AbortSignal): Promise<ModelDecision> {
    await ensureModelRunsHere(signal)
    const content = await chat(buildMessages(context), decisionJsonSchema(context), signal)
    return parseDecision(content, context)
  }

  return {
    ref: { provider: 'local', model },

    async decide(context) {
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const expired = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new LocalModelError('timeout', `no decision within ${timeoutMs} ms`))
          controller.abort()
        }, timeoutMs)
      })
      try {
        if (context.allowed.length === 0) throw new LocalModelError('empty_menu', 'there is nothing to choose from')
        return await Promise.race([run(context, controller.signal), expired])
      } catch (error) {
        const expected = error instanceof LocalModelError
        const failure = expected ? error : new LocalModelError('invalid_response', 'unexpected failure while deciding')
        // Only the kind of an unexpected error is logged; its message could carry text from the conversation.
        const cause = expected ? undefined : error instanceof Error ? error.name : typeof error
        deps.logger.warn('local decision model failed', { code: failure.code, status: failure.status, cause })
        throw failure
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

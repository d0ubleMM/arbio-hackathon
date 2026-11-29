import type { AdapterDeps, GeminiConfig, Logger } from '@core/contracts'
import { createSdkGeminiApi, pause } from './client'
import type { GeminiApi, InputPart, InteractionRequest, InteractionResult, JsonSchema, ThinkingLevel } from './client'
import { GeminiError, toGeminiError } from './errors'
import { createFfmpegTranscoder } from './transcode'
import type { Transcoder } from './transcode'

/**
 * Everything a call needs besides its own prompt: the client, the models, the limits. Built once per
 * adapter instance. It holds no API key (that stays inside the client's closure).
 */

export type TaskName =
  | 'classify'
  | 'extract_facts'
  | 'analyze_media'
  | 'cleaning_comparison'
  | 'contractor_message'
  | 'staff_answer'
  | 'ticket_draft'
  | 'ticket_symbol'
  | 'external_message'
  | 'decision'
  | 'decision_topic'
  | 'media_upload'
  | 'media_transcode'

export interface GeminiTimeouts {
  /** Text calls and decisions. */
  textMs: number
  /** The model call that looks at photos or video. */
  mediaMs: number
  /** Uploading media that is too large to send inline, including the provider's processing. */
  uploadMs: number
  /** Re-encoding a rejected video with ffmpeg. */
  transcodeMs: number
}

/** Optional third parameter of both factories. Everything in it is for tests and for tuning on site. */
export interface GeminiOverrides {
  /** Replaces the SDK-backed client. */
  client?: GeminiApi
  /** Replaces global fetch inside the SDK-backed client. deps.fetch does the same. */
  fetch?: typeof fetch
  timeouts?: Partial<GeminiTimeouts>
  /** Pause before the one retry after a network error or 5xx. */
  retryDelayMs?: number
  thinking?: { text?: ThinkingLevel; media?: ThinkingLevel }
  /** Re-encodes a video the API rejected. Default: ffmpeg from PATH. null switches the retry off. */
  transcode?: Transcoder | null
}

export interface Runtime {
  api: GeminiApi
  logger: Logger
  now: () => Date
  models: { fast: string; strong: string; decision?: string; image?: string }
  timeouts: GeminiTimeouts
  retryDelayMs: number
  thinking: { text: ThinkingLevel; media: ThinkingLevel }
  /** Models that rejected thinking_level; later calls leave it out. */
  thinkingRejected: Set<string>
  /** Undefined: a rejected video is not re-encoded. */
  transcode?: Transcoder
}

const DEFAULT_TIMEOUTS: GeminiTimeouts = { textMs: 10_000, mediaMs: 45_000, uploadMs: 60_000, transcodeMs: 60_000 }
const DEFAULT_RETRY_DELAY_MS = 400

export function createRuntime(config: GeminiConfig, deps: AdapterDeps, overrides: GeminiOverrides = {}): Runtime {
  const clock = deps.clock
  return {
    api: overrides.client ?? createSdkGeminiApi(config.apiKey, overrides.fetch ?? deps.fetch),
    logger: deps.logger,
    now: clock ? () => clock.now() : () => new Date(),
    models: { fast: config.modelFast, strong: config.modelStrong, decision: config.modelDecision || undefined, image: config.modelImage || undefined },
    timeouts: { ...DEFAULT_TIMEOUTS, ...overrides.timeouts },
    retryDelayMs: overrides.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    // 'low' is the lowest level every current model accepts ('minimal' is rejected by Gemini 4). Media
    // analysis is on the guest's waiting path as well, so it is interactive too; tune it via overrides.
    thinking: { text: overrides.thinking?.text ?? 'low', media: overrides.thinking?.media ?? 'low' },
    thinkingRejected: new Set(),
    transcode: overrides.transcode === null ? undefined : (overrides.transcode ?? createFfmpegTranscoder()),
  }
}

export interface Policy {
  timeoutMs: number
  retryDelayMs: number
}

/**
 * Runs `attempt` under one deadline for the whole call. A network error or a 5xx is retried once if the
 * deadline allows; a timeout is not retried. The deadline does not depend on the client honouring the
 * abort signal: the race ends the call either way.
 */
export async function withPolicy<T>(policy: Policy, attempt: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new GeminiError('timeout'))
    }, policy.timeoutMs)
  })
  const work = attemptTwice(policy, attempt, controller.signal)
  // After a timeout the abandoned attempt still settles; its rejection must not surface as unhandled.
  work.catch(() => undefined)
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

async function attemptTwice<T>(policy: Policy, attempt: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await attempt(signal)
  } catch (first) {
    const failure = toGeminiError(first)
    if (!isRetryable(failure) || signal.aborted) throw failure
  }
  await pause(policy.retryDelayMs, signal)
  try {
    return await attempt(signal)
  } catch (second) {
    throw toGeminiError(second)
  }
}

function isRetryable(failure: GeminiError): boolean {
  return failure.kind === 'network' || failure.kind === 'server'
}

export interface JsonCall {
  /** Checked before each provider submission, including retries after a consent change. */
  active?: () => boolean
  task: TaskName
  model: string
  /** The fixed instruction block of the task. */
  system: string
  input: InputPart[]
  schema: JsonSchema
  timeoutMs: number
  thinking: ThinkingLevel
}

/**
 * One structured-output call. Returns the parsed JSON, still untrusted. Throws GeminiError; nothing
 * about the content of the request or the answer is logged.
 */
export async function generateJson(runtime: Runtime, call: JsonCall): Promise<unknown> {
  const started = runtime.now().getTime()
  try {
    const policy = { timeoutMs: call.timeoutMs, retryDelayMs: runtime.retryDelayMs }
    const result = await withPolicy(policy, (signal) => interact(runtime, call, signal))
    const value = parseAnswer(result)
    runtime.logger.info('gemini call ok', { task: call.task, model: call.model, ms: elapsed(runtime, started) })
    return value
  } catch (error) {
    throw logFailure(runtime, call.task, call.model, error, started)
  }
}

export function logFailure(runtime: Runtime, task: TaskName, model: string, error: unknown, started: number): GeminiError {
  const failure = toGeminiError(error)
  runtime.logger.warn('gemini call failed', {
    task,
    model,
    kind: failure.kind,
    status: failure.status,
    code: failure.code,
    ms: elapsed(runtime, started),
  })
  return failure
}

function elapsed(runtime: Runtime, started: number): number {
  return runtime.now().getTime() - started
}

/** Sends the request; if the model does not offer thinking_level, sends it again without and remembers. */
async function interact(runtime: Runtime, call: JsonCall, signal: AbortSignal): Promise<InteractionResult> {
  const withThinking = !runtime.thinkingRejected.has(call.model)
  try {
    return await runtime.api.createInteraction(buildRequest(call, withThinking), { signal })
  } catch (error) {
    const failure = toGeminiError(error)
    if (!withThinking || failure.rejectedParameter !== 'thinking_level') throw failure
    runtime.thinkingRejected.add(call.model)
    return runtime.api.createInteraction(buildRequest(call, false), { signal })
  }
}

function buildRequest(call: JsonCall, withThinking: boolean): InteractionRequest {
  if (call.active && !call.active()) throw new GeminiError('invalid_response')
  const request: InteractionRequest = {
    model: call.model,
    system_instruction: call.system,
    input: call.input,
    response_format: { type: 'text', mime_type: 'application/json', schema: call.schema },
    store: false,
  }
  return withThinking ? { ...request, generation_config: { thinking_level: call.thinking } } : request
}

function parseAnswer(result: InteractionResult): unknown {
  // A missing status is tolerated (custom clients); any other status means no complete answer exists.
  if (result.status !== undefined && result.status !== 'completed') throw new GeminiError('invalid_response')
  if (typeof result.text !== 'string') throw new GeminiError('invalid_response')
  try {
    return JSON.parse(stripCodeFence(result.text))
  } catch {
    throw new GeminiError('invalid_response')
  }
}

/** Structured output returns bare JSON; a Markdown fence around it is the one deviation worth tolerating. */
function stripCodeFence(text: string): string {
  const match = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(text)
  return match?.[1] ?? text
}

/**
 * Perception answers with a safe result when the content cannot be used (unreadable answer, blocked by a
 * content filter). Everything else (timeout, network, quota, configuration) is rethrown: an outage is
 * not a judgement of the model and must not be recorded as one.
 */
export async function orSafe<T>(runtime: Runtime, task: TaskName, run: () => Promise<T>, safe: (failure: GeminiError) => T): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const failure = toGeminiError(error)
    if (failure.kind !== 'invalid_response' && failure.kind !== 'blocked') throw failure
    runtime.logger.warn('gemini output rejected, safe result used', { task, kind: failure.kind, code: failure.code })
    return safe(failure)
  }
}

/** For answers that parse as JSON but do not have the shape the task needs. */
export function rejectShape(): never {
  throw new GeminiError('invalid_response')
}

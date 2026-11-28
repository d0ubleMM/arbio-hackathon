import { describe, expect, it } from 'vitest'
import { GeminiError, toGeminiError } from './errors'
import { createRuntime, generateJson, orSafe, withPolicy } from './runtime'
import type { JsonCall } from './runtime'
import { TEST_API_KEY, TEST_CONFIG, answer, fakeApi, fakeDeps, hang, httpError } from './testkit'
import type { FakeApiScript } from './testkit'

const FAST = { timeoutMs: 1000, retryDelayMs: 1 }

function setup(script: FakeApiScript, timeouts = { textMs: 1000, mediaMs: 1000, uploadMs: 1000 }) {
  const api = fakeApi(script)
  const deps = fakeDeps()
  const runtime = createRuntime(TEST_CONFIG, deps, { client: api, timeouts, retryDelayMs: 1 })
  return { api, deps, runtime }
}

const CALL: Omit<JsonCall, 'timeoutMs'> = {
  task: 'classify',
  model: 'fast-model',
  system: 'FIXED INSTRUCTIONS',
  input: [{ type: 'text', text: 'the input' }],
  schema: { type: 'object', properties: { a: { type: 'integer' } }, required: ['a'] },
  thinking: 'low',
}

async function failure(promise: Promise<unknown>): Promise<GeminiError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof GeminiError) return error
    throw new Error(`expected a GeminiError, got ${String(error)}`)
  }
  throw new Error('expected a rejection')
}

describe('withPolicy: one deadline, one retry', () => {
  it('retries once after a network error', async () => {
    let calls = 0
    const result = await withPolicy(FAST, async () => {
      calls += 1
      if (calls === 1) throw new TypeError('fetch failed')
      return 'ok'
    })
    expect(result).toBe('ok')
    expect(calls).toBe(2)
  })

  it('retries once after a 5xx and gives up after the second', async () => {
    let calls = 0
    const error = await failure(
      withPolicy(FAST, async () => {
        calls += 1
        throw httpError(503, 'service_unavailable')
      }),
    )
    expect(calls).toBe(2)
    expect(error).toMatchObject({ kind: 'server', status: 503, code: 'service_unavailable' })
  })

  it.each([
    [400, 'bad_request'],
    [401, 'auth'],
    [402, 'billing'],
    [403, 'forbidden'],
    [404, 'bad_request'],
    [429, 'rate_limited'],
  ])('does not retry a %i', async (status, kind) => {
    let calls = 0
    const error = await failure(
      withPolicy(FAST, async () => {
        calls += 1
        throw httpError(status)
      }),
    )
    expect(calls).toBe(1)
    expect(error.kind).toBe(kind)
  })

  it('ends a hanging call at the deadline, aborts it and does not retry', async () => {
    let calls = 0
    let aborted = false
    const started = Date.now()
    const error = await failure(
      withPolicy({ timeoutMs: 40, retryDelayMs: 1 }, (signal) => {
        calls += 1
        signal.addEventListener('abort', () => (aborted = true))
        return new Promise(() => undefined)
      }),
    )
    expect(error.kind).toBe('timeout')
    expect(calls).toBe(1)
    expect(aborted).toBe(true)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('counts the retry against the same deadline', async () => {
    let calls = 0
    const error = await failure(
      withPolicy({ timeoutMs: 60, retryDelayMs: 1 }, (signal) => {
        calls += 1
        if (calls === 1) return Promise.reject(httpError(500))
        return hang<string>()(undefined, signal)
      }),
    )
    expect(calls).toBe(2)
    expect(error.kind).toBe('timeout')
  })

  it('does not start the retry when the deadline falls into the pause before it', async () => {
    let calls = 0
    const error = await failure(
      withPolicy({ timeoutMs: 30, retryDelayMs: 200 }, async () => {
        calls += 1
        throw new TypeError('fetch failed')
      }),
    )
    expect(calls).toBe(1)
    expect(error.kind).toBe('timeout')
  })
})

describe('generateJson', () => {
  it('sends the fixed block as system instruction, asks for JSON by schema and does not let the provider store anything', async () => {
    const { api, runtime } = setup({ interactions: [answer({ a: 1 })] })

    await expect(generateJson(runtime, { ...CALL, timeoutMs: 1000 })).resolves.toEqual({ a: 1 })
    expect(api.interactions).toEqual([
      {
        model: 'fast-model',
        system_instruction: 'FIXED INSTRUCTIONS',
        input: [{ type: 'text', text: 'the input' }],
        response_format: { type: 'text', mime_type: 'application/json', schema: CALL.schema },
        generation_config: { thinking_level: 'low' },
        store: false,
      },
    ])
  })

  it.each([
    ['text that is not JSON', { status: 'completed', text: 'Sure! Here is the answer: yes' }],
    ['a cut-off answer', { status: 'incomplete', text: '{"a":' }],
    ['a failed interaction', { status: 'failed', text: '{"a":1}' }],
    ['no text at all', { status: 'completed' }],
  ])('rejects %s as invalid_response', async (_name, result) => {
    const { runtime } = setup({ interactions: [result] })
    expect((await failure(generateJson(runtime, { ...CALL, timeoutMs: 1000 }))).kind).toBe('invalid_response')
  })

  it('tolerates a Markdown fence around the JSON', async () => {
    const { runtime } = setup({ interactions: [{ status: 'completed', text: '```json\n{"a":2}\n```' }] })
    await expect(generateJson(runtime, { ...CALL, timeoutMs: 1000 })).resolves.toEqual({ a: 2 })
  })

  it('drops thinking_level for a model that rejects it and remembers that', async () => {
    const { api, runtime } = setup({
      interactions: [
        () => {
          throw httpError(400, 'invalid_request', "The value 'low' is not supported for 'thinking_level'.")
        },
        answer({ a: 1 }),
      ],
    })

    await generateJson(runtime, { ...CALL, timeoutMs: 1000 })
    await generateJson(runtime, { ...CALL, timeoutMs: 1000 })

    expect(api.interactions.map((request) => request.generation_config)).toEqual([{ thinking_level: 'low' }, undefined, undefined])
  })

  it('does not treat another 400 as a thinking problem', async () => {
    const { api, runtime } = setup({
      interactions: [
        () => {
          throw httpError(400, 'invalid_request', 'Schema is too complex.')
        },
      ],
    })
    expect((await failure(generateJson(runtime, { ...CALL, timeoutMs: 1000 }))).kind).toBe('bad_request')
    expect(api.interactions).toHaveLength(1)
  })

  it('times out after the given limit', async () => {
    const { api, runtime } = setup({ interactions: [hang()] })
    const error = await failure(generateJson(runtime, { ...CALL, timeoutMs: 30 }))
    expect(error.kind).toBe('timeout')
    expect(api.interactions).toHaveLength(1)
  })

  it('logs what happened without the request, the answer, provider text or the key', async () => {
    const { deps, runtime } = setup({
      interactions: [
        () => {
          throw httpError(503, 'service_unavailable', 'echo of the guest message: my door code is 4711')
        },
      ],
    })

    await failure(generateJson(runtime, { ...CALL, input: [{ type: 'text', text: 'guest says the door code is 4711' }], timeoutMs: 1000 }))

    const logged = JSON.stringify(deps.logger.lines)
    expect(deps.logger.lines.at(-1)).toMatchObject({
      level: 'warn',
      message: 'gemini call failed',
      fields: { task: 'classify', model: 'fast-model', kind: 'server', status: 503, code: 'service_unavailable' },
    })
    expect(logged).not.toContain('4711')
    expect(logged).not.toContain('echo of the guest message')
    expect(logged).not.toContain(TEST_API_KEY)
  })
})

describe('toGeminiError', () => {
  it('keeps status and code but never the provider message or the original error', () => {
    const error = toGeminiError(httpError(400, 'invalid_request', 'your input "secret guest text" is invalid'))
    expect(error).toMatchObject({ name: 'GeminiError', kind: 'bad_request', status: 400, code: 'invalid_request' })
    expect(error.message).toBe('Gemini request failed: bad_request (status 400, code invalid_request)')
    expect(error.cause).toBeUndefined()
    expect(JSON.stringify(error) + error.stack).not.toContain('secret guest text')
  })

  it.each(['safety', 'jailbreak', 'prohibited_content', 'blocklist', 'content_blocked'])('maps the content filter code %s to blocked', (code) => {
    expect(toGeminiError(httpError(400, code))).toMatchObject({ kind: 'blocked', code })
  })

  it('reads the legacy error shape of the file API (JSON in the message)', () => {
    const legacy = Object.assign(new Error('{"error":{"code":503,"message":"busy","status":"UNAVAILABLE"}}'), { status: 503 })
    expect(toGeminiError(legacy)).toMatchObject({ kind: 'server', status: 503 })
  })

  it('treats errors without a status as network errors and an unexpected 200 as an invalid response', () => {
    expect(toGeminiError(new TypeError('fetch failed')).kind).toBe('network')
    expect(toGeminiError('boom').kind).toBe('network')
    expect(toGeminiError(Object.assign(new Error('200 Unexpected Content-Type'), { status: 200 })).kind).toBe('invalid_response')
  })

  it('maps 402 to billing and 403 to forbidden, with a fixed hint for the operator', () => {
    const billing = toGeminiError(httpError(402, 'payment_required', 'balance of account 123 is 0'))
    expect(billing).toMatchObject({ kind: 'billing', status: 402 })
    expect(billing.message).toContain('prepaid balance')
    expect(billing.message).not.toContain('account 123')

    const forbidden = toGeminiError(httpError(403, 'permission_denied'))
    expect(forbidden).toMatchObject({ kind: 'forbidden', status: 403, code: 'permission_denied' })
    expect(forbidden.message).toContain('Restrict the key to the Gemini API')
    expect(toGeminiError(httpError(403, 'FREE_TIER_VERIFICATION_REQUIRED'))).toMatchObject({ kind: 'forbidden', code: 'free_tier_verification_required' })
  })

  it('ignores a provider code that is not a plain identifier', () => {
    expect(toGeminiError(httpError(400, 'x"}{ injected')).code).toBeUndefined()
  })
})

describe('orSafe', () => {
  it('answers with the safe result for unusable content and rethrows outages', async () => {
    const { deps, runtime } = setup({})

    await expect(orSafe(runtime, 'classify', async () => Promise.reject(new GeminiError('invalid_response')), () => 'safe')).resolves.toBe('safe')
    await expect(orSafe(runtime, 'classify', async () => Promise.reject(new GeminiError('blocked', { code: 'safety' })), () => 'safe')).resolves.toBe('safe')
    for (const kind of ['timeout', 'network', 'server', 'rate_limited', 'auth', 'billing', 'forbidden', 'bad_request'] as const) {
      const error = await failure(orSafe(runtime, 'classify', async () => Promise.reject(new GeminiError(kind)), () => 'safe'))
      expect(error.kind).toBe(kind)
    }
    expect(deps.logger.lines.filter((line) => line.message.includes('safe result'))).toHaveLength(2)
  })
})

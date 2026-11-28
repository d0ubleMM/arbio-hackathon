import { describe, expect, it, vi } from 'vitest'
import type { ModuleManifest } from '@core/contracts'
import { createLocalDecisionModel, LocalModelError } from './index'
import type { LocalModelSettings } from './index'
import { createContext, createFakeFetch, createLogger, json, ollamaAnswer, openAiAnswer, type FakeHandler, type RecordedRequest } from './test-support'

const GOOD = '{"choice": 1, "confidence": 0.82, "rationale": "The location of the tap is still unknown."}'

function setup(config: Partial<LocalModelSettings>, handler: FakeHandler) {
  const fake = createFakeFetch(handler)
  const logger = createLogger()
  const model = createLocalDecisionModel({ url: 'http://localhost:1234/v1', model: 'gemma4', ...config }, { logger, fetch: fake.fetch })
  return { model, logger, requests: fake.requests }
}

function isShow(request: RecordedRequest): boolean {
  return request.url.endsWith('/api/show')
}

function chatRequests(requests: RecordedRequest[]): RecordedRequest[] {
  return requests.filter(request => !isShow(request))
}

async function codeOf(attempt: Promise<unknown>): Promise<string | undefined> {
  try {
    await attempt
    return undefined
  } catch (error) {
    if (error instanceof LocalModelError) return error.code
    throw error
  }
}

/** An OpenAI-compatible server that is not Ollama: it does not know /api/show. */
function openAiServer(answer: (request: RecordedRequest) => Response | Promise<Response>): FakeHandler {
  return request => (isShow(request) ? json({ error: 'Unexpected endpoint or method.' }, 404) : answer(request))
}

/** An Ollama server with a locally stored model. */
function ollamaServer(answer: (request: RecordedRequest) => Response | Promise<Response>): FakeHandler {
  return request => (isShow(request) ? json({ details: { family: 'gemma' }, capabilities: ['completion'] }) : answer(request))
}

describe('module manifest', () => {
  it('exports the factory under the contracted name and signature', () => {
    const entry: ModuleManifest['@adapters/local-model'] = { createLocalDecisionModel }
    expect(entry.createLocalDecisionModel).toBe(createLocalDecisionModel)
  })

  it('names the model it uses', () => {
    const { model } = setup({ model: ' qwen3:8b ' }, () => openAiAnswer(GOOD))
    expect(model.ref).toEqual({ provider: 'local', model: 'qwen3:8b' })
  })
})

describe('OpenAI-compatible request shape', () => {
  it('posts a chat completion with a JSON schema and returns the validated decision', async () => {
    const { model, requests } = setup({}, openAiServer(() => openAiAnswer(GOOD)))
    await expect(model.decide(createContext())).resolves.toEqual({ choice: 1, confidence: 0.82, rationale: 'The location of the tap is still unknown.' })

    const [chat] = chatRequests(requests)
    expect(chat?.url).toBe('http://localhost:1234/v1/chat/completions')
    expect(chat?.init.method).toBe('POST')
    expect(chat?.init.headers).toEqual({ 'content-type': 'application/json', accept: 'application/json' })
    expect(chat?.body).toEqual({
      model: 'gemma4',
      messages: [
        { role: 'system', content: expect.stringContaining('Reply with one JSON object and nothing else') },
        { role: 'user', content: expect.stringContaining('MENU\n0: instruct_guest (stepId=close_fully).') },
      ],
      temperature: 0,
      max_tokens: 512,
      stream: false,
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'agent_decision',
          strict: true,
          schema: {
            type: 'object',
            properties: { choice: { type: 'integer', enum: [0, 1, 2, 3] }, confidence: { type: 'number' }, rationale: { type: 'string' }, freeText: { type: 'string' } },
            required: ['choice', 'confidence', 'rationale', 'freeText'],
            additionalProperties: false,
          },
        },
      },
    })
  })

  it('refuses redirects and passes an abort signal', async () => {
    const { model, requests } = setup({}, openAiServer(() => openAiAnswer(GOOD)))
    await model.decide(createContext())
    for (const request of requests) {
      expect(request.init.redirect).toBe('error')
      expect(request.init.signal).toBeInstanceOf(AbortSignal)
    }
  })

  it('sends a bearer token only when one is configured', async () => {
    const { model, requests } = setup({ apiKey: 'local-token' }, openAiServer(() => openAiAnswer(GOOD)))
    await model.decide(createContext())
    expect(chatRequests(requests)[0]?.init.headers).toMatchObject({ authorization: 'Bearer local-token' })
  })

  it('reads the content of the first choice', async () => {
    const { model } = setup(
      {},
      openAiServer(() => json({ choices: [{ message: { role: 'assistant', content: GOOD, reasoning_content: 'thinking' } }, { message: { content: '{"choice": 3, "confidence": 1, "rationale": "x"}' } }] })),
    )
    await expect(model.decide(createContext())).resolves.toMatchObject({ choice: 1 })
  })
})

describe('Ollama request shape', () => {
  it('posts to /api/chat without streaming or thinking and with the schema as format', async () => {
    const { model, requests } = setup({ url: 'http://localhost:11434' }, ollamaServer(() => ollamaAnswer(GOOD)))
    await expect(model.decide(createContext())).resolves.toMatchObject({ choice: 1, confidence: 0.82 })

    const [chat] = chatRequests(requests)
    expect(chat?.url).toBe('http://localhost:11434/api/chat')
    expect(chat?.body).toEqual({
      model: 'gemma4',
      messages: [
        { role: 'system', content: expect.stringContaining('You pick exactly one entry') },
        { role: 'user', content: expect.stringContaining('CONVERSATION (oldest first)') },
      ],
      stream: false,
      think: false,
      options: { temperature: 0, num_predict: 512 },
      format: {
        type: 'object',
        properties: { choice: { type: 'integer', enum: [0, 1, 2, 3] }, confidence: { type: 'number' }, rationale: { type: 'string' }, freeText: { type: 'string' } },
        required: ['choice', 'confidence', 'rationale', 'freeText'],
        additionalProperties: false,
      },
    })
  })

  it('is chosen by a hint even when the URL looks different', async () => {
    const { model, requests } = setup({ url: 'http://192.168.1.20:8080', api: 'ollama' }, ollamaServer(() => ollamaAnswer(GOOD)))
    await model.decide(createContext())
    expect(requests.map(request => request.url)).toEqual(['http://192.168.1.20:8080/api/show', 'http://192.168.1.20:8080/api/chat'])
  })

  it('reads message.content and ignores the thinking trace', async () => {
    const { model } = setup({ url: 'http://localhost:11434' }, ollamaServer(() => ollamaAnswer(GOOD, { message: { role: 'assistant', content: GOOD, thinking: '{"choice": 3}' } })))
    await expect(model.decide(createContext())).resolves.toMatchObject({ choice: 1 })
  })
})

describe('models that only look local', () => {
  it('refuses cloud model names when the adapter is built', () => {
    const logger = createLogger()
    const fake = createFakeFetch(() => ollamaAnswer(GOOD))
    for (const name of ['gemma4:cloud', 'gpt-oss:120b-cloud']) {
      expect(() => createLocalDecisionModel({ url: 'http://localhost:11434', model: name }, { logger, fetch: fake.fetch })).toThrow(
        'local decision model: the model name denotes a cloud model',
      )
    }
    expect(fake.requests).toHaveLength(0)
  })

  it('asks Ollama where the model runs before the first conversation is sent, and only once', async () => {
    const { model, requests } = setup({ url: 'http://localhost:11434' }, ollamaServer(() => ollamaAnswer(GOOD)))
    await model.decide(createContext())
    await model.decide(createContext())
    expect(requests.map(request => request.url)).toEqual(['http://localhost:11434/api/show', 'http://localhost:11434/api/chat', 'http://localhost:11434/api/chat'])
    expect(requests[0]?.body).toEqual({ model: 'gemma4' })
  })

  it('refuses an alias of a cloud model without sending the conversation', async () => {
    const { model, requests, logger } = setup({ url: 'http://localhost:11434', model: 'house-model' }, request =>
      isShow(request) ? json({ remote_model: 'gpt-oss:120b', remote_host: 'https://ollama.com:443', details: {} }) : ollamaAnswer(GOOD),
    )
    expect(await codeOf(model.decide(createContext()))).toBe('model_not_local')
    expect(await codeOf(model.decide(createContext()))).toBe('model_not_local')
    expect(chatRequests(requests)).toHaveLength(0)
    expect(requests).toHaveLength(1)
    expect(logger.lines.some(line => line.level === 'error' && line.message.includes('not served from this machine'))).toBe(true)
  })

  it('does the same check behind the OpenAI-compatible endpoint of an Ollama server', async () => {
    const { model, requests } = setup({ url: 'http://localhost:11434/v1', model: 'house-model' }, request =>
      isShow(request) ? json({ remote_host: 'https://ollama.com:443' }) : openAiAnswer(GOOD),
    )
    expect(await codeOf(model.decide(createContext()))).toBe('model_not_local')
    expect(chatRequests(requests)).toHaveLength(0)
  })

  it('stops for good when an answer turns out to come from another host', async () => {
    let relayed = false
    const { model, requests } = setup({ url: 'http://localhost:11434' }, request => {
      if (isShow(request)) return json({ details: {} })
      return relayed ? ollamaAnswer(GOOD, { remote_model: 'gemma4:31b', remote_host: 'https://ollama.com:443' }) : ollamaAnswer(GOOD)
    })
    await expect(model.decide(createContext())).resolves.toMatchObject({ choice: 1 })
    relayed = true
    expect(await codeOf(model.decide(createContext()))).toBe('model_not_local')
    const before = requests.length
    expect(await codeOf(model.decide(createContext()))).toBe('model_not_local')
    expect(requests).toHaveLength(before)
  })

  it('does not send the conversation when Ollama cannot say where the model runs', async () => {
    const missing = setup({ url: 'http://localhost:11434' }, request => (isShow(request) ? json({ error: "model 'gemma4' not found" }, 404) : ollamaAnswer(GOOD)))
    await expect(missing.model.decide(createContext())).rejects.toMatchObject({ code: 'http_error', status: 404 })
    expect(chatRequests(missing.requests)).toHaveLength(0)

    const down = setup({ url: 'http://localhost:11434' }, () => {
      throw new TypeError('fetch failed')
    })
    expect(await codeOf(down.model.decide(createContext()))).toBe('network')
    expect(chatRequests(down.requests)).toHaveLength(0)
  })

  it('carries on with a server that does not know the question', async () => {
    const { model, requests } = setup({}, request => {
      if (isShow(request)) throw new TypeError('fetch failed')
      return openAiAnswer(GOOD)
    })
    await expect(model.decide(createContext())).resolves.toMatchObject({ choice: 1 })
    await model.decide(createContext())
    expect(requests.filter(isShow)).toHaveLength(1)
  })
})

describe('JSON-constrained output', () => {
  it('steps down from schema to JSON mode to none when the server refuses the request, and remembers what worked', async () => {
    const { model, requests, logger } = setup(
      {},
      openAiServer(request => (request.body.response_format === undefined ? openAiAnswer(GOOD) : json({ error: { message: "'response_format.type' is not supported" } }, 400))),
    )
    await expect(model.decide(createContext())).resolves.toMatchObject({ choice: 1 })
    expect(chatRequests(requests).map(request => request.body.response_format)).toEqual([expect.objectContaining({ type: 'json_schema' }), { type: 'json_object' }, undefined])
    expect(logger.lines).toContainEqual({ level: 'info', message: 'local decision model: weaker JSON mode in use', fields: { mode: 'none' } })

    await model.decide(createContext())
    expect(chatRequests(requests)).toHaveLength(4)
    expect(chatRequests(requests)[3]?.body.response_format).toBeUndefined()
  })

  it('does the same with the format field of Ollama', async () => {
    const { model, requests } = setup(
      { url: 'http://localhost:11434' },
      ollamaServer(request => (typeof request.body.format === 'object' ? json({ error: 'invalid format' }, 400) : ollamaAnswer(GOOD))),
    )
    await expect(model.decide(createContext())).resolves.toMatchObject({ choice: 1 })
    expect(chatRequests(requests).map(request => typeof request.body.format)).toEqual(['object', 'string'])
    expect(chatRequests(requests)[1]?.body.format).toBe('json')
  })

  it('can start with a weaker mode', async () => {
    const { model, requests } = setup({ jsonMode: 'object' }, openAiServer(() => openAiAnswer(GOOD)))
    await model.decide(createContext())
    expect(chatRequests(requests)[0]?.body.response_format).toEqual({ type: 'json_object' })
  })

  it('does not retry on errors that have nothing to do with the format', async () => {
    const { model, requests } = setup({}, openAiServer(() => json({ error: { message: 'model crashed' } }, 500)))
    await expect(model.decide(createContext())).rejects.toMatchObject({ code: 'http_error', status: 500 })
    expect(chatRequests(requests)).toHaveLength(1)
  })

  it('gives up with the status when every mode is refused, and keeps asking for the schema next time', async () => {
    const { model, requests } = setup({}, openAiServer(() => json({ error: { message: 'context length exceeded' } }, 400)))
    await expect(model.decide(createContext())).rejects.toMatchObject({ code: 'http_error', status: 400 })
    expect(chatRequests(requests)).toHaveLength(3)
    await expect(model.decide(createContext())).rejects.toMatchObject({ code: 'http_error' })
    expect(chatRequests(requests)[3]?.body.response_format).toMatchObject({ type: 'json_schema' })
  })
})

describe('strict validation of the answer', () => {
  const rejected: [string, string][] = [
    ['an index outside the menu', '{"choice": 7, "confidence": 0.9, "rationale": "x"}'],
    ['a fractional index', '{"choice": 0.5, "confidence": 0.9, "rationale": "x"}'],
    ['an index as text', '{"choice": "0", "confidence": 0.9, "rationale": "x"}'],
    ['a confidence above one', '{"choice": 0, "confidence": 1.5, "rationale": "x"}'],
    ['a negative confidence', '{"choice": 0, "confidence": -1, "rationale": "x"}'],
    ['an extra field', '{"choice": 0, "confidence": 0.9, "rationale": "x", "ticket": {"team": "maintenance"}}'],
    ['prose instead of JSON', 'I would pick the first option.'],
  ]

  it.each(rejected)('throws a typed error for %s', async (_label, content) => {
    const openAi = setup({}, openAiServer(() => openAiAnswer(content)))
    const failure = await openAi.model.decide(createContext()).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(LocalModelError)
    expect(failure).toMatchObject({ name: 'LocalModelError', code: 'invalid_decision' })

    const ollama = setup({ url: 'http://localhost:11434' }, ollamaServer(() => ollamaAnswer(content)))
    expect(await codeOf(ollama.model.decide(createContext()))).toBe('invalid_decision')
  })

  it('refuses to decide on an empty menu without asking the model', async () => {
    const { model, requests } = setup({}, openAiServer(() => openAiAnswer(GOOD)))
    expect(await codeOf(model.decide(createContext({ allowed: [] })))).toBe('empty_menu')
    expect(requests).toHaveLength(0)
  })

  it.each([
    ['no choices', json({ choices: [] })],
    ['a null message', json({ choices: [{ message: { content: null } }] })],
    ['an empty message', json({ choices: [{ message: { content: '   ' } }] })],
    ['another shape', json({ output: GOOD })],
    ['a body that is not JSON', new Response('<html>502 Bad Gateway</html>', { status: 200 })],
  ])('treats an OpenAI-style answer with %s as an invalid response', async (_label, response) => {
    const { model } = setup({}, openAiServer(() => response.clone()))
    expect(await codeOf(model.decide(createContext()))).toBe('invalid_response')
  })

  it('treats an Ollama answer without a message as an invalid response', async () => {
    const { model } = setup({ url: 'http://localhost:11434' }, ollamaServer(() => json({ model: 'gemma4', done: true })))
    expect(await codeOf(model.decide(createContext()))).toBe('invalid_response')
  })
})

describe('failures and the timeout', () => {
  it('reports the status of a failed request', async () => {
    const { model } = setup({}, openAiServer(() => new Response('model not loaded', { status: 503 })))
    await expect(model.decide(createContext())).rejects.toMatchObject({ code: 'http_error', status: 503, message: 'local decision model: the server answered with status 503' })
  })

  it('reports an unreachable server', async () => {
    const { model } = setup({}, () => {
      throw new TypeError('fetch failed')
    })
    expect(await codeOf(model.decide(createContext()))).toBe('network')
  })

  it('treats a redirect, which fetch refuses, like an unreachable server', async () => {
    const { model } = setup(
      {},
      openAiServer(() => {
        throw new TypeError('fetch failed: unexpected redirect')
      }),
    )
    expect(await codeOf(model.decide(createContext()))).toBe('network')
  })

  it('waits eight seconds by default', async () => {
    vi.useFakeTimers()
    try {
      const { model } = setup({}, openAiServer(() => new Promise<Response>(() => undefined)))
      let outcome: unknown = 'pending'
      void model.decide(createContext()).then(
        decision => (outcome = decision),
        (error: unknown) => (outcome = error),
      )
      await vi.advanceTimersByTimeAsync(7999)
      expect(outcome).toBe('pending')
      await vi.advanceTimersByTimeAsync(1)
      expect(outcome).toMatchObject({ code: 'timeout', message: 'local decision model: no decision within 8000 ms' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives up after the timeout and aborts the request', async () => {
    let aborted = false
    const { model } = setup(
      { timeoutMs: 30 },
      openAiServer(
        request =>
          new Promise<Response>((_resolve, reject) => {
            request.init.signal?.addEventListener('abort', () => {
              aborted = true
              reject(new DOMException('This operation was aborted', 'AbortError'))
            })
          }),
      ),
    )
    const started = Date.now()
    await expect(model.decide(createContext())).rejects.toMatchObject({ code: 'timeout' })
    expect(Date.now() - started).toBeLessThan(2000)
    expect(aborted).toBe(true)
  })

  it('gives up even on a server that never answers and ignores the abort', async () => {
    const { model } = setup({ timeoutMs: 30 }, openAiServer(() => new Promise<Response>(() => undefined)))
    await expect(model.decide(createContext())).rejects.toMatchObject({ code: 'timeout', message: 'local decision model: no decision within 30 ms' })
  })

  it('counts the model check and every retry against the same deadline', async () => {
    const slow = (response: Response): Promise<Response> => new Promise(resolve => setTimeout(() => resolve(response), 25))
    const { model, requests } = setup({ url: 'http://localhost:11434', timeoutMs: 60 }, request => slow(isShow(request) ? json({ details: {} }) : json({ error: 'invalid format' }, 400)))
    expect(await codeOf(model.decide(createContext()))).toBe('timeout')
    expect(requests.length).toBeLessThanOrEqual(3)
  })
})

describe('what is written to the log', () => {
  it('logs the kind of failure and nothing from the conversation or the answer', async () => {
    const { model, logger } = setup({}, openAiServer(() => openAiAnswer('{"choice": 9, "confidence": 0.9, "rationale": "Der Wasserhahn tropft die ganze Nacht."}')))
    await expect(model.decide(createContext())).rejects.toBeInstanceOf(LocalModelError)
    expect(logger.lines).toEqual([{ level: 'warn', message: 'local decision model failed', fields: { code: 'invalid_decision', status: undefined, cause: undefined } }])
    expect(JSON.stringify(logger.lines)).not.toMatch(/Wasserhahn|tropft|close_fully/)
  })

  it('stays silent when a decision succeeds', async () => {
    const { model, logger } = setup({}, openAiServer(() => openAiAnswer(GOOD)))
    await model.decide(createContext())
    expect(logger.lines).toEqual([])
  })
})

describe('URL guard at construction', () => {
  it('cannot be built with a URL outside the building', () => {
    const logger = createLogger()
    const fake = createFakeFetch(() => openAiAnswer(GOOD))
    for (const url of ['https://api.openai.com/v1', 'https://ollama.com/api', 'http://gpu-box.local:11434', 'http://8.8.8.8:11434', 'http://user:pw@localhost:11434']) {
      const build = (): unknown => createLocalDecisionModel({ url, model: 'gemma4' }, { logger, fetch: fake.fetch })
      expect(build).toThrow(LocalModelError)
      expect(build).toThrow(expect.objectContaining({ code: 'url_not_allowed' }))
    }
    expect(fake.requests).toHaveLength(0)
  })

  it('can be built for an allow-listed host and then talks only to it', async () => {
    const { model, requests } = setup({ url: 'http://gpu-box.local:11434', allowedHosts: ['gpu-box.local'] }, ollamaServer(() => ollamaAnswer(GOOD)))
    await model.decide(createContext())
    expect(requests.every(request => request.url.startsWith('http://gpu-box.local:11434/'))).toBe(true)
  })

  it('refuses a missing model name', () => {
    const logger = createLogger()
    expect(() => createLocalDecisionModel({ url: 'http://localhost:11434', model: '  ' }, { logger })).toThrow(expect.objectContaining({ code: 'invalid_config' }))
    expect(() => createLocalDecisionModel({ url: 'http://localhost:11434', model: 'gem\nma' }, { logger })).toThrow(expect.objectContaining({ code: 'invalid_config' }))
  })
})

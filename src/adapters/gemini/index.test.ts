import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, PerceptionModel } from '@core/contracts'
import { createGeminiDecisionModel, createGeminiPerception } from './index'
import { TEST_API_KEY, TEST_CONFIG, answer, fakeApi, fakeDeps, photo, redacted, spec } from './testkit'

describe('factories', () => {
  it('build a complete PerceptionModel and DecisionModel without the key on any object', () => {
    const deps = fakeDeps()
    const perception = createGeminiPerception(TEST_CONFIG, deps, { client: fakeApi() })
    const decision = createGeminiDecisionModel(TEST_CONFIG, deps, { client: fakeApi() })
    const methods: (keyof PerceptionModel)[] = ['classify', 'extractFacts', 'analyzeMedia', 'interpretContractorMessage', 'restateStaffAnswer', 'interpretExternalMessage']
    for (const method of methods) expect(typeof perception[method]).toBe('function')
    expect(perception.ref).toEqual({ provider: 'gemini', model: 'fast-model+strong-model' })
    expect(typeof decision.decide).toBe('function')
    expect(JSON.stringify({ perception, decision })).not.toContain(TEST_API_KEY)
    expect(Object.values(perception).some((value) => value === TEST_API_KEY)).toBe(false)
  })

  it('send store false and no sampling parameters on every perception call', async () => {
    const api = fakeApi({ interactions: [answer({})] })
    const perception = createGeminiPerception(TEST_CONFIG, fakeDeps(), { client: api, transcode: null })
    const text = redacted('Kein warmes Wasser.')
    await perception.classify({ text, candidates: [{ id: 'hot_water', title: 'Hot water', description: 'No hot water', examples: [] }] })
    await perception.extractFacts({ text, specs: [spec('hot_water.status', 'boolean')], known: [] })
    await perception.analyzeMedia({ purpose: 'damage', submitted: [photo('p')], reference: [], specs: [], language: 'de' })
    await perception.interpretContractorMessage({ text, ticket: { title: 'x', team: 'maintenance', status: 'dispatched' }, nowLocal: '2026-11-28T10:00', timezone: 'Europe/Berlin', attributeKeys: [] })
    await perception.restateStaffAnswer({ question: text, answer: text, kind: 'knowledge', language: 'de' })
    await perception.interpretExternalMessage({ text, partyRole: 'owner', nowLocal: '2026-11-28T10:00', timezone: 'Europe/Berlin', openCategories: ['hot_water'] })
    expect(api.interactions).toHaveLength(6)
    for (const request of api.interactions) {
      expect(request.store).toBe(false)
      expect(request.generation_config?.thinking_level).not.toBe('minimal')
      for (const banned of ['temperature', 'top_p', 'top_k', 'topP', 'topK']) {
        expect(request).not.toHaveProperty(banned)
        expect(request.generation_config ?? {}).not.toHaveProperty(banned)
      }
    }
  })
})

/** A fetch that records requests and answers like the API, so the real SDK path runs without a network. */
function recordingFetch(reply: (url: string) => unknown) {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = []
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const text = await request.text()
    const body = text === '' ? undefined : (JSON.parse(text) as unknown)
    calls.push({ url: request.url, method: request.method, headers: request.headers, body })
    return new Response(JSON.stringify(reply(request.url)), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { calls, fetch: impl as typeof fetch }
}

describe('the SDK-backed client', () => {
  it('posts to the Interactions API with store false and the key only in a header', async () => {
    const recorder = recordingFetch(() => ({
      id: 'i-1',
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify({ playbook_id: 'hot_water', confidence: 0.9, suspected_injection: false }) }] }],
    }))
    const deps = { ...fakeDeps(), fetch: recorder.fetch }
    const perception = createGeminiPerception(TEST_CONFIG, deps, { retryDelayMs: 1 })
    const result = await perception.classify({ text: redacted('Kein warmes Wasser.'), candidates: [{ id: 'hot_water', title: 'Hot water', description: 'x', examples: [] }] })

    expect(result).toEqual({ playbookId: 'hot_water', confidence: 0.9, suspectedInjection: false })
    const call = recorder.calls[0]
    expect(call?.url).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1(beta)?\/interactions/)
    expect(call?.method).toBe('POST')
    expect(call?.body).toMatchObject({ model: 'fast-model', store: false })
    expect(call?.url).not.toContain(TEST_API_KEY)
    expect(JSON.stringify(call?.body)).not.toContain(TEST_API_KEY)
    expect(JSON.stringify(deps.logger.lines)).not.toContain(TEST_API_KEY)
  })

  it('posts a decision to the beta Decisions API and maps the answer to the menu', async () => {
    const recorder = recordingFetch(() => ({
      answers: { next_action: { type: 'choice', choice: 'a01_handover', confidence: 0.7, probabilities: { a00_ask_guest: 0.3, a01_handover: 0.7 } } },
    }))
    const model = createGeminiDecisionModel({ ...TEST_CONFIG, modelDecision: 'gemini-decision-1' }, { ...fakeDeps(), fetch: recorder.fetch }, { retryDelayMs: 1 })
    const decision = await model.decide({
      caseId: asId<CaseId>('c'),
      language: 'en',
      status: 'open',
      playbook: null,
      facts: [],
      missingFacts: [],
      signals: [],
      recentTranscript: [],
      allowed: [
        { action: { type: 'ask_guest', factKey: 'case.problem' }, description: 'Ask what is wrong.', acceptsFreeText: false },
        { action: { type: 'handover', reason: 'guest_requested' }, description: 'Hand over.', acceptsFreeText: false },
      ],
    })
    expect(decision).toMatchObject({ choice: 1, confidence: 0.7 })
    const call = recorder.calls[0]
    expect(call?.url).toMatch(/\/v1beta\/decisions/)
    expect(call?.body).toMatchObject({ model: 'gemini-decision-1', questions: { next_action: { type: 'choice' } } })
    expect(call?.url).not.toContain(TEST_API_KEY)
  })
})

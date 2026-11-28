import { describe, expect, it } from 'vitest'
import { isoTime, type MessagingChannel, type ResolvedOutbound } from '@core/contracts'
import { withSendBudget } from './budget'
import { SendBudgetExceededError, VonageError, isVonageError } from './errors'
import { createVonageMessaging } from './messaging'
import { fakeFetch, fixedNow, jsonResponse, keyReader, problem, recordingLogger, testConfig, type FetchHandler } from './testing'

const text = { toE164: '+4915112345678', content: { kind: 'text', text: 'Hallo' } } as const

/** A channel that counts what reaches it and fails on demand. */
function innerChannel(fail: () => unknown = () => undefined) {
  const sent: string[] = []
  const channel: MessagingChannel = {
    channel: 'whatsapp',
    async send(input) {
      const error = fail()
      if (error !== undefined) throw error
      sent.push(input.toE164)
      return { providerMessageId: `m_${sent.length}` }
    },
    verifyWebhook: () => true,
    parseInbound: () => [{ providerMessageId: 'in_1', fromE164: '+4915112345678', at: isoTime(fixedNow()), text: 'ok' }],
    parseStatus: () => [],
    downloadMedia: async () => ({ bytes: new Uint8Array([1, 2, 3]), mime: 'image/jpeg' }),
  }
  return { channel, sent }
}

describe('withSendBudget', () => {
  it('lets sends through up to the budget and then refuses with a typed error', async () => {
    const { channel, sent } = innerChannel()
    const logger = recordingLogger()
    const budgeted = withSendBudget(channel, 2, logger)

    expect(budgeted.remainingSends()).toBe(2)
    expect(await budgeted.send(text)).toEqual({ providerMessageId: 'm_1' })
    expect(await budgeted.send(text)).toEqual({ providerMessageId: 'm_2' })
    expect(budgeted.remainingSends()).toBe(0)

    const refusal = await budgeted.send(text).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(SendBudgetExceededError)
    expect(isVonageError(refusal)).toBe(true)
    expect(refusal).toMatchObject({ kind: 'budget_exhausted', retryable: false, maxSends: 2, code: 'send_budget_exhausted' })
    expect(sent).toHaveLength(2)
    expect(logger.entries).toEqual([
      { level: 'warn', message: 'send budget reached: further sends will be refused', fields: { channel: 'whatsapp', maxSends: 2 } },
      { level: 'warn', message: 'send refused: send budget used up', fields: { channel: 'whatsapp', maxSends: 2, remaining: 0 } },
    ])
  })

  it('cannot be overshot by sends running in parallel', async () => {
    const { channel, sent } = innerChannel()
    const budgeted = withSendBudget(channel, 3, recordingLogger())
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => budgeted.send(text)))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(3)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(7)
    expect(sent).toHaveLength(3)
  })

  it('counts provider messages: a job card with a picture is two, and the channel\'s own count wins', async () => {
    const http = fakeFetch((_call, index) => jsonResponse(202, { message_uuid: `uuid-${index}` }))
    const real = createVonageMessaging(testConfig(), { logger: recordingLogger() }, { fetch: http.fetch, readPrivateKey: keyReader().read, now: fixedNow, minSendIntervalMs: 0 })
    const budgeted = withSendBudget(real, 3, recordingLogger())
    const jobCard: { toE164: string; content: ResolvedOutbound } = {
      toE164: '+4915112345678',
      content: { kind: 'interactive', text: 'Job', imageUrl: 'https://cases.example.com/m_1', quickReplies: [{ id: 'accept:t1', label: 'Annehmen' }] },
    }
    await budgeted.send(jobCard)
    expect(budgeted.remainingSends()).toBe(1)
    // Two more would overshoot: refused before the provider is called.
    await expect(budgeted.send(jobCard)).rejects.toBeInstanceOf(SendBudgetExceededError)
    expect(http.calls).toHaveLength(2)
    await budgeted.send(text)
    expect(budgeted.remainingSends()).toBe(0)
  })

  it('gives everything back when the adapter refused the send before calling the provider', async () => {
    const own = new VonageError({ kind: 'invalid_request', retryable: false, operation: 'messages.send', code: 'invalid_recipient' })
    const { channel } = innerChannel(() => own)
    const budgeted = withSendBudget(channel, 2, recordingLogger())
    await expect(budgeted.send({ toE164: 'x', content: { kind: 'interactive', text: 'a', imageUrl: 'https://e.example/p', quickReplies: [{ id: 'a', label: 'A' }] } })).rejects.toBe(own)
    expect(budgeted.remainingSends()).toBe(2)
  })

  it('gives the unit back when the provider refused the message', async () => {
    let fail = true
    const refused = new VonageError({ kind: 'invalid_request', retryable: false, operation: 'messages.send', status: 422 })
    const { channel } = innerChannel(() => (fail ? refused : undefined))
    const budgeted = withSendBudget(channel, 1, recordingLogger())

    await expect(budgeted.send(text)).rejects.toBe(refused)
    expect(budgeted.remainingSends()).toBe(1)
    fail = false
    await expect(budgeted.send(text)).resolves.toEqual({ providerMessageId: 'm_1' })
  })

  it('keeps the unit when nobody knows whether the message went out', async () => {
    for (const error of [
      new VonageError({ kind: 'network', retryable: true, operation: 'messages.send', code: 'timeout' }),
      new VonageError({ kind: 'invalid_response', retryable: false, operation: 'messages.send', status: 202 }),
      new Error('something unexpected'),
    ]) {
      const { channel } = innerChannel(() => error)
      const budgeted = withSendBudget(channel, 1, recordingLogger())
      await expect(budgeted.send(text)).rejects.toBe(error)
      expect(budgeted.remainingSends()).toBe(0)
    }
  })

  it('passes everything else through', async () => {
    const { channel } = innerChannel()
    const budgeted = withSendBudget(channel, 0, recordingLogger())
    expect(budgeted.channel).toBe('whatsapp')
    expect(budgeted.verifyWebhook({ method: 'POST', url: '/', headers: {}, rawBody: new Uint8Array() })).toBe(true)
    expect(budgeted.parseInbound({})).toHaveLength(1)
    expect(budgeted.parseStatus({})).toEqual([])
    expect((await budgeted.downloadMedia({ kind: 'image', url: 'https://api.nexmo.com/v3/media/x' })).mime).toBe('image/jpeg')
  })

  it('treats a budget that is not a positive number as zero', async () => {
    for (const maxSends of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { channel, sent } = innerChannel()
      const budgeted = withSendBudget(channel, maxSends, recordingLogger())
      await expect(budgeted.send(text)).rejects.toBeInstanceOf(SendBudgetExceededError)
      expect(sent).toEqual([])
    }
    const { channel } = innerChannel()
    expect(withSendBudget(channel, 2.9, recordingLogger()).remainingSends()).toBe(2)
  })

  it('guards the real channel: the provider is not called once the budget is gone', async () => {
    const handler: FetchHandler = (_call, index) =>
      index === 0 ? problem(429, 'https://developer.vonage.com/api-errors#throttled') : jsonResponse(202, { message_uuid: `uuid-${index}` })
    const http = fakeFetch(handler)
    const logger = recordingLogger()
    const real = createVonageMessaging(testConfig(), { logger }, { fetch: http.fetch, readPrivateKey: keyReader().read, now: fixedNow, minSendIntervalMs: 0 })
    const budgeted = withSendBudget(real, 2, logger)

    await expect(budgeted.send(text)).rejects.toMatchObject({ kind: 'rate_limited', retryable: true })
    await expect(budgeted.send(text)).resolves.toMatchObject({ providerMessageId: 'uuid-1', acceptedMessages: 1 })
    await expect(budgeted.send(text)).resolves.toMatchObject({ providerMessageId: 'uuid-2', acceptedMessages: 1 })
    await expect(budgeted.send(text)).rejects.toBeInstanceOf(SendBudgetExceededError)
    expect(http.calls).toHaveLength(3)
  })
})

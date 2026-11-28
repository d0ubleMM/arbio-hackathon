import { describe, expect, it } from 'vitest'
import type { ResolvedOutbound, VonageConfig } from '@core/contracts'
import { withSendBudget } from './budget'
import { SendBudgetExceededError, VonageError } from './errors'
import { createVonageMessaging, createVonageSms, type VonageMessagingOptions } from './messaging'
import { SMS_TEXT_LIMIT, WHATSAPP_LIMITS } from './outbound'
import { fakeFetch, fixedNow, jsonResponse, keyReader, problem, recordingLogger, testConfig, type FetchHandler } from './testing'
import { createVonageVerification } from './verification'

/**
 * Regressions found in the second review. Each test failed against the code as it was handed over.
 */

const MESSAGE_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab'
const RECIPIENT = '+4915112345678'
const HINT = 'Bitte mit der Nummer antworten / Reply with the number.'
const accepted: FetchHandler = () => jsonResponse(202, { message_uuid: MESSAGE_UUID })

function setup(handler: FetchHandler = accepted, config: Partial<VonageConfig> = {}, options: VonageMessagingOptions = {}) {
  const logger = recordingLogger()
  const http = fakeFetch(handler)
  const channel = createVonageMessaging(
    testConfig(config),
    { logger },
    { fetch: http.fetch, readPrivateKey: keyReader().read, now: fixedNow, minSendIntervalMs: 0, ...options },
  )
  return { channel, logger, http }
}

const jobCard = {
  kind: 'interactive',
  text: 'Tropfender Wasserhahn, Bad. Musterstraße 12, 2. OG. Bitte bis Donnerstag 12 Uhr.',
  imageUrl: 'https://cases.example.com/media/m_1?exp=1&sig=abc',
  quickReplies: [
    { id: 'accept:ticket_42', label: 'Annehmen' },
    { id: 'decline:ticket_42', label: 'Ablehnen' },
  ],
} satisfies ResolvedOutbound

const { imageUrl: _unusedImage, ...textJob } = jobCard

function inbound(text: string, uuid = 'bbbbbbbb-bbbb-4ccc-8ddd-0123456789ab') {
  return {
    channel: 'whatsapp',
    message_type: 'text',
    message_uuid: uuid,
    from: '4915112345678',
    to: '14157386102',
    timestamp: '2026-11-28T12:01:00Z',
    text,
  }
}

const bodyOf = (call: { body: unknown } | undefined) => (call?.body ?? {}) as Record<string, unknown>
const messageTypes = (calls: { body: unknown }[]) => calls.map((call) => bodyOf(call).message_type)
const isCustom = (body: unknown) => (body as { message_type: string }).message_type === 'custom'
const refused = () => problem(422, 'https://developer.vonage.com/api-errors/messages#1440', 'Invalid message type')

describe('review: verification check', () => {
  it('maps HTTP 410 to too_many_attempts even when its body carries the documented "invalid-code" type', async () => {
    // Verify v2 spec 2.1.1: the 410 example has type ".../verify-v2#invalid-code", the same as the 400.
    const http = fakeFetch(() => problem(410, 'https://developer.vonage.com/en/api-errors/verify-v2#invalid-code', 'Invalid Code'))
    const service = createVonageVerification(testConfig(), { logger: recordingLogger() }, { fetch: http.fetch, readPrivateKey: keyReader().read, now: fixedNow })
    expect(await service.check({ requestId: 'c11236f4-00bf-4b89-84ba-88b25df97315', code: '482913' })).toEqual({ ok: false, reason: 'too_many_attempts' })
  })
})

describe('review: numbered replies', () => {
  it('does not map a bare number to an older job once something else was sent to that person', async () => {
    const { channel } = setup(accepted, {}, { interactive: 'plain' })
    await channel.send({ toE164: RECIPIENT, content: jobCard })
    // The agent then asks a question; "2" is the answer to it, not "decline" of the earlier job.
    await channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: 'Wie viele Stunden brauchen Sie ungefähr?' } })
    expect(channel.parseInbound(inbound('2'))[0]).not.toHaveProperty('quickReplyId')
  })

  it('does not map a bare number to an older numbered job once a newer job went out with buttons', async () => {
    let refuse = true
    const { channel } = setup((call, index) => (refuse && isCustom(call.body) ? refused() : accepted(call, index)), {}, { interactiveRetryAfterMs: 0 })
    await channel.send({ toE164: RECIPIENT, content: textJob })
    refuse = false
    await channel.send({ toE164: RECIPIENT, content: { ...textJob, quickReplies: [{ id: 'accept:ticket_77', label: 'Annehmen' }] } })
    expect(channel.parseInbound(inbound('2'))[0]).not.toHaveProperty('quickReplyId')
  })
})

describe('review: numbered options survive long texts', () => {
  const long = (length: number) => 'Wasserhahn tropft. '.repeat(Math.ceil(length / 19)).slice(0, length)

  it('keeps the whole brief, every option and the hint when they do not fit a picture caption', async () => {
    const context = setup(accepted, {}, { interactive: 'plain' })
    const text = long(2990)
    const result = await context.channel.send({ toE164: RECIPIENT, content: { ...jobCard, text } })
    // The picture goes first without caption, then the full text with the options.
    expect(messageTypes(context.http.calls)).toEqual(['image', 'text'])
    expect(bodyOf(context.http.calls[0]).image).toEqual({ url: jobCard.imageUrl })
    const body = bodyOf(context.http.calls[1]).text as string
    expect(body.length).toBeLessThanOrEqual(WHATSAPP_LIMITS.text)
    expect(body.startsWith(text)).toBe(true)
    expect(body).toContain('1. Annehmen\n2. Ablehnen')
    expect(body.endsWith(HINT)).toBe(true)
    expect(result.acceptedMessages).toBe(2)
    expect(context.channel.parseInbound(inbound('2'))[0]?.quickReplyId).toBe('decline:ticket_42')
  })

  it('still puts short numbered options into the caption of the picture', async () => {
    const context = setup(accepted, {}, { interactive: 'plain' })
    await context.channel.send({ toE164: RECIPIENT, content: { ...jobCard, text: long(2000) } })
    expect(messageTypes(context.http.calls)).toEqual(['image'])
    const caption = (bodyOf(context.http.calls[0]).image as { caption: string }).caption
    expect(caption.length).toBeLessThanOrEqual(WHATSAPP_LIMITS.caption)
    expect(caption.endsWith(HINT)).toBe(true)
  })

  it('does not cut a long caption of a picture without options either', async () => {
    const context = setup()
    const text = long(3500)
    await context.channel.send({ toE164: RECIPIENT, content: { ...jobCard, text, quickReplies: [] } })
    expect(messageTypes(context.http.calls)).toEqual(['image', 'text'])
    expect(bodyOf(context.http.calls[1]).text).toBe(text)
  })

  it('keeps every option in the numbered fallback text when the brief is long', async () => {
    const context = setup((call, index) => (isCustom(call.body) ? refused() : accepted(call, index)))
    await context.channel.send({ toE164: RECIPIENT, content: { ...textJob, text: long(1000) + long(3090) } })
    const text = bodyOf(context.http.calls.at(-1)).text as string
    expect(text.length).toBeLessThanOrEqual(WHATSAPP_LIMITS.text)
    expect(text).toContain('1. Annehmen\n2. Ablehnen')
  })

  it('keeps every option in an SMS when the text is long', async () => {
    const http = fakeFetch(accepted)
    const sms = createVonageSms(testConfig(), { logger: recordingLogger() }, { fetch: http.fetch, readPrivateKey: keyReader().read, now: fixedNow })
    await sms.send({ toE164: RECIPIENT, content: { ...textJob, text: long(3195) } })
    const text = bodyOf(http.calls[0]).text as string
    expect(text.length).toBeLessThanOrEqual(SMS_TEXT_LIMIT)
    expect(text).toContain('1. Annehmen\n2. Ablehnen')
  })

  it('keeps the picture link of an SMS whole when the caption is long', async () => {
    const http = fakeFetch(accepted)
    const sms = createVonageSms(testConfig(), { logger: recordingLogger() }, { fetch: http.fetch, readPrivateKey: keyReader().read, now: fixedNow })
    await sms.send({ toE164: RECIPIENT, content: { kind: 'image', imageUrl: jobCard.imageUrl, caption: long(3300) } })
    await sms.send({ toE164: RECIPIENT, content: { ...jobCard, text: long(3300) } })
    for (const call of http.calls) {
      const text = bodyOf(call).text as string
      expect(text.length).toBeLessThanOrEqual(SMS_TEXT_LIMIT)
      expect(text.endsWith(`\n${jobCard.imageUrl}`)).toBe(true)
    }
    expect(bodyOf(http.calls[1]).text).toContain('1. Annehmen\n2. Ablehnen')
  })
})

describe('review: content that does not fit reply buttons', () => {
  it('sends more than three options as numbered text instead of dropping options', async () => {
    const quickReplies = ['a', 'b', 'c', 'd'].map((id) => ({ id: `${id}:ticket_42`, label: `Option ${id}` }))
    const { channel, http } = setup()
    await channel.send({ toE164: RECIPIENT, content: { ...textJob, quickReplies } })
    expect(messageTypes(http.calls)).toEqual(['text'])
    expect(bodyOf(http.calls[0]).text).toContain('4. Option d')
    expect(channel.parseInbound(inbound('4'))[0]?.quickReplyId).toBe('d:ticket_42')
  })

  it('does not cut a brief longer than the button body limit: it goes out in full as numbered text', async () => {
    const text = `${'Zugang über den Hof, Code beim Concierge. '.repeat(30)}Frist: Donnerstag 12 Uhr.`
    const { channel, http } = setup()
    await channel.send({ toE164: RECIPIENT, content: { ...textJob, text } })
    expect(messageTypes(http.calls)).toEqual(['text'])
    expect(bodyOf(http.calls[0]).text).toContain('Frist: Donnerstag 12 Uhr.')
    expect(channel.parseInbound(inbound('1'))[0]?.quickReplyId).toBe('accept:ticket_42')
  })
})

describe('review: send budget', () => {
  it('does not let a picture with a long text overshoot the budget: it can be two provider messages', async () => {
    const context = setup()
    const budgeted = withSendBudget(context.channel, 1, recordingLogger())
    const content: ResolvedOutbound = { kind: 'interactive', text: 'x '.repeat(1800), imageUrl: jobCard.imageUrl, quickReplies: [] }
    await expect(budgeted.send({ toE164: RECIPIENT, content })).rejects.toBeInstanceOf(SendBudgetExceededError)
    expect(context.http.calls).toHaveLength(0)
  })
})

describe('review: interactive fallback', () => {
  it('does not switch every later job to numbered text when the fallback was refused as well', async () => {
    const context = setup((_call, index) => (index < 2 ? problem(422, 'https://developer.vonage.com/api-errors/messages#1430', 'Invalid recipient') : accepted(_call, index)))
    const error = await context.channel.send({ toE164: RECIPIENT, content: textJob }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(VonageError)
    await context.channel.send({ toE164: '+4915199999999', content: textJob })
    expect(messageTypes(context.http.calls)).toEqual(['custom', 'text', 'custom'])
  })
})

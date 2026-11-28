import { describe, expect, it } from 'vitest'
import type { ModuleManifest, ResolvedOutbound, VonageConfig } from '@core/contracts'
import { InteractiveRejectedError, VonageError } from './errors'
import * as adapter from './index'
import { MESSAGES_ENDPOINT, MESSAGES_SANDBOX_ENDPOINT, createVonageMessaging, createVonageSms, type VonageMessagingOptions } from './messaging'
import { WHATSAPP_LIMITS } from './outbound'
import {
  FIXED_NOW,
  decodeBearer,
  fakeFetch,
  fixedNow,
  jsonResponse,
  keyReader,
  problem,
  recordingLogger,
  testConfig,
  testKeys,
  type FetchHandler,
} from './testing'

const MESSAGE_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab'
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const accepted: FetchHandler = () => jsonResponse(202, { message_uuid: MESSAGE_UUID })
const RECIPIENT = '+4915112345678'

function setup(handler: FetchHandler = accepted, config: Partial<VonageConfig> = {}, options: VonageMessagingOptions = {}) {
  const logger = recordingLogger()
  const http = fakeFetch(handler)
  const reader = keyReader()
  const channel = createVonageMessaging(
    testConfig(config),
    { logger },
    { fetch: http.fetch, readPrivateKey: reader.read, now: fixedNow, minSendIntervalMs: 0, ...options },
  )
  return { channel, logger, http, reader }
}

async function sendAndCapture(content: ResolvedOutbound, config: Partial<VonageConfig> = {}, options: VonageMessagingOptions = {}) {
  const context = setup(accepted, config, options)
  const result = await context.channel.send({ toE164: RECIPIENT, content })
  // The last message is the one that carries the text and the buttons; a picture goes before it.
  return { ...context, result, call: context.http.calls.at(-1), calls: context.http.calls }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const HINT = 'Bitte mit der Nummer antworten / Reply with the number.'
const numberedJob = `${'Tropfender Wasserhahn, Bad. Musterstraße 12, 2. OG. Bitte bis Donnerstag 12 Uhr.'}\n\n1. Annehmen\n2. Ablehnen\n\n${HINT}`
/** The request body without client_ref, which is random unless the caller sets it. */
const withoutRef = (body: unknown): unknown => {
  if (typeof body !== 'object' || body === null) return body
  const { client_ref: _ref, ...rest } = body as Record<string, unknown>
  return rest
}

async function failure(promise: Promise<unknown>): Promise<VonageError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof VonageError) return error
    throw error
  }
  throw new Error('expected the send to fail')
}

const jobCard: ResolvedOutbound = {
  kind: 'interactive',
  text: 'Tropfender Wasserhahn, Bad. Musterstraße 12, 2. OG. Bitte bis Donnerstag 12 Uhr.',
  imageUrl: 'https://cases.example.com/media/m_1?exp=1&sig=abc',
  quickReplies: [
    { id: 'accept:ticket_42', label: 'Annehmen' },
    { id: 'decline:ticket_42', label: 'Ablehnen' },
  ],
}

describe('module manifest', () => {
  it('exports the factories under the names and signatures of the contract', () => {
    const manifest: ModuleManifest['@adapters/vonage'] = adapter
    expect(typeof manifest.createVonageMessaging).toBe('function')
    expect(typeof manifest.createVonageVerification).toBe('function')
    expect(typeof adapter.createVonageSms).toBe('function')
    expect(typeof adapter.withSendBudget).toBe('function')
  })

  it('constructs without reading the key or calling the network', () => {
    const { reader, http, channel } = setup()
    expect(channel.channel).toBe('whatsapp')
    expect(reader.paths).toEqual([])
    expect(http.calls).toEqual([])
  })
})

describe('vonage send: request shape', () => {
  it('sends a text message as documented and returns the message UUID', async () => {
    const { call, result } = await sendAndCapture({ kind: 'text', text: 'Danke, Auftrag ist bestätigt.' })
    expect(result).toEqual({ providerMessageId: MESSAGE_UUID, clientRef: expect.stringMatching(UUID), acceptedMessages: 1 })
    expect(call?.method).toBe('POST')
    expect(call?.body).toEqual({
      client_ref: result.clientRef,
      message_type: 'text',
      text: 'Danke, Auftrag ist bestätigt.',
      to: '4915112345678',
      from: '14157386102',
      channel: 'whatsapp',
    })
    expect(call?.headers['content-type']).toBe('application/json')
    expect(call?.headers.accept).toBe('application/json')
    expect(call?.redirect).toBe('manual')
  })

  it('authenticates with an application JWT signed by the private key', async () => {
    const { call, reader } = await sendAndCapture({ kind: 'text', text: 'Hallo' })
    const jwt = decodeBearer(call?.headers.authorization, testKeys().publicKey)
    expect(jwt.signatureValid).toBe(true)
    expect(jwt.header.alg).toBe('RS256')
    expect(jwt.claims).toMatchObject({ application_id: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab', iat: Math.floor(FIXED_NOW.getTime() / 1000) })
    expect(reader.paths).toEqual(['/keys/private.key'])
  })

  it('sends an image with its caption', async () => {
    const { call } = await sendAndCapture({ kind: 'image', imageUrl: 'https://cases.example.com/media/m_2', caption: 'Typenschild des Boilers' })
    expect(withoutRef(call?.body)).toEqual({
      message_type: 'image',
      image: { url: 'https://cases.example.com/media/m_2', caption: 'Typenschild des Boilers' },
      to: '4915112345678',
      from: '14157386102',
      channel: 'whatsapp',
    })
  })

  it('leaves the caption out when there is none', async () => {
    const { call } = await sendAndCapture({ kind: 'image', imageUrl: 'https://cases.example.com/media/m_2' })
    expect(call?.body).toMatchObject({ image: { url: 'https://cases.example.com/media/m_2' } })
    expect((call?.body as { image: object }).image).not.toHaveProperty('caption')
  })

  it('sends a job card as two messages: the picture on its own, then body and reply buttons with untouched ids', async () => {
    const { calls, result } = await sendAndCapture(jobCard)
    expect(calls.map((call) => withoutRef(call.body))).toEqual([
      { message_type: 'image', image: { url: 'https://cases.example.com/media/m_1?exp=1&sig=abc' }, to: '4915112345678', from: '14157386102', channel: 'whatsapp' },
      {
        message_type: 'custom',
        custom: {
          type: 'interactive',
          interactive: {
            type: 'button',
            body: { text: 'Tropfender Wasserhahn, Bad. Musterstraße 12, 2. OG. Bitte bis Donnerstag 12 Uhr.' },
            action: {
              buttons: [
                { type: 'reply', reply: { id: 'accept:ticket_42', title: 'Annehmen' } },
                { type: 'reply', reply: { id: 'decline:ticket_42', title: 'Ablehnen' } },
              ],
            },
          },
        },
        to: '4915112345678',
        from: '14157386102',
        channel: 'whatsapp',
      },
    ])
    expect(result).toMatchObject({ providerMessageId: MESSAGE_UUID, acceptedMessages: 2 })
  })

  it('sets one client_ref on every message of a send, generated or given, so that statuses can be mapped', async () => {
    const generated = await sendAndCapture(jobCard)
    const refs = generated.calls.map((call) => (call.body as { client_ref: string }).client_ref)
    expect(refs).toEqual([generated.result.clientRef, generated.result.clientRef])
    expect(generated.result.clientRef).toMatch(UUID)

    const context = setup()
    const given = await context.channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: 'a' }, clientRef: 'job:ticket_42.1' })
    expect(given.clientRef).toBe('job:ticket_42.1')
    expect(context.http.calls[0]?.body).toMatchObject({ client_ref: 'job:ticket_42.1' })
  })

  it('refuses a client_ref the provider would not take, without calling it', async () => {
    for (const clientRef of ['', 'x'.repeat(101), 'has space', 'ümlaut']) {
      const context = setup()
      const error = await failure(context.channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: 'a' }, clientRef }))
      expect(error).toMatchObject({ kind: 'invalid_request', code: 'invalid_client_ref' })
      expect(context.http.calls).toEqual([])
    }
  })

  it('still sends the job when the provider refuses the picture', async () => {
    const context = setup((call) => ((call.body as { message_type: string }).message_type === 'image' ? problem(422, 'https://developer.vonage.com/api-errors/messages#1000') : accepted(call, 0)))
    const result = await context.channel.send({ toE164: RECIPIENT, content: jobCard })
    expect(result).toMatchObject({ providerMessageId: MESSAGE_UUID, acceptedMessages: 1 })
    expect(context.http.calls.map((call) => (call.body as { message_type: string }).message_type)).toEqual(['image', 'custom'])
    expect(context.logger.entries).toContainEqual({ level: 'warn', message: 'vonage picture refused, sending the job without it', fields: { status: 422, code: '1000' } })
  })

  it('sends an interactive message without a header when there is no picture', async () => {
    const { imageUrl: _imageUrl, ...withoutImage } = jobCard
    const { call } = await sendAndCapture(withoutImage)
    const interactive = (call?.body as { custom: { interactive: Record<string, unknown> } }).custom.interactive
    expect(interactive).not.toHaveProperty('header')
    expect(interactive.type).toBe('button')
  })

  it('uses the sandbox host when config.sandbox is true and the production host otherwise', async () => {
    const sandbox = await sendAndCapture({ kind: 'text', text: 'a' }, { sandbox: true })
    const production = await sendAndCapture({ kind: 'text', text: 'a' }, { sandbox: false })
    expect(sandbox.call?.url).toBe('https://messages-sandbox.nexmo.com/v1/messages')
    expect(production.call?.url).toBe('https://api.nexmo.com/v1/messages')
    expect([MESSAGES_SANDBOX_ENDPOINT, MESSAGES_ENDPOINT]).toEqual([sandbox.call?.url, production.call?.url])
  })

  it('writes sender and recipient as E.164 without the plus, whatever the formatting', async () => {
    const context = setup(accepted, { whatsappNumber: '+44 7700 900001' })
    await context.channel.send({ toE164: '+49 (151) 123-45678', content: { kind: 'text', text: 'a' } })
    expect(context.http.calls[0]?.body).toMatchObject({ to: '4915112345678', from: '447700900001' })
  })

  it('falls back to basic auth when the private key is unusable but key and secret are configured', async () => {
    const context = setup(accepted, { apiKey: 'a1b2c3d', apiSecret: 's3cret' }, { readPrivateKey: () => 'nope' })
    await context.channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: 'a' } })
    expect(context.http.calls[0]?.headers.authorization).toBe(`Basic ${Buffer.from('a1b2c3d:s3cret').toString('base64')}`)
  })
})

describe('vonage send: WhatsApp limits', () => {
  const buttonsOf = (body: unknown) =>
    (body as { custom: { interactive: { action: { buttons: { reply: { id: string; title: string } }[] } } } }).custom.interactive.action.buttons
  const bodyTextOf = (body: unknown) => (body as { custom: { interactive: { body: { text: string } } } }).custom.interactive.body.text

  it('shortens button labels to 20 characters and keeps the ids', async () => {
    const { call } = await sendAndCapture({
      ...jobCard,
      quickReplies: [
        { id: 'accept:ticket_42', label: 'Auftrag annehmen und Termin vorschlagen' },
        { id: 'decline:ticket_42', label: '  Nein\n danke  ' },
      ],
    })
    const buttons = buttonsOf(call?.body)
    expect(buttons.map((button) => button.reply.title)).toEqual(['Auftrag annehmen un…', 'Nein danke'])
    expect(buttons.every((button) => button.reply.title.length <= WHATSAPP_LIMITS.buttonTitle)).toBe(true)
    expect(buttons.map((button) => button.reply.id)).toEqual(['accept:ticket_42', 'decline:ticket_42'])
  })

  it('keeps labels unique after shortening', async () => {
    const { call } = await sendAndCapture({
      ...jobCard,
      quickReplies: [
        { id: 'a', label: 'Termin am Donnerstag vormittag' },
        { id: 'b', label: 'Termin am Donnerstag nachmittag' },
        { id: 'c', label: 'Termin am Donnerstag abend' },
      ],
    })
    const titles = buttonsOf(call?.body).map((button) => button.reply.title)
    expect(new Set(titles).size).toBe(3)
    expect(titles).toEqual(['Termin am Donnersta…', 'Termin am Donners… 2', 'Termin am Donners… 3'])
    expect(titles.every((title) => title.length <= 20)).toBe(true)
  })

  it('does not tear an emoji apart when shortening', async () => {
    const { call } = await sendAndCapture({ ...jobCard, quickReplies: [{ id: 'a', label: 'Bin unterwegs 🚐🚐🚐🚐🚐🚐' }] })
    const [title = ''] = buttonsOf(call?.body).map((button) => button.reply.title)
    expect(title).toBe('Bin unterwegs 🚐🚐…')
    expect(title.length).toBeLessThanOrEqual(20)
    expect(title).not.toMatch(LONE_SURROGATE)
  })

  it('sends more than three options as numbered text instead of dropping any, and says so in the log', async () => {
    const quickReplies = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: `Option ${id}` }))
    const { calls, logger } = await sendAndCapture({ ...jobCard, quickReplies })
    expect(calls.map((call) => (call.body as { message_type: string }).message_type)).toEqual(['image'])
    expect((calls[0]?.body as { image: { caption: string } }).image.caption).toContain('5. Option e')
    expect(logger.entries).toContainEqual({ level: 'warn', message: 'vonage quick replies sent as numbered text', fields: { reason: 'too_many_options' } })
  })

  it('sends at most nine numbered options and says so in the log', async () => {
    const quickReplies = Array.from({ length: 11 }, (_, index) => ({ id: `o${index}`, label: `Option ${index}` }))
    const { calls, logger } = await sendAndCapture({ ...jobCard, quickReplies })
    const caption = (calls[0]?.body as { image: { caption: string } }).image.caption
    expect(caption).toContain('9. Option 8')
    expect(caption).not.toContain('10.')
    expect(logger.entries).toContainEqual({ level: 'warn', message: 'vonage quick replies dropped', fields: { given: 11, limit: 9 } })
  })

  it('sends a body over 1024 characters in full as numbered text rather than cutting it, and says so in the log', async () => {
    const text = 'Wasserhahn tropft. '.repeat(80).trim()
    const { calls, logger } = await sendAndCapture({ ...jobCard, text })
    // Fits the 3000-character caption, so it stays one message.
    expect(calls.map((call) => (call.body as { message_type: string }).message_type)).toEqual(['image'])
    expect((calls[0]?.body as { image: { caption: string } }).image.caption.startsWith(text)).toBe(true)
    expect(logger.entries).toContainEqual({ level: 'warn', message: 'vonage quick replies sent as numbered text', fields: { reason: 'body_too_long' } })
  })

  it('keeps a body of exactly 1024 characters in the button message', async () => {
    const text = 'x'.repeat(WHATSAPP_LIMITS.interactiveBody)
    const { call } = await sendAndCapture({ ...jobCard, text })
    expect(bodyTextOf(call?.body)).toBe(text)
  })

  it('shortens long texts and captions to the documented limits', async () => {
    const text = await sendAndCapture({ kind: 'text', text: 'ä'.repeat(5000) })
    expect((text.call?.body as { text: string }).text).toHaveLength(WHATSAPP_LIMITS.text)
    const image = await sendAndCapture({ kind: 'image', imageUrl: 'https://cases.example.com/m', caption: 'x'.repeat(4000) })
    expect((image.call?.body as { image: { caption: string } }).image.caption).toHaveLength(WHATSAPP_LIMITS.caption)
  })

  it('refuses unusable button ids instead of changing them', async () => {
    const cases: [string, { id: string; label: string }[]][] = [
      ['quick_reply_id_too_long', [{ id: 'x'.repeat(257), label: 'Ja' }]],
      ['quick_reply_id_empty', [{ id: '', label: 'Ja' }]],
      ['quick_reply_id_duplicate', [{ id: 'same', label: 'Ja' }, { id: 'same', label: 'Nein' }]],
      ['quick_reply_label_empty', [{ id: 'a', label: '   ' }]],
    ]
    for (const [code, quickReplies] of cases) {
      const context = setup()
      const error = await failure(context.channel.send({ toE164: RECIPIENT, content: { ...jobCard, quickReplies } }))
      expect(error).toMatchObject({ kind: 'invalid_request', retryable: false, code })
      expect(context.http.calls).toEqual([])
    }
  })

  it('accepts an id of exactly 256 characters', async () => {
    const id = 'x'.repeat(256)
    const { call } = await sendAndCapture({ ...jobCard, quickReplies: [{ id, label: 'Ja' }] })
    expect(buttonsOf(call?.body)[0]?.reply.id).toBe(id)
  })

  it('sends an interactive message without buttons as a picture with caption, or as text', async () => {
    const withImage = await sendAndCapture({ ...jobCard, quickReplies: [] })
    expect(withImage.call?.body).toMatchObject({ message_type: 'image', image: { url: jobCard.imageUrl, caption: jobCard.text } })
    const withoutImage = await sendAndCapture({ kind: 'interactive', text: 'Nur Text', quickReplies: [] })
    expect(withoutImage.call?.body).toMatchObject({ message_type: 'text', text: 'Nur Text' })
  })

  it('drops a header picture that is not an https link but still sends the job', async () => {
    const { call, logger } = await sendAndCapture({ ...jobCard, imageUrl: 'http://localhost:8787/media/m_1' })
    const interactive = (call?.body as { custom: { interactive: Record<string, unknown> } }).custom.interactive
    expect(interactive).not.toHaveProperty('header')
    expect(buttonsOf(call?.body)).toHaveLength(2)
    expect(logger.entries).toContainEqual({
      level: 'warn',
      message: 'vonage interactive message sent without picture',
      fields: { reason: 'image_url_not_https' },
    })
  })

  it('refuses an image message whose link is not https, and empty texts', async () => {
    const cases: [string, ResolvedOutbound][] = [
      ['image_url_not_https', { kind: 'image', imageUrl: 'http://localhost:8787/media/m_1' }],
      ['image_url_not_https', { kind: 'image', imageUrl: 'not a url' }],
      ['empty_text', { kind: 'text', text: '  \n ' }],
      ['empty_text', { ...jobCard, text: '' }],
    ]
    for (const [code, content] of cases) {
      const context = setup()
      const error = await failure(context.channel.send({ toE164: RECIPIENT, content }))
      expect(error).toMatchObject({ kind: 'invalid_request', retryable: false, code })
      expect(context.http.calls).toEqual([])
    }
  })

  it("can send quick replies as numbered lines where interactive messages are refused (option interactive: 'plain')", async () => {
    const withImage = await sendAndCapture(jobCard, {}, { interactive: 'plain' })
    expect(withImage.calls).toHaveLength(1)
    expect(withoutRef(withImage.call?.body)).toEqual({
      message_type: 'image',
      image: { url: jobCard.imageUrl, caption: numberedJob },
      to: '4915112345678',
      from: '14157386102',
      channel: 'whatsapp',
    })
    const { imageUrl: _imageUrl, ...withoutImage } = jobCard
    const textOnly = await sendAndCapture(withoutImage, {}, { interactive: 'plain' })
    expect(textOnly.call?.body).toMatchObject({ message_type: 'text', text: numberedJob })
  })

  it('turns a typed number into the quick reply id of the latest numbered message to that person', async () => {
    const { channel } = setup(accepted, {}, { interactive: 'plain' })
    await channel.send({ toE164: RECIPIENT, content: jobCard })
    const inbound = (text: string, from = '4915112345678', context?: string) => ({
      channel: 'whatsapp',
      message_type: 'text',
      message_uuid: 'bbbbbbbb-bbbb-4ccc-8ddd-0123456789ab',
      from,
      to: '14157386102',
      timestamp: '2026-11-28T12:01:00Z',
      text,
      ...(context === undefined ? {} : { context: { message_uuid: context } }),
    })
    expect(channel.parseInbound(inbound(' 2.'))).toEqual([
      expect.objectContaining({ text: ' 2.', quickReplyId: 'decline:ticket_42', replyToProviderMessageId: MESSAGE_UUID }),
    ])
    expect(channel.parseInbound(inbound('1)'))[0]?.quickReplyId).toBe('accept:ticket_42')
    // Out of range, from somebody else, a sentence, or a swipe-reply to another message: left as it is.
    for (const message of [inbound('3'), inbound('1', '4915199999999'), inbound('1 Stunde später'), inbound('1', undefined, 'other-message')]) {
      expect(channel.parseInbound(message)[0]).not.toHaveProperty('quickReplyId')
    }
  })
})

describe('vonage send: errors', () => {
  const text: ResolvedOutbound = { kind: 'text', text: 'Hallo' }
  const send = (handler: FetchHandler, config: Partial<VonageConfig> = {}) => {
    const context = setup(handler, config)
    return { ...context, error: failure(context.channel.send({ toE164: RECIPIENT, content: text })) }
  }

  it('maps provider answers to typed errors that say whether a retry makes sense', async () => {
    const cases: [number, string, Partial<VonageError>][] = [
      [401, 'https://developer.vonage.com/api-errors/#unathorized', { kind: 'auth', retryable: false, code: 'unathorized' }],
      [402, 'https://developer.vonage.com/api-errors', { kind: 'payment', retryable: false }],
      [403, 'https://developer.vonage.com/api-errors', { kind: 'auth', retryable: false }],
      [404, 'https://developer.vonage.com/api-errors', { kind: 'invalid_request', retryable: false }],
      [422, 'https://developer.vonage.com/api-errors/messages#1430', { kind: 'invalid_request', retryable: false, code: '1430' }],
      [429, 'https://developer.vonage.com/api-errors#throttled', { kind: 'rate_limited', retryable: true, code: 'throttled' }],
      [500, 'https://developer.vonage.com/api-errors#internal-error', { kind: 'provider', retryable: true }],
      [503, 'https://developer.vonage.com/api-errors', { kind: 'provider', retryable: true }],
    ]
    for (const [status, type, expected] of cases) {
      const error = await send(() => problem(status, type)).error
      expect(error).toMatchObject({ ...expected, status, operation: 'messages.send' })
    }
  })

  it('reads how long to wait from a 429', async () => {
    const retryAfter = await send(() => jsonResponse(429, {}, { 'retry-after': '7' })).error
    expect(retryAfter.retryAfterSeconds).toBe(7)
    const reset = String(Math.floor(FIXED_NOW.getTime() / 1000) + 90)
    const rateLimitReset = await send(() => jsonResponse(429, {}, { 'x-ratelimit-reset': reset })).error
    expect(rateLimitReset.retryAfterSeconds).toBe(90)
    const neither = await send(() => jsonResponse(429, {})).error
    expect(neither).toMatchObject({ kind: 'rate_limited', retryable: true, retryAfterSeconds: undefined })
  })

  it('treats a failed connection and a timeout as retryable', async () => {
    const refused = await send(() => {
      throw new TypeError('fetch failed')
    }).error
    expect(refused).toMatchObject({ kind: 'network', retryable: true, code: 'fetch_failed' })
    const timedOut = await send(() => {
      throw new DOMException('The operation timed out', 'TimeoutError')
    }).error
    expect(timedOut).toMatchObject({ kind: 'network', retryable: true, code: 'timeout' })
  })

  it('does not retry when the answer is a success without a message UUID', async () => {
    for (const handler of [() => jsonResponse(202, {}), () => new Response('<html>ok</html>', { status: 200 }), () => jsonResponse(202, { message_uuid: 7 })]) {
      expect(await send(handler).error).toMatchObject({ kind: 'invalid_response', retryable: false })
    }
  })

  it('does not follow a redirect with its credentials', async () => {
    const context = setup(() => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/v1/messages' } }))
    const error = await failure(context.channel.send({ toE164: RECIPIENT, content: text }))
    expect(error).toMatchObject({ kind: 'invalid_response', retryable: false, status: 307 })
    expect(context.http.calls).toHaveLength(1)
  })

  it('copes with error bodies that are not problem documents', async () => {
    const error = await send(() => new Response('Bad Gateway', { status: 502 })).error
    expect(error).toMatchObject({ kind: 'provider', retryable: true, status: 502, code: undefined })
  })

  it('refuses a recipient that is not a phone number without calling the provider', async () => {
    for (const toE164 of ['', 'US.13491208655302741918', '+49', 'craftsman@example.com', '+0151123456']) {
      const context = setup()
      const error = await failure(context.channel.send({ toE164, content: text }))
      expect(error).toMatchObject({ kind: 'invalid_request', retryable: false, code: 'invalid_recipient' })
      expect(context.http.calls).toEqual([])
    }
  })

  it('reports an unusable sender number and missing credentials as configuration errors', async () => {
    const badSender = await send(accepted, { whatsappNumber: 'sandbox' }).error
    expect(badSender).toMatchObject({ kind: 'config', retryable: false, code: 'invalid_sender' })
    const context = setup(accepted, {}, { readPrivateKey: () => 'not a key' })
    const noCredentials = await failure(context.channel.send({ toE164: RECIPIENT, content: text }))
    expect(noCredentials).toMatchObject({ kind: 'config', retryable: false, code: 'private_key_invalid' })
    expect(context.http.calls).toEqual([])
  })

  it('keeps recipients, message text, provider wording with numbers and tokens out of errors and logs', async () => {
    const secretText = 'Der Türcode ist 4711'
    const context = setup(() => problem(422, 'https://developer.vonage.com/api-errors/messages#1430', 'Invalid recipient', 'Number 4915112345678 is not allowed, write to ops@example.com'))
    const error = await failure(context.channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: secretText } }))
    const exposed = `${error.message} ${JSON.stringify(error)} ${context.logger.text()}`
    for (const secret of ['4915112345678', '15112345678', 'Türcode', '4711', 'ops@example.com', 'Bearer', 'eyJ']) {
      expect(exposed).not.toContain(secret)
    }
    expect(error.message).toBe('vonage messages.send failed: invalid_request, http 422, code 1430, not retryable')
    expect(error.detail).toBe('Invalid recipient | Number # is not allowed, write to [email]')
    expect(context.logger.entries).toContainEqual(
      expect.objectContaining({ level: 'warn', message: 'vonage send failed', fields: expect.objectContaining({ kind: 'invalid_request', code: '1430', contentKind: 'text' }) }),
    )
  })

  it('logs an accepted message without its content', async () => {
    const { logger } = await sendAndCapture({ kind: 'text', text: 'Der Türcode ist 4711' })
    expect(logger.entries).toEqual([{ level: 'info', message: 'vonage message accepted', fields: { channel: 'whatsapp', contentKind: 'text', messages: 1 } }])
  })
})

describe('vonage send: interactive messages the provider refuses', () => {
  const refused = () => problem(422, 'https://developer.vonage.com/api-errors/messages#1440', 'Invalid message type')
  const messageTypes = (calls: { body: unknown }[]) => calls.map((call) => (call.body as { message_type: string }).message_type)
  const isCustom = (body: unknown) => (body as { message_type: string }).message_type === 'custom'

  it('sends the options once more as numbered text, by default', async () => {
    const context = setup((call, index) => (isCustom(call.body) ? refused() : accepted(call, index)))
    const result = await context.channel.send({ toE164: RECIPIENT, content: jobCard })

    expect(result).toMatchObject({ providerMessageId: MESSAGE_UUID, acceptedMessages: 2 })
    expect(messageTypes(context.http.calls)).toEqual(['image', 'custom', 'text'])
    expect(context.http.calls[2]?.body).toMatchObject({ text: numberedJob, to: '4915112345678' })
    expect(context.logger.entries).toEqual([
      { level: 'warn', message: 'vonage interactive message refused, sending numbered text replies', fields: { status: 422, code: '1440' } },
      { level: 'info', message: 'vonage message accepted', fields: { channel: 'whatsapp', contentKind: 'interactive', messages: 2 } },
    ])
  })

  it('sends numbered text for the next jobs and tries buttons again after interactiveRetryAfterMs', async () => {
    let at = FIXED_NOW.getTime()
    const context = setup((call, index) => (isCustom(call.body) ? refused() : accepted(call, index)), {}, { now: () => new Date(at), interactiveRetryAfterMs: 60_000 })
    const { imageUrl: _imageUrl, ...textJob } = jobCard
    await context.channel.send({ toE164: RECIPIENT, content: textJob })
    await context.channel.send({ toE164: RECIPIENT, content: textJob })
    at += 60_000
    await context.channel.send({ toE164: RECIPIENT, content: textJob })
    expect(messageTypes(context.http.calls)).toEqual(['custom', 'text', 'text', 'custom', 'text'])
  })

  it('reports the failure when the numbered text is refused as well', async () => {
    const context = setup(() => problem(422, 'https://developer.vonage.com/api-errors/messages#1430', 'Invalid recipient'))
    const { imageUrl: _imageUrl, ...textJob } = jobCard
    const error = await failure(context.channel.send({ toE164: RECIPIENT, content: textJob }))
    expect(error).toMatchObject({ kind: 'invalid_request', retryable: false, code: '1430' })
    expect(messageTypes(context.http.calls)).toEqual(['custom', 'text'])
  })

  it('does not send a second message when the first may be on its way or the refusal is not about the message', async () => {
    const answers: (() => Response)[] = [
      () => problem(401, 'https://developer.vonage.com/api-errors#unauthorized'),
      () => problem(402, 'https://developer.vonage.com/api-errors'),
      () => problem(429, 'https://developer.vonage.com/api-errors#throttled'),
      () => problem(500, 'https://developer.vonage.com/api-errors#internal-error'),
      () => jsonResponse(202, {}),
      () => {
        throw new DOMException('The operation timed out', 'TimeoutError')
      },
    ]
    for (const answer of answers) {
      const context = setup(answer)
      await failure(context.channel.send({ toE164: RECIPIENT, content: jobCard }))
      expect(context.http.calls).toHaveLength(1)
    }
  })

  it('falls back only for messages with buttons', async () => {
    const context = setup(refused)
    await failure(context.channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: 'Hallo' } }))
    await failure(context.channel.send({ toE164: RECIPIENT, content: { ...jobCard, quickReplies: [] } }))
    expect(context.http.calls).toHaveLength(2)
  })

  it("reports a refusal as an InteractiveRejectedError with interactive: 'buttons'", async () => {
    const context = setup((call, index) => (isCustom(call.body) ? refused() : accepted(call, index)), {}, { interactive: 'buttons' })
    const error = await failure(context.channel.send({ toE164: RECIPIENT, content: jobCard }))
    expect(error).toBeInstanceOf(InteractiveRejectedError)
    expect(error).toMatchObject({ kind: 'invalid_request', retryable: false, code: 'interactive_rejected', providerCode: '1440', status: 422 })
    expect(messageTypes(context.http.calls)).toEqual(['image', 'custom'])
  })

  it('spaces the second message like any other send in the sandbox', async () => {
    const waits: number[] = []
    const context = setup(
      (call, index) => (isCustom(call.body) ? refused() : accepted(call, index)),
      { sandbox: true },
      { minSendIntervalMs: undefined, sleep: async (ms) => void waits.push(ms) },
    )
    await context.channel.send({ toE164: RECIPIENT, content: jobCard })
    expect(waits).toEqual([1100, 2200])
  })
})

describe('vonage send: pacing', () => {
  it('spaces sends in the sandbox so that a burst does not run into the one-message-per-second limit', async () => {
    const waits: number[] = []
    const sleep = async (milliseconds: number) => {
      waits.push(milliseconds)
    }
    const context = setup(accepted, { sandbox: true }, { minSendIntervalMs: undefined, sleep })
    for (let i = 0; i < 3; i += 1) await context.channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: `Nachricht ${i}` } })
    expect(waits).toEqual([1100, 2200])
    expect(context.http.calls).toHaveLength(3)
  })

  it('does not wait in production', async () => {
    const waits: number[] = []
    const context = setup(accepted, { sandbox: false }, { minSendIntervalMs: undefined, sleep: async (ms) => void waits.push(ms) })
    for (let i = 0; i < 3; i += 1) await context.channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: 'a' } })
    expect(waits).toEqual([])
  })

  it('does not spend a slot on a message that is refused before sending', async () => {
    const waits: number[] = []
    const context = setup(accepted, { sandbox: true }, { minSendIntervalMs: undefined, sleep: async (ms) => void waits.push(ms) })
    await failure(context.channel.send({ toE164: 'nobody', content: { kind: 'text', text: 'a' } }))
    await context.channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: 'a' } })
    expect(waits).toEqual([])
  })
})

describe('vonage sms (extension)', () => {
  function sms(config: Partial<VonageConfig> = {}, options: Parameters<typeof createVonageSms>[2] = {}) {
    const http = fakeFetch(accepted)
    const logger = recordingLogger()
    const channel = createVonageSms(testConfig(config), { logger }, { fetch: http.fetch, readPrivateKey: keyReader().read, now: fixedNow, ...options })
    return { channel, http, logger }
  }

  it('sends plain text through the production host even when the sandbox flag is set', async () => {
    const { channel, http } = sms({ sandbox: true }, { from: 'Arbio' })
    expect(channel.channel).toBe('sms')
    const result = await channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: 'Ihr Auftrag wartet.' } })
    expect(result).toMatchObject({ providerMessageId: MESSAGE_UUID, acceptedMessages: 1 })
    expect(http.calls[0]?.url).toBe('https://api.nexmo.com/v1/messages')
    expect(withoutRef(http.calls[0]?.body)).toEqual({ message_type: 'text', text: 'Ihr Auftrag wartet.', to: '4915112345678', from: 'Arbio', channel: 'sms' })
  })

  it('turns pictures into links and quick replies into numbered lines', async () => {
    const { channel, http } = sms()
    await channel.send({ toE164: RECIPIENT, content: jobCard })
    await channel.send({ toE164: RECIPIENT, content: { kind: 'image', imageUrl: 'https://cases.example.com/m', caption: 'Foto' } })
    expect(http.calls[0]?.body).toMatchObject({
      channel: 'sms',
      from: '14157386102',
      text: `${numberedJob}\n${jobCard.imageUrl}`,
    })
    expect(http.calls[1]?.body).toMatchObject({ text: 'Foto\nhttps://cases.example.com/m' })
  })

  it('refuses a sender that is neither a number nor a short sender id', async () => {
    const { channel, http } = sms({}, { from: 'much too long sender name' })
    const error = await failure(channel.send({ toE164: RECIPIENT, content: { kind: 'text', text: 'a' } }))
    expect(error).toMatchObject({ kind: 'config', code: 'invalid_sender' })
    expect(http.calls).toEqual([])
  })
})

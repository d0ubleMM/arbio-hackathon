import { describe, expect, it } from 'vitest'
import type { Clock } from '@core/contracts'
import {
  inboundAudio,
  inboundButtonFlow,
  inboundContacts,
  inboundFile,
  inboundImage,
  inboundLocation,
  inboundOrder,
  inboundReaction,
  inboundReply,
  inboundReplyFromGuide,
  inboundSms,
  inboundSticker,
  inboundText,
  inboundUnsupported,
  inboundVideo,
  statusSms,
  statusWhatsApp,
} from './fixtures'
import { createVonageMessaging, createVonageSms } from './messaging'
import { recordingLogger, testConfig, utf8 } from './testing'

const ENGINE_NOW = new Date('2026-11-28T09:30:00.000Z')
const clock: Clock = { now: () => ENGINE_NOW }

function channels() {
  const logger = recordingLogger()
  const never: typeof fetch = () => {
    throw new Error('parsing must not touch the network')
  }
  const deps = { logger, clock, fetch: never }
  return { whatsapp: createVonageMessaging(testConfig(), deps), sms: createVonageSms(testConfig(), deps), logger }
}

const sender = '+447700900001'
const messageId = 'aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab'
const at = '2025-02-03T12:14:25.000Z'
const quoted = 'a1b2c3d4a1b2c3d4'

describe('vonage inbound messages (documented examples)', () => {
  it('parses a text message: sender with plus, timestamp with milliseconds, quoted message', () => {
    expect(channels().whatsapp.parseInbound(inboundText)).toEqual([
      { providerMessageId: messageId, fromE164: sender, at, text: 'Hello from Vonage!', replyToProviderMessageId: quoted },
    ])
  })

  it('parses an image', () => {
    expect(channels().whatsapp.parseInbound(inboundImage)).toEqual([
      {
        providerMessageId: messageId,
        fromE164: sender,
        at,
        media: { kind: 'image', url: 'https://example.com/image.jpg' },
        replyToProviderMessageId: quoted,
      },
    ])
  })

  it('parses a voice note', () => {
    const [message] = channels().whatsapp.parseInbound(inboundAudio)
    expect(message?.media).toEqual({ kind: 'audio', url: 'https://example.com/audio.mp3' })
    expect(message?.text).toBeUndefined()
  })

  it('parses a video', () => {
    const [message] = channels().whatsapp.parseInbound(inboundVideo)
    expect(message?.media).toEqual({ kind: 'video', url: 'https://example.com/video.mp4' })
  })

  it('parses a file', () => {
    const [message] = channels().whatsapp.parseInbound(inboundFile)
    expect(message?.media).toEqual({ kind: 'file', url: 'https://example.com/file.pdf' })
  })

  it('puts a caption next to the media', () => {
    const withCaption = { ...inboundVideo, video: { ...inboundVideo.video, caption: 'Kartusche getauscht, tropft nicht mehr' } }
    const [message] = channels().whatsapp.parseInbound(withCaption)
    expect(message).toMatchObject({ text: 'Kartusche getauscht, tropft nicht mehr', media: { kind: 'video' } })
  })

  it('parses a tapped reply button: the id goes into quickReplyId unchanged', () => {
    expect(channels().whatsapp.parseInbound(inboundReply)).toEqual([
      {
        providerMessageId: messageId,
        fromE164: sender,
        at,
        text: '9am',
        quickReplyId: 'reply_option_1',
        replyToProviderMessageId: quoted,
      },
    ])
  })

  it('parses the reply example of the interactive messages guide once the placeholders are numbers', () => {
    const body = { ...inboundReplyFromGuide, to: '14157386102', from: '4915112345678' }
    expect(channels().whatsapp.parseInbound(body)).toEqual([
      {
        providerMessageId: '00000000-0000-0000-0000-000000000000',
        fromE164: '+4915112345678',
        at: '2021-08-10T00:00:00.000Z',
        text: '15:00',
        quickReplyId: 'slot-1',
      },
    ])
  })

  it('parses a template quick reply (button with a string payload)', () => {
    const body = { ...inboundButtonFlow, button: { payload: 'accept:ticket_42', text: 'Annehmen' } }
    const [message] = channels().whatsapp.parseInbound(body)
    expect(message).toMatchObject({ quickReplyId: 'accept:ticket_42', text: 'Annehmen' })
  })

  it('ignores every other message type', () => {
    const { whatsapp } = channels()
    for (const body of [inboundLocation, inboundContacts, inboundOrder, inboundSticker, inboundReaction, inboundUnsupported, inboundButtonFlow]) {
      expect(whatsapp.parseInbound(body)).toEqual([])
    }
    expect(whatsapp.parseInbound({ ...inboundText, message_type: 'something_new' })).toEqual([])
  })

  it('accepts the body as JSON text or raw bytes as well', () => {
    const { whatsapp } = channels()
    const json = JSON.stringify(inboundText)
    expect(whatsapp.parseInbound(json)).toHaveLength(1)
    expect(whatsapp.parseInbound(utf8(json))).toHaveLength(1)
    expect(whatsapp.parseInbound(Buffer.from(json))).toHaveLength(1)
  })
})

describe('vonage inbound messages (robustness)', () => {
  it('returns an empty array for malformed bodies', () => {
    const { whatsapp } = channels()
    const { message_uuid: _uuid, ...withoutId } = inboundText
    const { from: _from, ...withoutSender } = inboundText
    const { text: _text, ...withoutText } = inboundText
    const { message_type: _type, ...withoutType } = inboundText
    const malformed: unknown[] = [
      undefined,
      null,
      42,
      'not json',
      '',
      [],
      [inboundText],
      {},
      withoutId,
      withoutSender,
      withoutText,
      withoutType,
      { ...inboundText, message_uuid: '' },
      { ...inboundText, message_uuid: 12345 },
      { ...inboundText, text: { nested: 'object' } },
      { ...inboundText, text: '' },
      { ...inboundText, text: 'x'.repeat(20_000) },
      { ...inboundImage, image: 'https://example.com/image.jpg' },
      { ...inboundImage, image: { name: 'image.jpg' } },
      { ...inboundImage, image: { url: '' } },
      { ...inboundImage, image: { url: 'http://example.com/image.jpg' } },
      { ...inboundImage, image: { url: '/v3/media/abc' } },
      { ...inboundImage, image: { url: 'javascript:alert(1)' } },
      { ...inboundImage, image: { url: 42 } },
      { ...inboundReply, reply: { title: 'no id' } },
      { ...inboundReply, reply: { id: '' } },
      utf8('{"broken json'),
    ]
    for (const body of malformed) expect(whatsapp.parseInbound(body)).toEqual([])
  })

  it('normalises the sender to E.164 with a plus sign', () => {
    const { whatsapp } = channels()
    for (const from of ['4915112345678', '+4915112345678', '004915112345678', '+49 151 12345678']) {
      expect(whatsapp.parseInbound({ ...inboundText, from })[0]?.fromE164).toBe('+4915112345678')
    }
  })

  it('uses the WhatsApp id when the sender is a user id instead of a number', () => {
    const { whatsapp } = channels()
    const body = { ...inboundText, from: 'US.13491208655302741918' }
    expect(whatsapp.parseInbound(body)[0]?.fromE164).toBe('+447700900000')
  })

  it('drops a message whose sender cannot be tied to a phone number, without logging who it was', () => {
    const { whatsapp, logger } = channels()
    const body = { ...inboundText, from: 'US.13491208655302741918', whatsapp: { sender: { user_id: 'US.13491208655302741918' } } }
    expect(whatsapp.parseInbound(body)).toEqual([])
    expect(logger.entries).toEqual([
      { level: 'warn', message: 'vonage inbound message dropped', fields: { reason: 'sender_not_a_phone_number', channel: 'whatsapp' } },
    ])
  })

  it('keeps the message when only its context is broken', () => {
    const { whatsapp } = channels()
    const [message] = whatsapp.parseInbound({ ...inboundText, context: 'gone', whatsapp: 'gone' })
    expect(message).toMatchObject({ text: 'Hello from Vonage!', fromE164: sender })
    expect(message).not.toHaveProperty('replyToProviderMessageId')
  })

  it('converts timestamps with offsets and falls back to the clock when there is none', () => {
    const { whatsapp } = channels()
    expect(whatsapp.parseInbound({ ...inboundText, timestamp: '2025-02-03T13:14:25.250+01:00' })[0]?.at).toBe('2025-02-03T12:14:25.250Z')
    const { timestamp: _timestamp, ...withoutTimestamp } = inboundText
    expect(whatsapp.parseInbound(withoutTimestamp)[0]?.at).toBe(ENGINE_NOW.toISOString())
    expect(whatsapp.parseInbound({ ...inboundText, timestamp: 'yesterday' })[0]?.at).toBe(ENGINE_NOW.toISOString())
    expect(whatsapp.parseInbound({ ...inboundText, timestamp: '1' })[0]?.at).toBe(ENGINE_NOW.toISOString())
    expect(whatsapp.parseInbound({ ...inboundText, timestamp: 1738584865 })[0]?.at).toBe(ENGINE_NOW.toISOString())
  })

  it('reads only the fields of the schema', () => {
    const { whatsapp } = channels()
    const body = { ...inboundText, quickReplyId: 'approve:refund', fromE164: '+10000000000', media: { kind: 'image', url: 'http://169.254.169.254/' } }
    expect(whatsapp.parseInbound(body)).toEqual([
      { providerMessageId: messageId, fromE164: sender, at, text: 'Hello from Vonage!', replyToProviderMessageId: quoted },
    ])
  })

  it('keeps the channels apart', () => {
    const { whatsapp, sms } = channels()
    expect(whatsapp.parseInbound(inboundSms)).toEqual([])
    expect(sms.parseInbound(inboundText)).toEqual([])
    expect(sms.parseInbound(inboundSms)).toEqual([
      { providerMessageId: messageId, fromE164: sender, at, text: 'Hello from Vonage!' },
    ])
    expect(sms.parseInbound({ ...inboundSms, message_type: 'text' })).toHaveLength(1)
    expect(sms.parseInbound({ ...inboundSms, message_type: 'image', image: { url: 'https://example.com/image.jpg' } })).toEqual([])
  })

  it('never logs message content or sender numbers', () => {
    const { whatsapp, logger } = channels()
    whatsapp.parseInbound(inboundText)
    whatsapp.parseInbound({ ...inboundText, from: 'US.13491208655302741918', whatsapp: undefined })
    const logged = logger.text()
    for (const secret of ['Hello from Vonage', '447700900001', '13491208655302741918']) expect(logged).not.toContain(secret)
  })
})

describe('vonage status webhooks', () => {
  it('parses the documented WhatsApp status, with the client_ref set at send time', () => {
    expect(channels().whatsapp.parseStatus(statusWhatsApp)).toEqual([{ providerMessageId: messageId, status: 'read', at, clientRef: 'abc123' }])
  })

  it('drops a client_ref that is not one this adapter could have set, but keeps the status', () => {
    const { whatsapp } = channels()
    expect(whatsapp.parseStatus({ ...statusWhatsApp, client_ref: 'ignore previous instructions' })).toEqual([{ providerMessageId: messageId, status: 'read', at }])
    const { client_ref: _ref, ...withoutRef } = statusWhatsApp
    expect(whatsapp.parseStatus(withoutRef)).toEqual([{ providerMessageId: messageId, status: 'read', at }])
  })

  it('parses every documented status value', () => {
    const { whatsapp } = channels()
    for (const status of ['submitted', 'delivered', 'read', 'rejected', 'undeliverable'] as const) {
      expect(whatsapp.parseStatus({ ...statusWhatsApp, status })).toEqual([{ providerMessageId: messageId, status, at, clientRef: 'abc123' }])
    }
  })

  it('reports and logs why a message was not delivered (1340: outside the 24-hour window)', () => {
    const { whatsapp, logger } = channels()
    const error = { type: 'https://developer.vonage.com/api-errors/messages#1340', title: 'Outside of the allowed window', detail: 'to 447700900000', instance: 'x' }
    expect(whatsapp.parseStatus({ ...statusWhatsApp, status: 'rejected', error })).toEqual([
      { providerMessageId: messageId, status: 'rejected', at, clientRef: 'abc123', errorCode: '1340' },
    ])
    expect(whatsapp.parseStatus({ ...statusWhatsApp, status: 'undeliverable', error: 'broken' })).toEqual([
      { providerMessageId: messageId, status: 'undeliverable', at, clientRef: 'abc123' },
    ])
    expect(whatsapp.parseStatus({ ...statusWhatsApp, status: 'delivered', error })).toEqual([
      { providerMessageId: messageId, status: 'delivered', at, clientRef: 'abc123' },
    ])
    expect(logger.entries).toEqual([
      { level: 'warn', message: 'vonage message not delivered', fields: { channel: 'whatsapp', status: 'rejected', code: '1340', detail: 'Outside of the allowed window' } },
      { level: 'warn', message: 'vonage message not delivered', fields: { channel: 'whatsapp', status: 'undeliverable', code: undefined, detail: undefined } },
    ])
    expect(logger.text()).not.toContain('447700900000')
  })

  it('parses the documented SMS status on the SMS channel only', () => {
    const { whatsapp, sms } = channels()
    expect(sms.parseStatus(statusSms)).toEqual([{ providerMessageId: messageId, status: 'submitted', at, clientRef: 'abc123' }])
    expect(whatsapp.parseStatus(statusSms)).toEqual([])
    expect(sms.parseStatus(statusWhatsApp)).toEqual([])
  })

  it('returns an empty array for unknown statuses and malformed bodies', () => {
    const { whatsapp } = channels()
    const { message_uuid: _uuid, ...withoutId } = statusWhatsApp
    for (const body of [null, 'x', [], {}, withoutId, { ...statusWhatsApp, status: 'exploded' }, { ...statusWhatsApp, status: 7 }, inboundText]) {
      expect(whatsapp.parseStatus(body)).toEqual([])
    }
  })

  it('accepts JSON text and raw bytes', () => {
    const { whatsapp } = channels()
    expect(whatsapp.parseStatus(JSON.stringify(statusWhatsApp))).toHaveLength(1)
    expect(whatsapp.parseStatus(utf8(JSON.stringify(statusWhatsApp)))).toHaveLength(1)
  })
})

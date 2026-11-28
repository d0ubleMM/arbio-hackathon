import { describe, expect, it } from 'vitest'
import type { WebhookRequest } from '@core/contracts'
import { withSendBudget } from './budget'
import { createVonageMessaging } from './messaging'
import { fakeFetch, fixedNow, jsonResponse, keyReader, recordingLogger, testConfig, utf8, webhookToken } from './testing'

/**
 * The path one job takes through this adapter: job card out, button tap in, voice note in and downloaded.
 * Everything the provider would send is built here the way its documentation describes it.
 */
describe('a job on WhatsApp, end to end through the adapter', () => {
  const JOB_MESSAGE = 'aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab'
  const VOICE_NOTE_URL = 'https://api-eu.nexmo.com/v3/media/1b456509-974c-458b-aafa-45fc48a4d976'
  const CRAFTSMAN = '+4915112345678'

  function signed(body: object): WebhookRequest {
    const rawBody = utf8(JSON.stringify(body))
    return {
      method: 'POST',
      url: 'https://cases.example.com/webhooks/vonage/inbound',
      headers: { authorization: `Bearer ${webhookToken(rawBody)}`, 'content-type': 'application/json' },
      rawBody,
    }
  }

  it('sends the job, reads the tap on "Annehmen" and fetches the voice note that follows', async () => {
    const logger = recordingLogger()
    const http = fakeFetch((call) =>
      call.method === 'POST'
        ? jsonResponse(202, { message_uuid: JOB_MESSAGE })
        : new Response(Buffer.from('OggS-voice-note'), { status: 200, headers: { 'content-type': 'audio/ogg; codecs=opus' } }),
    )
    const whatsapp = withSendBudget(
      createVonageMessaging(testConfig(), { logger }, { fetch: http.fetch, readPrivateKey: keyReader().read, now: fixedNow, minSendIntervalMs: 0 }),
      100,
      logger,
    )

    const sent = await whatsapp.send({
      toE164: CRAFTSMAN,
      content: {
        kind: 'interactive',
        text: 'Wasserhahn im Bad tropft auch nach dem Zudrehen. Armatur: Grohe Eurosmart.',
        imageUrl: 'https://cases.example.com/media/m_7?exp=1795870000&aud=provider&sig=abc',
        quickReplies: [
          { id: 'accept:ticket_42', label: 'Annehmen' },
          { id: 'decline:ticket_42', label: 'Ablehnen' },
        ],
      },
    })
    expect(sent.providerMessageId).toBe(JOB_MESSAGE)
    // The picture and the button message: two of the sandbox's messages.
    expect(whatsapp.remainingSends()).toBe(98)

    const tap = signed({
      to: '14157386102',
      from: '4915112345678',
      channel: 'whatsapp',
      message_uuid: 'bbbbbbbb-cccc-4ddd-8eee-0123456789ab',
      timestamp: '2026-11-28T12:01:10Z',
      context_status: 'available',
      context: { message_uuid: JOB_MESSAGE, message_from: '14157386102' },
      message_type: 'reply',
      reply: { id: 'accept:ticket_42', title: 'Annehmen' },
    })
    expect(whatsapp.verifyWebhook(tap)).toBe(true)
    expect(whatsapp.parseInbound(JSON.parse(Buffer.from(tap.rawBody).toString('utf8')))).toEqual([
      {
        providerMessageId: 'bbbbbbbb-cccc-4ddd-8eee-0123456789ab',
        fromE164: CRAFTSMAN,
        at: '2026-11-28T12:01:10.000Z',
        text: 'Annehmen',
        quickReplyId: 'accept:ticket_42',
        replyToProviderMessageId: sent.providerMessageId,
      },
    ])

    const voiceNote = signed({
      to: '14157386102',
      from: '4915112345678',
      channel: 'whatsapp',
      message_uuid: 'cccccccc-dddd-4eee-8fff-0123456789ab',
      timestamp: '2026-11-28T14:30:00Z',
      context_status: 'none',
      message_type: 'audio',
      audio: { url: VOICE_NOTE_URL },
    })
    expect(whatsapp.verifyWebhook(voiceNote)).toBe(true)
    const [message] = whatsapp.parseInbound(voiceNote.rawBody)
    expect(message).toEqual({
      providerMessageId: 'cccccccc-dddd-4eee-8fff-0123456789ab',
      fromE164: CRAFTSMAN,
      at: '2026-11-28T14:30:00.000Z',
      media: { kind: 'audio', url: VOICE_NOTE_URL },
    })
    if (message?.media === undefined) throw new Error('expected a media reference')
    const audio = await whatsapp.downloadMedia(message.media)
    expect(audio.mime).toBe('audio/ogg')
    expect(Buffer.from(audio.bytes).toString('utf8')).toBe('OggS-voice-note')

    expect(http.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST https://messages-sandbox.nexmo.com/v1/messages',
      'POST https://messages-sandbox.nexmo.com/v1/messages',
      `GET ${VOICE_NOTE_URL}`,
    ])
    expect(logger.entries.filter((entry) => entry.level !== 'info')).toEqual([])
    for (const secret of ['4915112345678', 'Wasserhahn', 'accept:ticket_42', 'Bearer']) expect(logger.text()).not.toContain(secret)
  })

  it('drops a forged follow-up: right sender, no valid signature, media on an internal address', async () => {
    const logger = recordingLogger()
    const http = fakeFetch(() => new Response('internal metadata', { status: 200 }))
    const whatsapp = createVonageMessaging(testConfig(), { logger }, { fetch: http.fetch, readPrivateKey: keyReader().read, now: fixedNow })

    const forged = {
      to: '14157386102',
      from: '4915112345678',
      channel: 'whatsapp',
      message_uuid: 'dddddddd-eeee-4fff-8aaa-0123456789ab',
      timestamp: '2026-11-28T15:00:00Z',
      message_type: 'image',
      image: { url: 'https://169.254.169.254/latest/meta-data/iam/security-credentials/' },
    }
    const rawBody = utf8(JSON.stringify(forged))
    const request: WebhookRequest = { method: 'POST', url: '/webhooks/vonage/inbound', headers: { authorization: `Bearer ${webhookToken(rawBody, { secret: 'guessed' })}` }, rawBody }
    expect(whatsapp.verifyWebhook(request)).toBe(false)

    // Even if a caller parsed it anyway, the download guard holds.
    const [message] = whatsapp.parseInbound(forged)
    if (message?.media === undefined) throw new Error('expected a media reference')
    await expect(whatsapp.downloadMedia(message.media)).rejects.toMatchObject({ kind: 'media_rejected', code: 'url_not_allowed' })
    expect(http.calls).toEqual([])
  })
})

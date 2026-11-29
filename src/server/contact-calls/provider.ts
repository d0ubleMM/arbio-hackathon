import { z } from 'zod'
import { createVonageAuth } from '@adapters/vonage/auth'
import type { ContactTurn } from './proposal'
import type { Logger } from '@core/contracts'
import { fileUrl, legId, type NativeWhatsAppCallingConfig } from '../phone-handoff/provider'

export const hookPath = '/api/contact-calls/provider'
export type NativeContactConfig = NativeWhatsAppCallingConfig & { privateKeyPath: string }

export function contactNumbers(raw?: string): Map<string, string> {
  if (!raw?.trim()) return new Map()
  const entries = z
    .record(z.string().regex(/^[\w.-]{1,127}$/), z.string().regex(/^\+[1-9]\d{6,14}$/))
    .parse(JSON.parse(raw))
  if (new Set(Object.values(entries)).size !== Object.keys(entries).length)
    throw Error('Each operational contact needs its own WhatsApp number')
  return new Map(Object.entries(entries).map(([key, phone]) => [key, phone.slice(1)]))
}

export function configuredContacts(raw: string | undefined, logger: Pick<Logger, 'warn'>) {
  try {
    return contactNumbers(raw)
  } catch {
    logger.warn('start.contact_numbers_disabled', { reason: 'invalid_mapping' })
    return new Map<string, string>()
  }
}

export class ContactRequestRejected extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}
export function createContactTransport(config: NativeContactConfig, logger: Logger, send = fetch) {
  const auth = createVonageAuth(config, { logger, now: () => new Date() })
  async function request(url: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
    const authorization = auth.mediaAuthorization()
    if (!authorization) throw new ContactRequestRejected('WhatsApp calling credentials unavailable')
    const response = await send(url, {
      method,
      headers: { authorization, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if ([400, 401, 403, 404, 422, 429].includes(response.status))
      throw new ContactRequestRejected('WhatsApp provider rejected the request', response.status)
    if (!response.ok) throw Error('WhatsApp provider did not confirm the request')
    return response
  }
  return {
    async permission(target: string) {
      const res = await request('https://api.nexmo.com/v1/messages', {
        to: target,
        from: config.number,
        channel: 'whatsapp',
        message_type: 'custom',
        custom: { type: 'call_permission_request' },
      })
      return z.object({ message_uuid: legId }).parse(await res.json()).message_uuid
    },
    async dial(target: string, id: string) {
      const url = config.origin + hookPath + '/' + id
      const res = await request('https://api.nexmo.com/v1/calls', {
        to: [{ type: 'whatsapp', number: target }],
        from: { type: 'whatsapp', number: config.number },
        answer_url: [url + '/answer'],
        answer_method: 'POST',
        event_url: [url + '/event'],
        event_method: 'POST',
        ringing_timer: 45,
        length_timer: 3600,
      })
      return z.object({ uuid: legId }).parse(await res.json()).uuid
    },
    async prompt(desk: string, code: string, lang: 'de' | 'en') {
      const spoken = code.split('').join(', ')
      const text =
        lang === 'de'
          ? 'Arbio Service Desk. Für die Mitschrift geben Sie bitte den Code ' +
            spoken +
            ' im geöffneten Ticket ein. Ohne Eingabe führen Sie das Gespräch ohne Mitschrift.'
          : 'Arbio Service Desk. To consent to transcription, enter ' +
            spoken +
            ' in your open ticket. Without the code the conversation continues without recording.'
      await request(
        'https://api.nexmo.com/v1/calls/' + legId.parse(desk) + '/talk',
        { text, language: lang === 'de' ? 'de-DE' : 'en-US' },
        'PUT',
      )
    },
    async record(conversation: string, id: string, language: 'de' | 'en') {
      const url = config.origin + hookPath + '/' + id
      const cid = z
        .string()
        .regex(/^CON-[a-f0-9-]{32,36}$/i)
        .parse(conversation)
      await request(
        'https://api.nexmo.com/v1/conversations/' + cid + '/record',
        {
          action: 'start',
          split: 'conversation',
          retention_ttl: 1,
          timeout: 3600,
          event_url: [url + '/recording'],
          event_method: 'POST',
          transcription: {
            language: language === 'de' ? 'de-DE' : 'en-US',
            event_url: [url + '/transcript'],
            event_method: 'POST',
          },
        },
        'PUT',
      )
    },
    async transcript(url: string) {
      if (!fileUrl(url)) throw Error('Invalid provider file')
      const res = await request(url)
      if (!res.body) throw Error('Empty provider file')
      const reader = res.body.getReader()
      let size = 0
      const chunks: Uint8Array[] = []
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > 5 * 1024 * 1024) {
            await reader.cancel()
            throw Error('Provider file too large')
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      const channel = z.object({
        transcript: z
          .array(
            z.object({
              sentence: z.string().trim().min(1).max(2000),
              timestamp: z.number().nonnegative(),
              words: z
                .array(z.object({ confidence: z.number().min(0).max(1) }))
                .max(400)
                .optional(),
            }),
          )
          .max(1500),
      })
      const file = z
        .object({ channels: z.tuple([channel, channel]) })
        .parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      return file.channels
        .flatMap((ch, i) =>
          ch.transcript.map((turn) => ({
            at: turn.timestamp,
            speaker: i === 0 ? ('contact' as const) : ('staff' as const),
            text: turn.sentence,
            ...(turn.words?.some((w) => w.confidence < 0.65) && { uncertain: true }),
          })),
        )
        .sort((a, b) => a.at - b.at)
        .map(({ at: _at, ...turn }): ContactTurn => turn)
    },
    async hangup(id: string) {
      try {
        await request('https://api.nexmo.com/v1/calls/' + legId.parse(id), { action: 'hangup' }, 'PUT')
      } catch (error) {
        if (!(error instanceof ContactRequestRejected && error.status === 404)) throw error
      }
    },
  }
}
export type ContactTransport = ReturnType<typeof createContactTransport>

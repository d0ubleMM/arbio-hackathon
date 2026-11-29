import { Hono } from 'hono'
import { z } from 'zod'
import type { CaseId, EventStore, HttpDeps, ReservationId } from '@core/contracts'
import type { AppEnv } from '../http/types'
import { readLimited } from '../http/body'
import { createGuestWhatsApp } from '../whatsapp/channel'
import { guestSender } from '../whatsapp/caller-binding'
import { createWhatsAppAttachment } from '../whatsapp/media'
import { openWhatsAppStore } from '../whatsapp/store'
import {
  createMetaGraph,
  metaMessageId,
  metaWebhookPath,
  sameToken,
  validMetaSignature,
  type MetaConfig,
} from './graph'
import { metaMediaReader } from './attachments'
import { openMetaCalls } from './calls'
import { callBinding, enrollment } from './binding'

const id = z.string().min(1).max(512)
const time = z
  .string()
  .regex(/^\d{1,11}$/)
  .transform((v) => Number(v) * 1000)
const media = z.object({ id: z.string().regex(/^\d{1,32}$/), caption: z.string().max(6000).optional() })
const message = z.object({
  id,
  from: z.string(),
  timestamp: time,
  type: z.string(),
  context: z.object({ id }).optional(),
  text: z.object({ body: z.string().max(6000) }).optional(),
  image: media.optional(),
  audio: media.optional(),
  video: media.optional(),
})
const receipt = z.object({
  id,
  recipient_id: z.string(),
  timestamp: time,
  status: z.enum(['sent', 'delivered', 'read', 'failed']),
  biz_opaque_callback_data: z.string().max(512).optional(),
})
const envelope = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z
    .array(
      z.object({
        id: z.string(),
        changes: z.array(z.object({ field: z.string(), value: z.unknown() })).max(256),
      }),
    )
    .max(256),
})
const change = z.object({
  messaging_product: z.literal('whatsapp'),
  metadata: z.object({ phone_number_id: z.string(), display_phone_number: z.string().optional() }),
  messages: z.array(z.unknown()).optional(),
  statuses: z.array(z.unknown()).optional(),
  calls: z.array(z.unknown()).optional(),
})
type Calling = Pick<
  Parameters<typeof openMetaCalls>[0],
  'live' | 'local' | 'prompt' | 'human' | 'busy' | 'revokeNotes'
>

export function openMetaWhatsApp(
  deps: HttpDeps,
  store: EventStore,
  cfg: MetaConfig,
  calling: Calling,
  request: typeof fetch = fetch,
) {
  const scope = enrollment(deps.config.dataDir, cfg, +deps.clock.now())
  const db = openWhatsAppStore(scope.chatFile)
  const graph = createMetaGraph(cfg, request)
  const channel = createGuestWhatsApp(
    deps,
    store,
    db,
    {
      sandbox: true,
      testPhone: cfg.testPhone,
      testStay: cfg.testStay,
      testLanguage: cfg.language,
    },
    graph.send,
    { directVoice: true, attach: createWhatsAppAttachment(deps, metaMediaReader(deps, cfg, request)) },
  )
  let closing = false
  const binding = callBinding(deps, db, cfg, () => closing)
  const calls = openMetaCalls({
    ...calling,
    cfg,
    graph,
    deps,
    file: scope.callsFile,
    binding,
    since: scope.since,
  })
  const app = new Hono<AppEnv>()
  app.get(metaWebhookPath, (c) => {
    const q = c.req.query()
    if (q['hub.mode'] !== 'subscribe' || !sameToken(q['hub.verify_token'] ?? '', cfg.verifyToken))
      return c.body(null, 403)
    const challenge = q['hub.challenge']
    return challenge && challenge.length <= 1024 ? c.text(challenge) : c.body(null, 400)
  })
  const wake = () => {
    if (!closing) void channel.flush().catch(() => deps.logger.warn('meta_whatsapp.chat_retry'))
  }
  app.post(metaWebhookPath, async (c) => {
    const raw = await readLimited(c.req.raw, 3 * 1024 * 1024)
    if (!raw.ok) return c.body(null, raw.reason === 'too_large' ? 413 : 400)
    if (!validMetaSignature(raw.bytes, c.req.header('x-hub-signature-256') ?? '', cfg.appSecret))
      return c.body(null, 401)
    let payload: unknown
    try {
      payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw.bytes))
    } catch {
      return c.body(null, 400)
    }
    const parsed = envelope.safeParse(payload)
    if (!parsed.success) return c.body(null, 400)
    if (closing) return c.body(null, 503)
    for (const entry of parsed.data.entry) {
      if (entry.id !== cfg.accountId) continue
      for (const event of entry.changes) {
        const value = change.safeParse(event.value)
        if (!value.success || value.data.metadata.phone_number_id !== cfg.phoneId) continue
        const { metadata } = value.data
        if (metadata.display_phone_number && metadata.display_phone_number.replace(/\D/g, '') !== cfg.number)
          continue
        if (event.field === 'calls') {
          for (const item of value.data.calls ?? []) calls.handle(item)
          continue
        }
        if (event.field !== 'messages') continue
        for (const item of value.data.messages ?? []) {
          const parsedMessage = message.safeParse(item)
          if (
            !parsedMessage.success ||
            parsedMessage.data.from !== cfg.testPhone ||
            parsedMessage.data.timestamp < scope.since
          )
            continue
          const m = parsedMessage.data
          const kind = m.type
          if (
            kind === 'text' &&
            m.text &&
            /^(?:bitte (?:die )?)?mitschrift (?:jetzt )?stoppen[.!]?$|^(?:please )?stop (?:the )?(?:call notes|transcription)(?: please)?[.!]?$/iu.test(
              m.text.body.trim(),
            )
          ) {
            const ref = metaMessageId(m.id)
            const cs = calls.withdraw(m.from, ref, m.timestamp)
            if (cs) {
              db.touch(m.from, Math.min(m.timestamp, +deps.clock.now()))
              db.enqueue(
                'meta-stopped:' + ref,
                m.from,
                cfg.testStay,
                cfg.language.startsWith('de')
                  ? 'Mitschrift gestoppt. Ihr könnt weiter telefonieren.'
                  : 'Call notes stopped. You can continue speaking.',
                cs,
              )
            }
            continue
          }
          const attachment = kind === 'image' || kind === 'video' || kind === 'audio' ? m[kind] : undefined
          if (kind !== 'text' && !attachment) continue
          channel.receive({
            from: m.from,
            message_uuid: metaMessageId(m.id),
            timestamp: new Date(m.timestamp).toISOString(),
            message_type: kind,
            ...(m.text && { text: m.text.body }),
            ...(m.context && { context: { message_uuid: metaMessageId(m.context.id) } }),
            ...(attachment && { [kind]: { url: attachment.id, caption: attachment.caption } }),
          })
        }
        for (const item of value.data.statuses ?? []) {
          const status = receipt.safeParse(item)
          if (
            !status.success ||
            status.data.recipient_id !== cfg.testPhone ||
            status.data.timestamp < scope.since
          )
            continue
          const s = status.data
          db.receipt(metaMessageId(s.id), s.biz_opaque_callback_data, s.recipient_id, s.status, s.timestamp)
        }
      }
    }
    wake()
    c.header('x-arbio-meta-webhook', '1')
    return c.body(null, 200)
  })
  let timer: NodeJS.Timeout | undefined
  const available = (id: ReservationId) => {
    const stay = id === cfg.testStay && deps.directory.getReservation(id)
    return !!stay && !closing && channel.valid(id, stay.guestId)
  }
  return {
    app,
    guestWhatsApp: {
      available,
      invite: (id: ReservationId) => (available(id) ? 'https://wa.me/' + cfg.number : undefined),
    },
    busy: calls.busy,
    staffActive: calls.staffActive,
    status: calls.status,
    senderForCase(id: CaseId) {
      if (closing) return
      const sender = guestSender(deps, db, id, channel.valid)
      if (sender === cfg.testPhone && db.peer(sender)?.stay === cfg.testStay) return sender
    },
    start() {
      if (!timer) {
        calls.recover()
        timer = setInterval(wake, 1500)
        timer.unref()
        wake()
      }
    },
    async stop() {
      closing = true
      clearInterval(timer)
      await calls.close()
      await channel.stop()
      db.close()
    },
  }
}

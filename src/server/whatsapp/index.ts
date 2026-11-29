import type {SpeechToText} from '@core/contracts'
import type {CrewInterpreter} from './crew-language'
import {crewTicketRef} from './crew'
import {crewSpeechReader} from './crew-speech'
import { Hono } from 'hono'
import { openVideoInvites } from './video-invites'
import { guestVideo, guestVideoStart, type VideoTeamAudio } from './guest-video'
import { guestOwnsCase } from '@core/guest-access'
import { join } from 'node:path'
import { z } from 'zod'
import { asId, type CaseId, type EventStore, type HttpDeps, type ReservationId } from '@core/contracts'
import { readJson, readLimited } from '../http/body'
import { staffGrant } from '../http/guards'
import type { AppEnv } from '../http/types'
import { createGuestWhatsApp } from './channel'
import { createWhatsAppMedia, createWhatsAppMediaReader, whatsAppMediaFields } from './media'
import { openWhatsAppStore } from './store'
import { createWhatsAppProvider, digits, type WhatsAppConfig } from './provider'

const phone = z
  .string()
  .regex(/^\+?[1-9]\d{6,14}$/)
  .transform(digits)
const inbound = z.object({
  channel: z.literal('whatsapp'),
  message_uuid: z.uuid(),
  context: z.object({message_uuid:z.uuid().optional()}).optional(),
  from: phone,
  to: phone,
  timestamp: z.iso.datetime({ offset: true }),
  message_type: z.string().max(80),
  text: z.string().max(6000).optional(),
  ...whatsAppMediaFields,
})
const status = z.object({
  channel: z.literal('whatsapp'),
  message_uuid: z.uuid(),
  from: phone,
  to: phone,
  status: z.enum(['submitted', 'delivered', 'read', 'rejected', 'undeliverable', 'failed']),
  timestamp: z.iso.datetime({offset:true}).optional(),
  client_ref: z.string().max(100).optional(),
})
export function openWhatsApp(
  deps: HttpDeps,
  events: EventStore,
  cfg: WhatsAppConfig,
  opts: {
    onContactPermission?: (body: unknown) => boolean | 'retry'
    crewInterpret?:CrewInterpreter
    crewMediaRequest?:typeof fetch
    crewSpeechToText?:SpeechToText
    videoTeamAudio?: VideoTeamAudio
    send?: (phone: string, body: string, ref: string) => Promise<string>
    phone?: (id: CaseId, number: string, callback?: {requestId:string}) => Promise<string | undefined>
    phoneControls?: Pick<ReturnType<typeof import('../phone-handoff').createCasePhoneHandoff>, 'callbackControl' | 'currentCallbackNotice'>
  agentRooms?: import('../phone-handoff/agent-room').WhatsAppAgentCalls
  } = {},
) {
  if (!deps.redactor) throw Error('WhatsApp requires case redaction')
  const db = openWhatsAppStore(join(deps.config.dataDir, 'whatsapp.sqlite'))
  const invites = openVideoInvites(join(deps.config.dataDir, 'whatsapp-video-invites.sqlite'), deps.config.secrets.app, () => +deps.clock.now())
  const video = guestVideo(deps, db, cfg, invites)
  const provider = createWhatsAppProvider(cfg, deps.logger)
  const channel = createGuestWhatsApp(deps, events, db, cfg, opts.send ?? provider.send, {
    ...opts,
    video,
    crewTools:{
      transcribe:opts.crewSpeechToText ? crewSpeechReader(deps,cfg,opts.crewSpeechToText,opts.crewMediaRequest) : undefined,
      interpret:opts.crewInterpret,
      readMedia:createWhatsAppMediaReader(deps,cfg,opts.crewMediaRequest),
    },
    attach: createWhatsAppMedia(deps, cfg),
  })
  const app = new Hono<AppEnv>()
  let closing = false
  app.route('/', guestVideoStart(deps, invites, binding => !closing && video.valid(binding), opts.videoTeamAudio))
  let timer: ReturnType<typeof setInterval> | undefined
  const wake = () => {
    if (!timer) return
    void channel.flush().catch(() => deps.logger.error('whatsapp.transport_unavailable'))
  }
  app.post('/webhooks/whatsapp/:kind', async (c) => {
    const kind = c.req.param('kind')
    if (kind !== 'inbound' && kind !== 'status') return c.body(null, 404)
    const raw = await readLimited(c.req.raw, 64 * 1024)
    if (!raw.ok) return c.body(null, raw.reason === 'too_large' ? 413 : 400)
    if (!provider.authorized(raw.bytes, c.req.header('authorization') ?? ''))
      return c.body(null, 401)
    let body: unknown
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw.bytes))
    } catch {
      return c.body(null, 400)
    }
    if (kind === 'status') {
      const parsed = status.safeParse(body)
      if (!parsed.success) return c.body(null, 400)
      if (parsed.data.from === cfg.whatsappNumber)
        db.receipt(parsed.data.message_uuid, parsed.data.client_ref, parsed.data.to, parsed.data.status, parsed.data.timestamp ? Date.parse(parsed.data.timestamp) : +deps.clock.now())
    } else {
      const callPermission = opts.onContactPermission?.(body)
      if (callPermission) return c.body(null, callPermission === 'retry' ? 503 : 200)
      const parsed = inbound.safeParse(body)
      if (!parsed.success) return c.body(null, 400)
      if (parsed.data.to === cfg.whatsappNumber) {
        try {
          channel.receive(parsed.data)
        } catch {
          deps.logger.error('whatsapp.intake_retry')
          return c.body(null, 503)
        }
        wake()
      }
    }
    return c.body(null, 200)
  })
  app.get('/api/staff/whatsapp', (c) => {
    const grant = staffGrant(c, deps, { mutating: false })
    if (!grant.ok) return grant.response
    const inboundCalling = cfg.sandbox ? 'sandbox' : cfg.nativeCalling ? 'configured' : 'off'
    return c.json({ number: cfg.whatsappNumber, sandbox: cfg.sandbox, inboundCalling, deliveries: db.status(), issues: db.issues() })
  })
  const chatLink = (text: string) => 'https://wa.me/' + cfg.whatsappNumber + '?text=' + encodeURIComponent(text)
  function stayInvite(id: ReservationId, selfService = false) {
    const stay = deps.directory.getReservation(id)
    if (!stay || !channel.valid(id, stay.guestId)) return
    if (selfService) {
      const paired = db.pairedStay(id, stay.guestId)
      if (paired && (!cfg.sandbox || paired === cfg.testPhone)) return 'https://wa.me/' + cfg.whatsappNumber
      if (cfg.sandbox && cfg.joinPhrase) return chatLink(cfg.joinPhrase)
    }
    return chatLink('START ' + db.invite(id, stay.guestId, +deps.clock.now(), selfService))
  }
  function guestAvailable(id: ReservationId) {
    if (cfg.sandbox && (!cfg.testPhone || id !== cfg.testStay)) return false
    const stay = deps.directory.getReservation(id)
    return !!stay && channel.valid(id, stay.guestId)
  }
  app.post('/api/staff/whatsapp/invite', async (c) => {
    const grant = staffGrant(c, deps, { mutating: true })
    if (!grant.ok) return grant.response
    const input = await readJson(c, z.strictObject({ reservationId: z.string().min(1).max(128) }))
    if (!input.ok) return input.response
    const url = stayInvite(asId<ReservationId>(input.data.reservationId))
    return url ? c.json({ url }) : c.body(null, 404)
  })
  function start() {
    if (!timer) {
      timer = setInterval(wake, 1500)
      timer.unref()
      wake()
    }
  }
  return {
    app,
    start,
    flush: channel.flush,
    videoSender: video.sender,
    guestWhatsApp: {
      available: guestAvailable,
      videoEntry(id: ReservationId, caseId: CaseId) {
        const stay = deps.directory.getReservation(id), cs = deps.engine.world().cases[caseId]
        return stay && cs && guestAvailable(id) ? video.request(stay, cs) : undefined
      },
      invite(id: ReservationId) {
        if (!guestAvailable(id)) return
        return stayInvite(id, true)
      },
    },
    caseForIncomingCall(phone: string) {
      if (closing) return
      const peer = db.peer(phone)
      if (!peer || cfg.crewPhones?.has(phone)) return
      const stay = deps.directory.getReservation(peer.stay)
      if (!stay || stay.guestId !== peer.guest || !['upcoming', 'in_house'].includes(stay.status) ||
          !(Date.parse(stay.checkOut) > +deps.clock.now())) return
      const matches = Object.values(deps.engine.world().cases).filter(c =>
        c.channel === 'whatsapp' && c.status !== 'resolved' && guestOwnsCase(c, stay) &&
        c.unitId === stay.unitId && db.destination(c.id, Number.MAX_SAFE_INTEGER)?.phone === phone)
      return matches.length === 1 ? matches[0] : undefined
    },
    crewJobLink(member:import('@core/contracts').ContractorId,ticket:import('@core/contracts').TicketId) {
      const phone=[...(cfg.crewPhones ?? [])].find(([,id])=>id===member)?.[0]
      return phone && !db.peer(phone) && deps.engine.world().tickets[ticket]?.contractorId===member ?
        'https://wa.me/'+cfg.whatsappNumber+'?text='+encodeURIComponent('AUFTRAG #'+crewTicketRef(ticket)) : undefined
    },
    senderForCase(id: CaseId) {
      if (closing) return
      const p = db.destination(id, Number.MAX_SAFE_INTEGER)
      return p && !cfg.crewPhones?.has(p.phone) &&
        channel.valid(p.stay, p.guest) &&
        guestOwnsCase(deps.engine.world().cases[id], deps.directory.getReservation(p.stay))
        ? p.phone
        : undefined
    },
    async stop() {
      closing = true
      clearInterval(timer)
      await channel.stop()
      invites.close()
      db.close()
    },
  }
}

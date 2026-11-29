import { createHash, randomUUID } from 'node:crypto'
import { encodeWav } from '../../adapters/gradium/audio'
import { confirmedReplacement, issueResponse } from '../../core/service-recovery/guest-offers'
import { offersPaidExtra } from '../../core/service-recovery/paid-offers'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { asId, type CaseId, type ReservationId } from '../../core/contracts/ids'
import type { HandoverReason } from '../../core/contracts/actions'
import type { NewEvent } from '../../core/contracts/events'
import type { RedactedText, Redactor } from '../../core/contracts/security'
import type { WorldState } from '../../core/contracts/state'
import type { Unit } from '../../core/contracts/reference'
import { createRateLimiter } from '../security'
import { classifyGuestTurn } from '../voice-handover/interpret'
import { callLifecycle } from '../voice-handover/coordinator'
import { latestReview } from '../voice-handover/proposal'
import { mainCaseFor, MainOwnershipError } from './main-ownership'
import { InvalidMedia, readBody } from './media'
import { MediaPreparationError, sanitizePilotMedia } from './media-sanitize'
import { getRealtimeTicketContext } from './realtime-context'
import { recentGuestChat } from '../voice/recent-guest-chat'
import type { RealtimeProvider, RealtimeProviderEvent } from './realtime-provider'
import type { FrameScreen } from './realtime-privacy'
import type { PilotStore } from './store'
import { realtimePcm, RealtimeTranscriptionBusy } from './realtime-transcribe'
import { matchesSpokenCaption } from '../../shared/spoken-caption'
import { speechLanguage, spokenWords, type LocalSpeechResult } from '../../adapters/gradium/local-stt'
import { localVoiceEmotion, recognizeVoiceEmotion } from '../../adapters/voice-emotion'
import { acousticDistress, acousticDistressSignal, hasNegativeVoiceEmotion, type VoiceEmotionRecognizer, type VoiceEmotionResult } from '../../core/contracts/voice-emotion'

type Language = 'en' | 'de'
type ConnectionOptions = { language: Language; context: RedactedText; signal: AbortSignal; onEvent(event: RealtimeProviderEvent): void }
export interface PilotRealtimeOptions {
  open(options: ConnectionOptions): Promise<RealtimeProvider>
  screenFrame?: FrameScreen
  transcribe?(wave: Uint8Array, language: Language, detectLanguage?: boolean, signal?: AbortSignal): Promise<string | LocalSpeechResult>
  voiceEmotion?: VoiceEmotionRecognizer
}

type Output =
  | { type: 'audio'; data: string; rate: 24000 }
  | { type: 'text' | 'reframe'; text: string }
  | { type: 'interrupted' | 'turn_end' | 'handoff' | 'ended' | 'unavailable' | 'frame_clear' }
type Packet = Output & { seq: number }
type Terminal = 'handoff' | 'ended' | 'unavailable'
type Session = {
  mode: 'audio' | 'camera'
  id: string; key: string; caseId: CaseId; reservation: ReservationId; token: string; language: Language; languageTag: string
  revision: number; target: string; controller: AbortController; ready: Promise<void>; connection?: RealtimeProvider
  created: number; touched: number; terminal?: Terminal; retire?: ReturnType<typeof setTimeout>
  pendingAudio: string[]; audioChars: number; outputEpoch: number; outputQueue: Promise<void>; queuedTurns: number; muteTurn: boolean; outputAbort: AbortController
  caption: string; seq: number; packets: Packet[]; chars: number; wait?: () => void
  selections: Map<string, { digest: string; shared: boolean }>
  inputRevision: number; polling: boolean; frameBusy: boolean; voiceBusy: boolean; handingOff: boolean; lastFrame?: number; frameHeld?: boolean
}

const marker = z.uuid()
const who = z.strictObject({ sessionId: marker })
const startInput = z.strictObject({ consent: z.literal(true), key: marker, mode: z.enum(['audio', 'camera']).default('camera') })
const pollInput = who.extend({ after: z.number().int().nonnegative().safe() })
const maxAudio = 1024 * 1024, maxFrame = 128 * 1024
const sendInput = z.discriminatedUnion('kind', [
  who.extend({ kind: z.literal('frame'), data: z.base64().min(4).max(4 * Math.ceil(maxFrame / 3)) }),
  who.extend({ kind: z.literal('audio'), data: z.base64().min(4).max(4 * Math.ceil(maxAudio / 3)) }),
  who.extend({ kind: z.literal('text'), text: z.string().trim().min(1).max(2000) }),
  who.extend({ kind: z.literal('handoff') }), who.extend({ kind: z.literal('interrupt') }),
])
const agent = { kind: 'agent', component: 'perception' } as const
const lifetime = 8 * 60_000, idleTimeout = 25_000
class Rejected extends Error {
  constructor(readonly status: 400 | 401 | 404 | 408 | 409 | 410 | 413 | 415 | 429 | 503) { super() }
}

export function createRealtimeRoutes(deps: {
  allowCameraStart(request: Request): boolean
  store: PilotStore; origin: string; redactor: Redactor; realtime?: PilotRealtimeOptions
  refreshOwnership(id: CaseId): Promise<void>; getUnit(id: Unit['id']): Unit | undefined
}) {
  const { store, realtime } = deps
  const sessions = new Map<string, Session>()
  let pendingStills = 0
  const starts = createRateLimiter({ capacity: 4, refillPerSecond: 1 / 12, clock: store.clock })
  const requests = createRateLimiter({ capacity: 16, refillPerSecond: 8, clock: store.clock })
  const now = () => store.clock.now().getTime()
  const app = new Hono()
  const base = '/api/g/:token/cases/:caseId/pilot/realtime'
  const stage = (id: CaseId) => callLifecycle(store.engine.eventsOfCase(id))

  function grant(id: CaseId, token: string, world: WorldState = store.engine.world()) {
    const booking = store.tokens.verifyGuestToken(token)?.reservationId
    if (!booking) throw new Rejected(401)
    const cs = world.cases[id]
    if (!store.guestCanAccessCase(cs, booking)) throw new Rejected(404)
    if (mainCaseFor(cs)) throw new Rejected(409)
    return cs
  }
  function assistant(id: CaseId, token: string, revision?: number, world?: WorldState) {
    const cs = grant(id, token, world)
    const lifecycle = stage(id)
    if (cs.owner.kind !== 'agent' || cs.status === 'handed_over' || cs.status === 'resolved' ||
        lifecycle.phase !== 'assistant' || (revision !== undefined && lifecycle.phaseRevision !== revision) ||
        latestReview(store.engine.eventsOfCase(id))?.status === 'review') throw new Rejected(409)
    return cs
  }
  const size = (ev: Output) => ev.type === 'audio' ? ev.data.length : ev.type === 'text' ? ev.text.length : 0
  function finish(s: Session, reason: Terminal) {
    if (s.terminal) return
    s.terminal = reason
    clearInterval(s.retire)
    s.packets = [{ type: reason, seq: ++s.seq }]
    s.chars = 0
    discardOutput(s)
    s.selections.clear()
    s.controller.abort()
    try { s.connection?.close() } catch { /* already disconnected */ }
    s.connection = undefined
    s.wait?.()
    s.retire = setTimeout(() => sessions.delete(s.id), 12_000)
    s.retire.unref()
  }
  function push(s: Session, ev: Output) {
    if (s.terminal) return
    if (s.packets.length > 640 || s.chars + size(ev) > 2_000_000) return finish(s, 'unavailable')
    s.packets.push({ ...ev, seq: ++s.seq }); s.chars += size(ev)
    s.wait?.()
  }
  function active(s: Session) {
    if (!s.terminal && (now() - s.created >= lifetime || now() - s.touched >= idleTimeout)) finish(s, 'ended')
    if (s.terminal) throw new Rejected(410)
    if (s.handingOff) throw new Rejected(429)
    try { return assistant(s.caseId, s.token, s.revision) } catch (e) { finish(s, 'ended'); throw e }
  }
  function lookup(id: string, caseId: string, token: string) {
    const s = sessions.get(id)
    if (!s || s.token !== token || s.caseId !== caseId) throw new Rejected(410)
    grant(s.caseId, s.token)
    return s
  }
  function guestEvent(s: Session, text: RedactedText, voiceEmotion?: VoiceEmotionResult): NewEvent {
    return { actor: { kind:'guest', reservationId:s.reservation }, payload: { type:'guest.message_received',
      caseId:s.caseId, messageId:store.ids.next('message'), text, via:'live_session', mediaIds:[], serviceReply:false,
      ...(voiceEmotion === undefined ? {} : { voiceEmotion, voiceSource: 'call' as const }) } }
  }
  function assistantEvent(s: Session, text: RedactedText): NewEvent {
    return { actor:agent, payload: { type:'agent.message_sent', caseId:s.caseId, messageId:store.ids.next('message'), kind:'info', text } }
  }
  async function handoff(s: Session, reason: HandoverReason, turn?: { text: RedactedText; voiceEmotion?: VoiceEmotionResult }) {
    if (s.terminal || s.handingOff) return
    active(s)
    s.handingOff = true
    s.packets = []
    s.chars = 0
    discardOutput(s)
    push(s,{type:'interrupted'})
    try {
      await deps.refreshOwnership(s.caseId)
      await store.transact(w => {
        if (s.terminal) throw new Rejected(410)
        const cs = assistant(s.caseId,s.token,s.revision,w), de = cs.language.startsWith('de')
        const text = de ? 'Ich hole jemanden aus dem Serviceteam in dieses Gespräch.' : 'I’m asking a member of the service team to join this call.'
        const redact = deps.redactor.forReservation(s.reservation)
        const acoustic = hasNegativeVoiceEmotion(turn?.voiceEmotion)
        const summary = [s.target, ...cs.transcript.filter(m => m.from === 'guest' || m.from === 'agent').slice(-4).map(m => m.text),
          ...(turn?.text ? [turn.text] : []), ...(acoustic ? [acousticDistress] : [])]
        const events: NewEvent[] = turn ? [guestEvent(s, turn.text, turn.voiceEmotion)] : []
        if (acoustic) events.push(...acousticDistressSignal(cs))
        if (reason === 'guest_requested') events.push({actor:{kind:'guest',reservationId:s.reservation},payload:{type:'human.requested',caseId:s.caseId}})
        events.push(assistantEvent(s, redact(text)), { actor:{kind:'agent',component:'signals'},
          payload:{type:'case.handed_over',caseId:s.caseId,reason,summary:summary.map(line=>redact(line).slice(0,480))} })
        return events
      })
      finish(s,'handoff')
    } catch (err) { finish(s,'unavailable'); throw err }
  }
  function resetTurn(s: Session) {
    s.caption = ''
    s.pendingAudio = []
    s.audioChars = 0
    s.muteTurn = false
  }

  function discardOutput(s: Session) {
    s.outputEpoch++
    s.outputAbort.abort()
    s.outputAbort = new AbortController()
    resetTurn(s)
  }

  function receiveTurn(s: Session) {
    const raw = s.caption
    const chunks = s.pendingAudio
    resetTurn(s)
    if (!raw.trim()) return
    if (s.queuedTurns >= 4) return finish(s, 'unavailable')
    const epoch = s.outputEpoch
    s.queuedTurns++
    s.outputQueue = s.outputQueue.then(() => releaseTurn(s, raw, chunks, epoch))
      .catch(() => finish(s, 'unavailable')).finally(() => { s.queuedTurns-- })
  }

  async function releaseTurn(s: Session, raw: string, chunks: string[], epoch: number) {
    if (s.terminal || s.handingOff || epoch !== s.outputEpoch) return
    const redact = deps.redactor.forReservation(s.reservation)
    const safeCaption = redact(raw)
    const remedy = confirmedReplacement(store.engine.world().cases[s.caseId])
    let spoken: string | undefined
    // Caption and audio are independent upstream fields. Check the actual waveform before playing it.
    if (!offersPaidExtra(raw, remedy) && raw === safeCaption && chunks.length && realtime?.transcribe) {
      try {
        const pcm = Buffer.concat(chunks.map(data => Buffer.from(data, 'base64')))
        const signal = AbortSignal.any([s.controller.signal, s.outputAbort.signal])
        const result = await realtime.transcribe(encodeWav(pcm, 24_000), s.language, false, signal)
        spoken = (typeof result === 'string' ? result : result.text).trim()
      } catch { /* Fall back to the text on this turn. */ }
    }
    if (s.terminal || s.handingOff || s.outputEpoch !== epoch) return
    await deps.refreshOwnership(s.caseId)
    const saved = await store.transact(w => {
      if (s.terminal || s.handingOff || s.outputEpoch !== epoch) return []
      const currentRemedy = confirmedReplacement(assistant(s.caseId,s.token,s.revision,w))
      const prohibited = offersPaidExtra(raw, currentRemedy) || spoken !== undefined && offersPaidExtra(spoken, currentRemedy)
      const text = prohibited ? redact(issueResponse(s.language, safeCaption, currentRemedy)) : safeCaption
      return [assistantEvent(s,text)]
    })
    if (s.terminal || s.handingOff || s.outputEpoch !== epoch) return
    const reply = saved.find(event => event.payload.type === 'agent.message_sent')?.payload
    if (reply?.type !== 'agent.message_sent') return
    const text = reply.text
    if (spoken !== undefined && text === raw && redact(spoken) === spoken && matchesSpokenCaption(text, spoken, s.language)) {
      for (const data of chunks) push(s,{type:'audio',rate:24000,data})
    }
    push(s,{type:'text',text}); push(s,{type:'turn_end'})
  }
  function inputEvent(s: Session, ev: RealtimeProviderEvent) {
    if (s.terminal || s.handingOff) return
    switch (ev.type) {
      case 'closed': finish(s,'unavailable'); break
      case 'handoff': void handoff(s,'low_confidence').catch(()=>finish(s,'unavailable')); break
      case 'interrupted': discardOutput(s); push(s,{type:'interrupted'}); break
      case 'turn_end': receiveTurn(s); break
      case 'caption': if (s.caption.length + ev.text.length <= 4_000) s.caption += ev.text; else finish(s,'unavailable'); break
      case 'audio':
        if (s.muteTurn) break
        if (ev.data.length > 512 * 1024 || s.audioChars + ev.data.length > 1_344_000 || s.pendingAudio.length >= 512) {
          s.pendingAudio = []
          s.muteTurn = true
          break
        }
        s.pendingAudio.push(ev.data)
        s.audioChars += ev.data.length
        break
    }
  }
  function open(s: Session, context: RedactedText) {
    const timer = setTimeout(() => finish(s, 'unavailable'), 12_000)
    timer.unref()
    return new Promise<void>((resolve,reject) => {
      const cancelled = () => reject(new Rejected(503))
      s.controller.signal.addEventListener('abort',cancelled,{once:true})
      void Promise.resolve().then(() => realtime!.open({ language:s.language, context, signal:s.controller.signal, onEvent:ev=>inputEvent(s,ev) }))
        .then(connection => {
          if (s.controller.signal.aborted) { connection.close(); throw new Rejected(503) }
          s.connection = connection
          active(s)
          resolve()
        }).catch(err=>{ finish(s,'unavailable'); reject(err) }).finally(()=>{
          clearTimeout(timer)
          s.controller.signal.removeEventListener('abort',cancelled)
        })
    })
  }
  async function screen(s: Session, raw: Buffer, signal: AbortSignal, selected = false) {
    const clean = await sanitizePilotMedia(raw, 'image/jpeg', signal, 1_000_000)
    if (signal.aborted) throw new Rejected(408)
    // The local Vision helper accepts up to 400,000 bytes and one million pixels.
    if (clean.length > (selected ? 400_000 : maxFrame * 3)) throw new Rejected(413)
    let allowed: boolean | undefined
    try { allowed = await realtime?.screenFrame?.(clean, signal, selected) }
    catch { /* A failed local screen never grants provider access. */ }
    await deps.refreshOwnership(s.caseId)
    active(s)
    if (signal.aborted) throw new Rejected(408)
    // A private preview can retry a service failure with the same selection.
    if (selected && allowed === undefined) throw new Rejected(503)
    return allowed ? clean : undefined
  }
  app.use(base+'/*', async (ctx,next) => {
    ctx.header('Cache-Control','private, no-store')
    if (ctx.req.header('origin') !== deps.origin || ctx.req.header('sec-fetch-site') === 'cross-site') return ctx.body(null,403)
    const id = asId<CaseId>(ctx.req.param('caseId')!), token = ctx.req.param('token')!
    const cs = grant(id,token)
    if (!requests.take(cs.reservationId).ok) return ctx.body(null,429)
    const mime = ctx.req.path.endsWith('/still') ? 'image/jpeg' : 'application/json'
    if (ctx.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== mime) return ctx.body(null,415)
    await next()
  })
  app.use(base+'/send',bodyLimit({maxSize:4*Math.ceil(maxAudio/3)+2048,onError:c=>c.body(null,413)}))
  for (const path of ['start','poll','end']) app.use(base+'/'+path,bodyLimit({maxSize:2048,onError:c=>c.body(null,413)}))
  app.post(base+'/start',async ctx=>{
    const input=startInput.safeParse(await ctx.req.json().catch(()=>null))
    if (!input.success) return ctx.body(null,400)
    const id=asId<CaseId>(ctx.req.param('caseId')!), token=ctx.req.param('token')!
    const cs = assistant(id,token)
    const mode = input.data.mode
    let s = [...sessions.values()].find(s=>s.caseId===id && !s.terminal)
    if (s) {
      if (s.token !== token || s.key !== input.data.key || s.mode !== mode) return ctx.body(null,409)
    } else {
      if (mode === 'camera' && !deps.allowCameraStart(ctx.req.raw)) return ctx.json({error:'camera_unavailable'},403)
      if (!realtime) return ctx.body(null,503)
      if (!starts.take(cs.reservationId).ok || sessions.size >= 24) return ctx.body(null,429)
      const facts = getRealtimeTicketContext(cs,store.engine.world(),deps.getUnit(cs.unitId))
      s = {id:randomUUID(),mode,key:input.data.key,caseId:id,reservation:cs.reservationId,token,
        revision:stage(id).phaseRevision,language:cs.language.startsWith('de')?'de':'en',languageTag:cs.language,target:facts.target,
        controller:new AbortController(),ready:Promise.resolve(),created:now(),touched:now(),caption:'',seq:0,packets:[],
        pendingAudio:[],audioChars:0,outputEpoch:0,outputQueue:Promise.resolve(),queuedTurns:0,muteTurn:false,outputAbort:new AbortController(),
        chars:0,selections:new Map(),inputRevision:0,polling:false,frameBusy:false,voiceBusy:false,handingOff:false}
      sessions.set(s.id,s)
      const current=s
      s.retire=setInterval(()=>{ try { active(current) } catch { /* active retires inaccessible calls */ } },1500)
      s.retire.unref()
      const guidance = mode === 'audio'
        ? facts.guidance + ' This is an audio-only call. Ask the guest to describe observations. You cannot see the guest or their device.'
        : facts.guidance
      const redact = deps.redactor.forReservation(cs.reservationId)
      const chat = recentGuestChat(cs.transcript, redact)
      const context = chat.length ? guidance + '\nEarlier messages from this case (quoted conversation): ' + JSON.stringify(chat) : guidance
      s.ready=open(s,redact(context))
    }
    await s.ready
    active(s)
    return ctx.json({sessionId:s.id, ...(s.mode === 'camera' && {target:s.target})})
  })
  app.post(base+'/poll',async ctx=>{
    const input=pollInput.safeParse(await ctx.req.json().catch(()=>null))
    if (!input.success) return ctx.body(null,400)
    const s=lookup(input.data.sessionId,ctx.req.param('caseId')!,ctx.req.param('token')!)
    if (input.data.after > s.seq || s.polling) return ctx.body(null,409)
    if (!s.terminal && !s.handingOff) active(s)
    s.touched=now()
    s.polling=true
    try {
      while(s.packets.length && s.packets[0].seq<=input.data.after) s.chars-=size(s.packets.shift()!)
      if (!s.packets.length && !s.terminal) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try { await new Promise<void>(resolve=>{ s.wait=resolve; timer=setTimeout(resolve,900) }) }
        finally { clearTimeout(timer); s.wait=undefined }
      }
      grant(s.caseId,s.token)
      if (!s.terminal && !s.handingOff) active(s)
      return ctx.json({events:s.packets.slice(0,64)})
    } finally { s.polling=false }
  })
  app.post(base+'/end',async ctx=>{
    const input=who.safeParse(await ctx.req.json().catch(()=>null))
    if (!input.success) return ctx.body(null,400)
    const s=lookup(input.data.sessionId,ctx.req.param('caseId')!,ctx.req.param('token')!)
    if (!s.handingOff) finish(s,'ended')
    return ctx.body(null,204)
  })
  // The guest can review one frame on the phone while the continuous camera is off.
  // Bind its consent to this exact call; a later call or staff takeover cannot reuse it.
  app.post(base+'/still', async ctx => {
    const call = marker.safeParse(ctx.req.header('x-call-id'))
    const key = z.uuidv4().safeParse(ctx.req.header('idempotency-key'))
    if (!call.success || !key.success) return ctx.body(null,400)
    const s = lookup(call.data, ctx.req.param('caseId')!, ctx.req.param('token')!)
    active(s)
    if (s.mode !== 'camera') return ctx.body(null,403)
    if (!s.connection) return ctx.body(null,409)
    if (pendingStills >= 4 || s.frameBusy) return ctx.body(null,429)
    const revision = s.inputRevision
    s.touched = now()
    s.frameBusy = true
    pendingStills++
    try {
      const signal = AbortSignal.any([ctx.req.raw.signal,s.controller.signal,AbortSignal.timeout(45_000)])
      const bytes = await readBody(ctx.req.raw, 1024 * 1024, signal)
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return ctx.body(null,415)
      await deps.refreshOwnership(s.caseId)
      active(s)
      if (signal.aborted) return ctx.body(null,408)
      const digest = createHash('sha256').update(bytes).digest('hex')
      const prior = s.selections.get(key.data)
      if (prior) return prior.digest === digest ? ctx.json({shared:prior.shared}) : ctx.body(null,409)
      if (s.selections.size >= 32) return ctx.body(null,429)
      const clean = await screen(s, bytes, signal, true)
      active(s)
      if (signal.aborted) return ctx.body(null,408)
      if (s.inputRevision !== revision || s.voiceBusy) return ctx.json({error:'speech_changed'},409)
      if (clean) {
        discardOutput(s)
        s.connection.selectedFrame(clean)
      }
      s.selections.set(key.data, {digest, shared:!!clean})
      return ctx.json({shared:!!clean})
    } finally {
      s.frameBusy = false
      pendingStills--
    }
  })
  app.post(base+'/send',async ctx=>{
    const input=sendInput.safeParse(await ctx.req.json().catch(()=>null))
    if (!input.success) return ctx.body(null,400)
    const body=input.data, s=lookup(body.sessionId,ctx.req.param('caseId')!,ctx.req.param('token')!)
    active(s)
    if (body.kind === 'frame' && s.mode !== 'camera') return ctx.body(null,403)
    s.touched=now()
    if (!s.connection) return ctx.body(null,409)
    if (body.kind==='handoff') {
      await handoff(s,'guest_requested')
    } else if (body.kind==='interrupt') {
      s.inputRevision++
      if (s.connection.interrupt) s.connection.interrupt()
      else inputEvent(s,{type:'interrupted'})
    } else if (body.kind==='frame') {
      if (s.frameBusy || (s.lastFrame!==undefined && now()-s.lastFrame<650)) return ctx.body(null,429)
      const raw=Buffer.from(body.data,'base64')
      if (raw.length>maxFrame) return ctx.body(null,413)
      if (raw.length<4 || raw[0]!==255 || raw[1]!==216) return ctx.body(null,415)
      s.frameBusy=true
      s.lastFrame=now()
      try {
        const signal=AbortSignal.any([s.controller.signal,ctx.req.raw.signal,AbortSignal.timeout(4000)])
        const clean = await screen(s, raw, signal)
        active(s)
        if (signal.aborted) return ctx.body(null,408)
        if (clean) {
          if (s.frameHeld) push(s,{type:'frame_clear'})
          s.frameHeld=false
          s.connection.frame(clean)
        } else {
          if (!s.frameHeld) push(s,{type:'reframe',text:s.language==='de'
            ? 'Dieses Bild bleibt auf dem Gerät und dem lokalen Server. Zeig nur die Anzeige, ohne Personen, Codes oder persönliche Texte.'
            : 'This image stays on your device and the local server. Show only the display, without people, codes or personal text.'})
          s.frameHeld=true
        }
      } finally { s.frameBusy=false }
    } else {
      if (s.voiceBusy) return ctx.body(null,429)
      const voiceRevision = ++s.inputRevision
      s.voiceBusy=true
      try {
        let value = ''
        let voiceEmotion: VoiceEmotionResult | undefined
        if (body.kind==='audio') {
          const wave=Buffer.from(body.data,'base64')
          if (wave.length>maxAudio) return ctx.body(null,413)
          try { realtimePcm(wave) } catch { return ctx.body(null,415) }
          const recognize = (hint?: string) => recognizeVoiceEmotion(wave, realtime?.voiceEmotion ?? localVoiceEmotion, hint)
          const signal = AbortSignal.any([s.controller.signal, ctx.req.raw.signal])
          try {
            if (!realtime?.transcribe) throw new Rejected(503)
            const raw = await realtime.transcribe(wave, s.language, true, signal)
            if (signal.aborted) return ctx.body(null, s.terminal ? 410 : 408)
            const result = typeof raw === 'string' ? { text: raw } : raw
            value = spokenWords(result.text)
            if (value) voiceEmotion = recognize(speechLanguage(s.languageTag, result.detectedLanguage))
          } catch (error) {
            if (signal.aborted) return ctx.body(null, s.terminal ? 410 : 408)
            if (error instanceof RealtimeTranscriptionBusy) return ctx.body(null,429)
            voiceEmotion = recognize(s.languageTag)
            if (!hasNegativeVoiceEmotion(voiceEmotion)) throw error
          }
        } else value=body.text
        await deps.refreshOwnership(s.caseId)
        active(s)
        const text = deps.redactor.forReservation(s.reservation)(value.trim()).slice(0, 2000) as RedactedText
        const acoustic = hasNegativeVoiceEmotion(voiceEmotion)
        if (!text.trim() && !acoustic) {
          if (s.inputRevision === voiceRevision) s.connection.resumeAfterSilence?.()
          return ctx.body(null,204)
        }
        const escalation=classifyGuestTurn(text, acoustic)
        if (escalation) await handoff(s,escalation==='human_requested'?'guest_requested':'guest_distress',{text,voiceEmotion})
        else {
          discardOutput(s)
          await store.transact(w=>{
            if (s.terminal || s.handingOff) throw new Rejected(410)
            assistant(s.caseId,s.token,s.revision,w)
            return [guestEvent(s,text,voiceEmotion)]
          })
          active(s)
          if (text.trim()) s.connection.text(text)
        }
      } finally { s.voiceBusy=false }
    }
    return ctx.body(null,204)
  })
  app.onError((error,ctx)=>ctx.body(null,error instanceof Rejected || error instanceof InvalidMedia || error instanceof MediaPreparationError || error instanceof MainOwnershipError ? error.status : 503))
  return app
}

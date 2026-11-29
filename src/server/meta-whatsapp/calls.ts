import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { CaseId, HandoverReason, HttpDeps, LiveInspectionService, SpeechToText } from '@core/contracts'
import { PrivateSqliteDatabase } from '../../shared/private-sqlite-file'
import { startNativeGemini } from '../phone-handoff/native-gemini'
import type { NativeMedia } from '../phone-handoff/native-media'
import type { startNativeHuman } from '../phone-handoff/native-human'
import { spokenConsent, type createMetaPrompts } from './consent'
import type { callBinding } from './binding'
import { createMetaMedia } from './media'
import type { MetaConfig, MetaGraph } from './graph'

const number = z
  .string()
  .regex(/^\+?[1-9]\d{6,14}$/)
  .transform((v) => v.replace(/^\+/, ''))
const call = z.object({
  id: z.string().min(1).max(512),
  from: number.optional(),
  to: number.optional(),
  direction: z.string().optional(),
  timestamp: z
    .string()
    .regex(/^\d{1,12}$/)
    .transform((v) => Number(v) * 1000),
  event: z.enum(['connect', 'terminate']),
  status: z.string().optional(),
  session: z.object({ sdp_type: z.string(), sdp: z.string().min(1).max(80_000) }).nullish(),
})
type Event = z.infer<typeof call>
type Session = {
  id: string
  ref: string
  phone: string
  started: number
  caseId?: CaseId
  stage: 'dialing' | 'consent' | 'agent' | 'staff'
  peer: ReturnType<typeof createMetaMedia>
  release?: () => Promise<void>
  notes?: boolean
  withdrawn?: boolean
  staffAt?: number
  staffStart?: Promise<() => Promise<void>>
  finishing?: boolean
  current?: NativeMedia
  ended: boolean
  confirmed: (yes: boolean) => void
  hangup: Promise<boolean>
}
type Options = {
  cfg: MetaConfig
  graph: MetaGraph
  deps: HttpDeps
  file: string
  live: LiveInspectionService
  local: SpeechToText
  prompt: ReturnType<typeof createMetaPrompts>
  binding: ReturnType<typeof callBinding>
  since: number
  human: (
    input: Omit<Parameters<typeof startNativeHuman>[0], 'browser'>,
  ) => ReturnType<typeof startNativeHuman>
  busy(caseId: CaseId): boolean
  revokeNotes(ref: string): void
}

/** Give the AI and the staff bridge separate lifetimes on one physical WhatsApp call. */
function leg(session: Session): NativeMedia {
  session.current?.close()
  const physical = session.peer.media
  const observers = new Set<() => void>()
  let open = true
  const current = () => open && session.current === view && !session.ended
  const view: NativeMedia = {
    write(bytes, rate) {
      if (current()) physical.write(bytes, rate)
    },
    clear() {
      if (current()) physical.clear()
    },
    flushPlayback: (allowed) => physical.flushPlayback!(() => current() && (!allowed || allowed())),
    onDigit() {},
    onAudio(handler) {
      if (current())
        physical.onAudio((bytes) => {
          if (current()) handler(bytes)
        })
    },
    onClose(handler) {
      if (open) observers.add(handler)
      else handler()
    },
    close() {
      if (!open) return
      if (current()) {
        physical.onAudio(() => {})
        physical.clear()
      }
      open = false
      for (const observer of observers) observer()
      observers.clear()
    },
  }
  session.current = view
  return view
}

export function openMetaCalls(options: Options) {
  const { cfg, graph, deps } = options
  const ledger = new PrivateSqliteDatabase(options.file, { timeout: 3000 })
  ledger.exec(
    'CREATE TABLE IF NOT EXISTS meta_call(id TEXT PRIMARY KEY, at INTEGER NOT NULL, ended INTEGER NOT NULL)',
  )
  ledger.exec(
    'CREATE TABLE IF NOT EXISTS meta_call_case (id TEXT PRIMARY KEY, case_id TEXT NOT NULL, stage TEXT NOT NULL, state TEXT NOT NULL, started INTEGER NOT NULL, updated INTEGER NOT NULL)',
  )
  const report = ledger.prepare(
    'INSERT INTO meta_call_case VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET stage=excluded.stage, state=excluded.state, updated=excluded.updated',
  )
  function reportCase(s: Session, state: 'ringing' | 'connected' | 'ended' | 'missed') {
    if (s.caseId) report.run(s.id, s.caseId, s.stage, state, s.started, Date.now())
  }
  const record = ledger.prepare('INSERT OR IGNORE INTO meta_call(id,at,ended) VALUES(?,?,?)')
  const ended = ledger.prepare('UPDATE meta_call SET ended=1 WHERE id=?')
  ledger.exec('CREATE TABLE IF NOT EXISTS meta_note_command (message TEXT PRIMARY KEY, at INTEGER NOT NULL)')
  const sessions = new Map<string, Session>()
  const inFlight = new Set<Promise<void>>()
  const warn = () => deps.logger.warn('meta_whatsapp.call_unavailable')
  function track(promise: Promise<void>) {
    inFlight.add(promise)
    void promise.catch(warn).finally(() => inFlight.delete(promise))
  }
  function finish(s: Session, remote = false, completed = false) {
    if (s.ended) return
    s.ended = true
    s.finishing = completed && s.stage === 'staff' && !!s.staffStart
    s.confirmed(s.finishing)
    ended.run(s.id)
    reportCase(s, s.stage === 'dialing' ? 'missed' : 'ended')
    // A signed normal hangup lets the staff room flush its last consented turn.
    // A transport loss must mark the conversation incomplete before any final filing.
    if (!s.finishing) s.current?.close()
    if (!remote) track(graph.call(s.id, s.stage === 'dialing' ? 'reject' : 'terminate'))
    track(
      (async () => {
        try {
          const release = s.staffStart ? await s.staffStart : s.release
          await release?.()
        } finally {
          s.finishing = false
          s.current?.close()
          s.peer.media.close()
          sessions.delete(s.id)
        }
      })(),
    )
  }
  function permitted(s: Session, finishing = false) {
    const cs = options.binding.resolve(s.phone, s.caseId)
    return (
      (!s.ended || (finishing && s.finishing === true)) &&
      !!s.caseId &&
      cs?.id === s.caseId &&
      cs.status !== 'resolved'
    )
  }
  async function assign(s: Session, release: () => Promise<void>) {
    if (s.ended) await release()
    else s.release = release
  }
  async function receiveCall(s: Session, offer: string) {
    const answer = await s.peer.answer(offer)
    if (s.ended) return
    await graph.call(s.id, 'pre_accept', answer)
    await s.peer.connected()
    if (s.ended) return
    await graph.call(s.id, 'accept', answer)
    if (s.ended) return
    s.peer.accepted()
    s.stage = 'consent'
    reportCase(s, 'connected')
    const intro = leg(s)
    const existing = options.binding.resolve(s.phone)
    if (!options.binding.eligible(s.phone) || (existing && options.busy(existing.id))) {
      await options.prompt(intro, cfg.language, 'noCase', () => !s.ended)
      return finish(s)
    }
    s.caseId = existing?.id
    const language = existing?.language ?? cfg.language
    const consentActive = () => !s.ended && options.binding.eligible(s.phone) && (!s.caseId || permitted(s))
    await options.prompt(intro, language, 'assistant', consentActive)
    if (!(await spokenConsent(intro, options.local, language, consentActive))) {
      await options.prompt(intro, language, 'declined', consentActive)
      return finish(s)
    }
    if (!consentActive()) return finish(s)
    const cs = existing ?? (await options.binding.open(s.phone, s.id, consentActive))
    if (!cs || s.ended || (!existing && options.busy(cs.id))) return finish(s)
    s.caseId = cs.id
    const active = () => permitted(s)
    if (!active()) return finish(s)
    s.stage = 'agent'
    reportCase(s, 'connected')
    const agentMedia = leg(s)
    const onHandoff = async (reason: HandoverReason) => {
      if (!active()) return finish(s)
      s.stage = 'staff'
      s.staffAt = Date.now()
      reportCase(s, 'connected')
      const staffMedia = leg(s)
      const urgent = reason === 'safety' || reason === 'guest_distress'
      s.notes = false
      if (!urgent) {
        await options.prompt(staffMedia, language, 'staff', active)
        const allowed = await spokenConsent(staffMedia, options.local, language, active)
        s.notes = allowed && !s.withdrawn
      }
      if (!active()) return finish(s)
      s.staffStart = options.human({
        caseId: cs.id,
        sender: s.phone,
        media: staffMedia,
        ref: s.ref,
        handoverReason: reason,
        active: () => permitted(s, true),
        notes: () => s.notes === true,
        confirmHangup: () => s.hangup,
        onNoAnswer: () => finish(s),
      })
      await s.staffStart
      staffMedia.onClose(() => finish(s))
    }
    const release = await startNativeGemini({
      caseId: cs.id,
      active: () => active() && s.stage === 'agent',
      service: options.live,
      engine: deps.engine,
      media: agentMedia,
      onHandoff: (reason) => {
        track(onHandoff(reason).catch(() => finish(s)))
      },
      onEnd: () => finish(s),
    })
    if (s.stage === 'agent') await assign(s, release)
    else await release()
  }
  function handle(raw: unknown) {
    const parsed = call.safeParse(raw)
    if (!parsed.success) return
    const e: Event = parsed.data
    if (e.direction && e.direction.toUpperCase() !== 'USER_INITIATED') return
    // Meta examples also show the two endpoints in business-first order.
    const pair =
      (e.from === cfg.testPhone && e.to === cfg.number) || (e.to === cfg.testPhone && e.from === cfg.number)
    if ([e.from, e.to].some((n) => n && n !== cfg.number && n !== cfg.testPhone)) return
    const now = Date.now()
    if (e.timestamp < options.since || e.timestamp > now + 60_000 || e.timestamp < now - 8 * 86400_000) return
    if (e.event === 'terminate') {
      record.run(e.id, now, 1)
      const active = sessions.get(e.id)
      if (active) finish(active, true, e.status?.toUpperCase() === 'COMPLETED')
      else ended.run(e.id)
      return
    }
    if (!pair || e.session?.sdp_type !== 'offer' || now - e.timestamp > 60_000) return
    if (!record.run(e.id, now, 0).changes) return
    if (sessions.size) {
      ended.run(e.id)
      track(graph.call(e.id, 'reject'))
      return
    }
    let confirm!: (yes: boolean) => void
    const hangup = new Promise<boolean>((r) => {
      confirm = r
    })
    let peer: ReturnType<typeof createMetaMedia>
    try {
      peer = createMetaMedia(cfg.iceServers)
    } catch {
      ended.run(e.id)
      warn()
      track(graph.call(e.id, 'reject'))
      return
    }
    const s: Session = {
      id: e.id,
      ref: randomUUID(),
      phone: cfg.testPhone,
      stage: 'dialing',
      peer,
      started: e.timestamp,
      caseId: options.binding.resolve(cfg.testPhone)?.id,
      ended: false,
      confirmed: confirm,
      hangup,
    }
    sessions.set(e.id, s)
    reportCase(s, 'ringing')
    const timeout = setTimeout(() => finish(s), 60 * 60_000)
    timeout.unref()
    s.peer.media.onClose(() => {
      clearTimeout(timeout)
      finish(s)
    })
    track(
      receiveCall(s, e.session.sdp).catch(() => {
        warn()
        finish(s)
      }),
    )
  }
  function recover() {
    const now = Date.now()
    ledger
      .prepare(
        "UPDATE meta_call_case SET state=CASE state WHEN 'ringing' THEN 'missed' ELSE 'ended' END,updated=? WHERE state IN ('ringing','connected')",
      )
      .run(now)
    ledger.prepare('DELETE FROM meta_note_command WHERE at < ?').run(now - 8 * 86400_000)
    ledger.prepare('DELETE FROM meta_call_case WHERE updated < ?').run(now - 8 * 86400_000)
    ledger.prepare('DELETE FROM meta_call WHERE at < ?').run(now - 8 * 86400_000)
    for (const row of ledger.prepare('SELECT id FROM meta_call WHERE ended=0').all()) {
      const id = String(row.id)
      track(
        graph.call(id, 'terminate').then(() => {
          ended.run(id)
        }),
      )
    }
  }
  function withdraw(phone: string, message: string, at: number) {
    if (at > Date.now() + 60_000) return
    const first = ledger
      .prepare('INSERT OR IGNORE INTO meta_note_command VALUES (?,?)')
      .run(message, Date.now()).changes
    if (!first) return
    for (const s of sessions.values()) {
      if (
        s.phone !== phone ||
        s.stage !== 'staff' ||
        s.ended ||
        !s.staffAt ||
        at < Math.floor(s.staffAt / 1000) * 1000 ||
        !permitted(s)
      )
        continue
      s.withdrawn = true
      s.notes = false
      options.revokeNotes(s.ref)
      return s.caseId
    }
  }
  function status(id: CaseId) {
    if (!options.binding.resolve(cfg.testPhone, id)) return
    const last = ledger
      .prepare(
        'SELECT stage,state,started,updated FROM meta_call_case WHERE case_id=? AND updated>? ORDER BY started DESC LIMIT 1',
      )
      .get(id, Date.now() - 8 * 86400_000)
    if (!last) return
    const state = z.enum(['ringing', 'connected', 'ended', 'missed']).parse(last.state)
    const handler =
      last.stage === 'staff'
        ? ('reception' as const)
        : last.stage === 'agent'
          ? ('gemini' as const)
          : ('consent' as const)
    return {
      state,
      handler,
      agentReception: true as const,
      startedAt: new Date(Number(last.started)).toISOString(),
      updatedAt: new Date(Number(last.updated)).toISOString(),
    }
  }
  return {
    handle,
    recover,
    status,
    withdraw,
    busy: (id: CaseId) => [...sessions.values()].some((s) => s.caseId === id && (!s.ended || s.finishing)),
    staffActive: (ref: string) =>
      [...sessions.values()].some((s) => s.ref === ref && s.stage === 'staff' && permitted(s, true)),
    async close() {
      for (const s of sessions.values()) finish(s)
      while (inFlight.size) await Promise.allSettled([...inFlight])
      ledger.close()
    },
  }
}

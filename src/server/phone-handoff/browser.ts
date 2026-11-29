import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { asId, isoTime, type CaseId, type CaseState, type HandoverReason, type HttpDeps, type StaffId } from '@core/contracts'
import { liveCaseAccessible } from '../../core/live-access'
import { phoneDigits } from '../../adapters/vonage/phone'
import { AUDIO_TYPE, createCallAudioRelay, readCallAudioPacket } from './audio-relay'
import { own, staffGrant, STAFF_COOKIE } from '../http/guards'
import type { AppEnv } from '../http/types'
import { callLifecycle, CallConflict } from '../voice-handover/coordinator'
import { callIce, localCallTranscriber } from '../voice-handover/audio-config'
import { inCaptureOrder } from '../voice-handover/capture-window'
import { createVoiceCallRoutes } from '../voice-handover/routes'
import { fileAgreedTurns, type CallTurn } from './filing'
import { latestCall } from '../ticketing/call-filing'
import type { CallCaptureWindow } from '../../core/contracts/events'

type CapturedTurn = CallTurn & { captureWindow?: CallCaptureWindow }

type Row = {
  id: string
  case_id: CaseId
  sender: string
  expires: number
  staff_id: StaffId | null
  guest_ok: number | null
  staff_ok: number | null
  state: string
  call_id: string | null
  bridge: number
  operator_filing: number
  draft_ready: number
  peer_connected: number | null
  consent_after: number
  consent_revision: number
  incomplete: number
  video_scope: string | null
  staff_join_revision: number | null
}
export function createBrowserCalls({
  deps,
  db,
  boundSender,
  videoSender,
  transcribe,
  bridgeActive,
  caseReserved,
  operatorFiling = false,
}: {
  deps: HttpDeps
  db: DatabaseSync
  bridgeActive?: (ref:string)=>boolean
  caseReserved?: (id:CaseId)=>boolean
  operatorFiling?: boolean
  boundSender: (id: CaseId) => string | undefined
  videoSender?: (id: CaseId) => string | undefined
  transcribe?: (bytes: Uint8Array, mime: string, language: string) => Promise<string>
}) {
  db.exec(`CREATE TABLE IF NOT EXISTS phone_web_sessions(id TEXT PRIMARY KEY,case_id TEXT NOT NULL,sender TEXT NOT NULL,expires INTEGER NOT NULL,
    staff_id TEXT,guest_ok INTEGER,staff_ok INTEGER,state TEXT NOT NULL DEFAULT 'waiting',call_id TEXT);
    CREATE INDEX IF NOT EXISTS phone_web_case ON phone_web_sessions(case_id,expires);`)
  const columns=db.prepare('PRAGMA table_info(phone_web_sessions)').all().map(column=>column.name)
  if (!columns.includes('bridge')) db.exec('ALTER TABLE phone_web_sessions ADD COLUMN bridge INTEGER NOT NULL DEFAULT 0')
  if (!columns.includes('operator_filing')) db.exec('ALTER TABLE phone_web_sessions ADD COLUMN operator_filing INTEGER NOT NULL DEFAULT 0')
  if (!columns.includes('draft_ready')) db.exec('ALTER TABLE phone_web_sessions ADD COLUMN draft_ready INTEGER NOT NULL DEFAULT 0')
  if (!columns.includes('incomplete')) db.exec('ALTER TABLE phone_web_sessions ADD COLUMN incomplete INTEGER NOT NULL DEFAULT 0')
  if (!columns.includes('consent_revision')) db.exec('ALTER TABLE phone_web_sessions ADD COLUMN consent_revision INTEGER NOT NULL DEFAULT 0')
  if (!columns.includes('consent_after')) db.exec('ALTER TABLE phone_web_sessions ADD COLUMN consent_after INTEGER NOT NULL DEFAULT 0')
  if (!columns.includes('video_scope')) db.exec('ALTER TABLE phone_web_sessions ADD COLUMN video_scope TEXT')
  if (!columns.includes('peer_connected')) db.exec('ALTER TABLE phone_web_sessions ADD COLUMN peer_connected INTEGER')
  // A restart drops the relay and its final microphone acknowledgements. Older rows have no connection history.
  db.prepare(`UPDATE phone_web_sessions SET
    incomplete=CASE WHEN peer_connected=1 OR
      ((bridge=1 OR video_scope IS NOT NULL OR operator_filing=1) AND guest_ok IS NOT NULL AND staff_ok IS NOT NULL)
      THEN 1 ELSE incomplete END, peer_connected=0
    WHERE state='waiting' AND expires>? AND (peer_connected=1 OR peer_connected IS NULL)`).run(+deps.clock.now())
  if (operatorFiling) {
    // Bring open legacy invitations into operator mode. Plain rooms could accept notes only after staff chose.
    // A lone first staff choice also predates any recording; a replacement may have cleared an earlier guest choice.
    db.prepare(`UPDATE phone_web_sessions SET operator_filing=1,
      incomplete=CASE WHEN video_scope IS NULL AND staff_ok IS NOT NULL AND (guest_ok IS NOT NULL OR consent_revision<>1)
        THEN 1 ELSE incomplete END
      WHERE bridge=0 AND operator_filing=0 AND state='waiting' AND expires>?`).run(+deps.clock.now())
  }
  if (!columns.includes('staff_join_revision')) db.exec('ALTER TABLE phone_web_sessions ADD COLUMN staff_join_revision INTEGER')
  const recordStaffJoin = db.prepare(`UPDATE phone_web_sessions SET staff_join_revision=?
    WHERE id=? AND state='waiting' AND call_id=? AND staff_id=?`)
  db.exec(`CREATE TABLE IF NOT EXISTS phone_pending_voice_turns (
    room TEXT NOT NULL, side TEXT NOT NULL, turn TEXT NOT NULL, PRIMARY KEY(room,side,turn))`)
  const rememberTurn = db.prepare(`INSERT OR IGNORE INTO phone_pending_voice_turns
    SELECT ?,?,? WHERE (SELECT COUNT(*) FROM phone_pending_voice_turns WHERE room=?) < 32`)
  const knownTurn = db.prepare('SELECT 1 FROM phone_pending_voice_turns WHERE room=? AND side=? AND turn=?')
  const markIncomplete = db.prepare("UPDATE phone_web_sessions SET incomplete=1 WHERE id=? AND state='waiting'")
  const acknowledgeTurn = db.prepare('DELETE FROM phone_pending_voice_turns WHERE room=? AND side=? AND turn=?')
  const pendingTurn = db.prepare('SELECT 1 FROM phone_pending_voice_turns WHERE room=? LIMIT 1')
  db.prepare(`DELETE FROM phone_pending_voice_turns WHERE room NOT IN (
    SELECT id FROM phone_web_sessions WHERE state='waiting' AND expires>?)`).run(+deps.clock.now())
  const relay = createCallAudioRelay()
  const callTranscriber = transcribe ?? localCallTranscriber(deps.config.localWhisper)
  type Closing = {
    session: string
    call: string
    owner: StaffId
    side: 'guest' | 'staff'
    peer: string
    acknowledge: (ok: boolean) => void
    finished: Promise<void>
  }
  const closing = new Map<CaseId, Closing>()
  const markPeerConnected = db.prepare("UPDATE phone_web_sessions SET peer_connected=1 WHERE id=? AND state='waiting' AND peer_connected=0")
  let transfers = 0
  const unsubscribe = deps.engine.subscribe((events) => {
    for (const { payload } of events) {
      if (
        payload.type === 'case.returned_to_agent' ||
        payload.type === 'case.resolved' ||
        payload.type === 'case.taken_over'
      ) {
        if (payload.type === 'case.taken_over') {
          // A new member of staff has not chosen how their conversation may be transcribed.
          db.prepare(`UPDATE phone_web_sessions SET
            incomplete=CASE WHEN guest_ok=1 AND staff_ok=1 THEN 1 ELSE incomplete END,
            staff_id=?, staff_ok=NULL, guest_ok=NULL, consent_revision=consent_revision+1
            WHERE case_id=? AND (video_scope IS NOT NULL OR (operator_filing=1 AND bridge=0)) AND state='waiting' AND call_id=?
              AND staff_id IS NOT NULL AND staff_id<>?`).run(
            payload.staffId, payload.caseId, callLifecycle(deps.engine.eventsOfCase(payload.caseId)).callId ?? null, payload.staffId,
          )
        }
        relay.clear(payload.caseId)
        closing.get(payload.caseId)?.acknowledge(false)
      }
    }
  })
  const now = () => deps.clock.now().valueOf()
  const mac = (purpose: string, id: string) =>
    createHmac('sha256', deps.config.secrets.app)
      .update(purpose + '/' + id)
      .digest('base64url')
  const current = (id: CaseId) =>
    db.prepare('SELECT * FROM phone_web_sessions WHERE case_id=? ORDER BY rowid DESC LIMIT 1').get(id) as
      | Row
      | undefined
  function previousGeneration(id: CaseId, generation: string) {
    const ledger = deps.engine.eventsOfCase(id)
    const start = ledger.findIndex(event => event.id === generation)
    return start > 0 ? latestCall(ledger.slice(0, start)).generation : null
  }
  const roomLifetime = 2 * 3600_000
  const videoScope = (c:CaseState) => JSON.stringify([c.reservationId, c.guestId, c.unitId])
  function available(r: Row | undefined): r is Row {
    if (r?.video_scope) {
      if (r.call_id && r.state === 'waiting' && callLifecycle(deps.engine.eventsOfCase(r.case_id)).callId !== r.call_id)
        return false
      const c = own(deps.engine.world().cases, r.case_id)
      if (!c || !liveCaseAccessible(c, deps.directory, deps.clock.now()) || r.video_scope !== videoScope(c)) return false
    }
    const number = r && (r.video_scope ? phoneDigits(videoSender?.(r.case_id) ?? '') : boundSender(r.case_id))
    return !!r && r.expires > now() && !!number && mac('sender', number) === r.sender
  }
  function tokenRow(token: string, receipt = false) {
    if (!/^[0-9a-f-]{36}\.[\w-]{43}$/.test(token)) return
    const [id, proof] = token.split('.')
    if (!timingSafeEqual(Buffer.from(proof), Buffer.from(mac('web', id)))) return
    const r = db.prepare('SELECT * FROM phone_web_sessions WHERE id=?').get(id) as Row | undefined
    if (!available(r) || (r.bridge && !bridgeActive?.(r.id))) return
    if (r.state === 'waiting') return current(r.case_id)?.id === r.id ? r : undefined
    return receipt ? r : undefined
  }
  function setGuestConsent(ref: string, yes: boolean, sentAt?: number) {
    db.prepare(`UPDATE phone_web_sessions SET
      consent_revision=consent_revision+1,
      incomplete=CASE WHEN (bridge=1 OR video_scope IS NOT NULL OR operator_filing=1) AND guest_ok=1 AND staff_ok=1 AND ?=0 THEN 1 ELSE incomplete END,
      guest_ok=? WHERE id=? AND state='waiting' AND guest_ok IS NOT ? AND (?=0 OR ? IS NULL OR ?>consent_after)`).run(Number(yes), Number(yes), ref, Number(yes), Number(yes), sentAt ?? null, sentAt ?? null)
  }
  function captureRevision(id: CaseId) {
    const row = current(id)
    return row && row.id + '/' + row.consent_revision
  }
  function granted(id: CaseId, staffId?: StaffId) {
    const r = current(id)
    return (
      available(r) &&
      r.state === 'waiting' && (!r.bridge || bridgeActive?.(r.id)===true) &&
      r.guest_ok === 1 &&
      r.staff_ok === 1 &&
      !!r.staff_id &&
      deps.tokens.hasActiveStaffSession?.(r.staff_id) !== false &&
      callLifecycle(deps.engine.eventsOfCase(id)).owner === r.staff_id &&
      (!staffId || r.staff_id === staffId)
    )
  }
  async function finish(id: CaseId, who: StaffId, expected: string, guestHangup = false) {
    const side = guestHangup ? 'guest' : 'staff',
      row = current(id),
      prior = closing.get(id)
    if (!available(row) || row.staff_id !== who || row.call_id !== expected) throw new CallConflict()
    if (prior) {
      if (prior.owner !== who || prior.call !== expected || prior.session !== row.id) throw new CallConflict()
      if (side !== prior.side) prior.acknowledge(true)
      return prior.finished
    }
    const peer = relay.connection(id, row.id, guestHangup ? 'staff' : 'guest')
    if (!peer || row.guest_ok !== 1 || row.staff_ok !== 1)
      return complete(id, who, expected, guestHangup, !row.peer_connected || !!peer)
    let acknowledge!: (ok: boolean) => void
    const gate = new Promise<boolean>((resolve) => {
      acknowledge = resolve
    })
    const timer = setTimeout(() => acknowledge(false), 12_000)
    const finished = gate
      .then((completeEvidence) => complete(id, who, expected, guestHangup, completeEvidence))
      .finally(() => {
        clearTimeout(timer)
        closing.delete(id)
      })
    closing.set(id, { session: row.id, call: expected, owner: who, side, peer, acknowledge, finished })
    return finished
  }
  async function complete(
    id: CaseId,
    who: StaffId,
    expected: string,
    guestHangup: boolean,
    completeEvidence: boolean,
  ) {
    const r = current(id),
      ledger = deps.engine.eventsOfCase(id),
      state = callLifecycle(ledger)
    if (!r || r.call_id !== expected || r.staff_id !== who) throw new CallConflict()
    if (r.state !== 'waiting') return
    if (!available(r) || state.owner !== who || state.callId !== expected) throw new CallConflict()
    const joined = ledger.findLast(
      (e) => e.payload.type === 'case.taken_over' && e.payload.staffId === who,
    )?.seq
    const reservationId = own(deps.engine.world().cases, id)?.reservationId
    const turns: CapturedTurn[] =
      completeEvidence && !r.incomplete && !pendingTurn.get(r.id) && r.guest_ok === 1 && r.staff_ok === 1 && joined
        ? ledger.flatMap<CapturedTurn>((e) => {
            const p = e.payload
            if (e.seq <= joined || !('messageId' in p) || !p.messageId.startsWith('call-web-' + r.id + '-'))
              return []
            if (
              p.type === 'guest.message_received' &&
              p.caseId === id &&
              e.actor.kind === 'guest' &&
              e.actor.reservationId === reservationId &&
              (p.via === 'voice' || p.via === 'chat')
            )
              return [{ speaker: 'guest' as const, text: p.text, at: e.seq, reliable: true, captureWindow: p.captureWindow }]
            if (
              p.type === 'staff.message_sent' &&
              p.staffId === who &&
              e.actor.kind === 'staff' &&
              e.actor.staffId === who
            )
              return [{ speaker: 'staff' as const, text: p.text, at: e.seq, reliable: true, captureWindow: p.captureWindow }]
            return []
          })
        : []
    relay.clear(id)
    const sameCall = () => {
      const latest = current(id)
      const lifecycle = callLifecycle(deps.engine.eventsOfCase(id))
      return available(latest) && latest.id === r.id && latest.state === 'waiting' &&
        latest.call_id === expected && latest.staff_id === who &&
        lifecycle.callId === expected && lifecycle.owner === who
    }
    let nextState = 'operator_review'
    if (!r.operator_filing) {
      const evidence = r.bridge || r.video_scope ? inCaptureOrder(turns) : turns
      const result = await fileAgreedTurns(deps, id, who, r.id, evidence, false, {
        sameCall,
        mayFile: () => {
          const latest = current(id)
          return !!latest && !latest.incomplete && !pendingTurn.get(r.id) && latest.consent_revision === r.consent_revision && granted(id, who)
        },
      })
      nextState = result.state
    }
    const recent = callLifecycle(deps.engine.eventsOfCase(id))
    if (recent.callId === expected && recent.owner === who) {
      await deps.engine.submit(
        [
          {
            actor: guestHangup
              ? { kind: 'system', component: 'case-phone' }
              : { kind: 'staff', staffId: who },
            payload: { type: 'case.returned_to_agent', caseId: id, staffId: who, note: 'Audio call ended.' },
          },
        ],
        () => {
          const s = callLifecycle(deps.engine.eventsOfCase(id))
          return s.owner === who && s.callId === expected && current(id)?.id === r.id
        },
        { atomic: true },
      )
    }
    const hasBothSpeakers = turns.some(t => t.speaker === 'guest' && t.text.trim()) && turns.some(t => t.speaker === 'staff' && t.text.trim())
    db.prepare(`UPDATE phone_web_sessions SET state=?, draft_ready=(
      ? AND operator_filing=1 AND guest_ok=1 AND staff_ok=1 AND incomplete=0
      AND consent_revision=? AND NOT EXISTS (SELECT 1 FROM phone_pending_voice_turns WHERE room=?)
    ) WHERE id=? AND state='waiting'`).run(nextState, Number(hasBothSpeakers), r.consent_revision, r.id, r.id)
    db.prepare('DELETE FROM phone_pending_voice_turns WHERE room=?').run(r.id)
  }
  const rooms =
    deps.redactor &&
    createVoiceCallRoutes(
      {
        ...deps,
        tokens: {
          ...deps.tokens,
          verifyGuestToken(token) {
            const r = tokenRow(token),
              c = r && own(deps.engine.world().cases, r.case_id)
            return r && c
              ? { reservationId: c.reservationId, expiresAt: isoTime(new Date(r.expires)) }
              : undefined
          },
        },
      },
      deps.redactor,
      {
        captureAllowed: granted,
        captureRevision,
        requireCaptureRevision: id => {
          const row = current(id)
          return !!(row?.bridge || row?.video_scope)
        },
        turnNamespace: (id) => 'call-web-' + current(id)!.id + '-',
        finishCall: finish,
        transcribe: callTranscriber ?? null,
        ice: callIce(process.env),
        audioTransport: 'https',
      },
    )
  function canStartBridge(id: CaseId, ref?: string) {
    const room = current(id)
    return (
      !available(room) ||
      room.state !== 'waiting' ||
      room.id === ref ||
      (!room.bridge &&
        room.guest_ok === null &&
        (room.video_scope ? room.staff_ok === null : room.staff_id === null))
    )
  }
  function retireUnopenedInvite(id: CaseId) {
    const row = current(id)
    return (
      !!row &&
      !!db
        .prepare(
          `UPDATE phone_web_sessions SET state='unrecorded'
      WHERE id=? AND bridge=0 AND state='waiting' AND guest_ok IS NULL
        AND ((video_scope IS NULL AND staff_id IS NULL) OR (video_scope IS NOT NULL AND staff_ok IS NULL))`,
        )
        .run(row.id).changes
    )
  }
  async function requestReception(id: CaseId, reason: HandoverReason, allowed: () => boolean) {
    const cs = own(deps.engine.world().cases, id)
    if (!cs || !allowed()) return
    const isGerman = cs.language.startsWith('de')
    const summary = reason === 'safety'
      ? (isGerman ? 'Sicherheitsproblem im laufenden WhatsApp-Anruf gemeldet.' : 'Safety issue reported on the WhatsApp call.')
      : (isGerman ? 'Audiogespräch über WhatsApp angefragt.' : 'Audio call requested from WhatsApp.')
    await deps.engine.submit([{
      actor: { kind: 'agent', component: 'signals' },
      payload: { type: 'case.handed_over', caseId: id, reason, summary: [summary] },
    }], () => allowed() && !callLifecycle(deps.engine.eventsOfCase(id)).callId &&
      deps.engine.world().cases[id]?.status !== 'resolved', { atomic: true })
  }
  async function openSession(
    id: CaseId,
    sender: string,
    nativeRoom?: string,
    allowed?: () => boolean,
    reason: HandoverReason = 'guest_requested',
    videoRef?: string,
  ) {
    const authorized = () =>
      allowed?.() !== false && (nativeRoom ? bridgeActive?.(nativeRoom) === true : !caseReserved?.(id))
    if (!authorized()) return
    const c = own(deps.engine.world().cases, id),
      number = videoRef ? phoneDigits(videoSender?.(id) ?? '') : boundSender(id)
    if (!rooms || !c || !number || number !== phoneDigits(sender)) return
    let row = current(id)
    const ref = nativeRoom ?? videoRef
    if (
      videoRef &&
      (!liveCaseAccessible(c, deps.directory, deps.clock.now()) ||
        (row?.id === videoRef &&
          (!available(row) || row.state !== 'waiting' || row.video_scope !== videoScope(c))))
    )
      return
    if (ref && row?.id !== ref && db.prepare('SELECT 1 FROM phone_web_sessions WHERE id=?').get(ref)) return
    if (
      available(row) &&
      row.state === 'waiting' &&
      row.id !== ref &&
      canStartBridge(id, ref) &&
      (row.video_scope || ref)
    ) {
      // A guest's newly selected audio path may replace an invitation neither participant accepted.
      retireUnopenedInvite(id)
      row = current(id)
    }
    if (available(row) && row.state === 'waiting' && (ref ? row.id !== ref : row.bridge || row.video_scope))
      return
    if (!available(row) || row.state !== 'waiting') {
      if (ref && db.prepare('SELECT 1 FROM phone_web_sessions WHERE id=?').get(ref)) return
      db.prepare(
        'INSERT INTO phone_web_sessions(id,case_id,sender,expires,bridge,operator_filing,video_scope,peer_connected) VALUES(?,?,?,?,?,?,?,0)',
      ).run(
        ref ?? randomUUID(),
        id,
        mac('sender', number),
        now() + roomLifetime,
        Number(!!nativeRoom),
        Number(operatorFiling),
        videoRef ? videoScope(c) : null,
      )
      row = current(id)!
    }
    let state = callLifecycle(deps.engine.eventsOfCase(id))
    if (ref && row.call_id && row.call_id !== state.callId) return
    if (!state.callId) {
      await requestReception(id, reason, () =>
        authorized() && (!ref || (current(id)?.id === ref && available(current(id)))))
      state = callLifecycle(deps.engine.eventsOfCase(id))
    }
    if (!state.callId || !authorized() || !available(current(id)) || current(id)?.id !== row.id) {
      if (videoRef)
        db.prepare(
          "UPDATE phone_web_sessions SET state='unrecorded' WHERE id=? AND call_id IS NULL AND state='waiting'",
        ).run(videoRef)
      return
    }
    db.prepare(
      "UPDATE phone_web_sessions SET call_id=?,staff_id=COALESCE(staff_id,?) WHERE id=? AND state='waiting'",
    ).run(state.callId, videoRef ? (state.owner ?? null) : null, row.id)
    return { token: row.id + '.' + mac('web', row.id), callId: state.callId }
  }
  async function invite(id: CaseId, sender: string) {
    const c = own(deps.engine.world().cases, id)
    const session = await openSession(id, sender)
    if (!session || !c) return
    const link = new URL('/phone/' + session.token, deps.config.publicBaseUrl).href
    return (
      (c.language.startsWith('de')
        ? 'Öffnen Sie diesen privaten Link für das Audiogespräch mit unserem Team: '
        : 'Open this private link for an audio call with our team: ') + link
    )
  }
  const entry = '/api/phone/web/:token',
    staff = '/api/staff/cases/:id/phone/browser'
  const app = new Hono<AppEnv>()
  function view(r: Row, staffView = false) {
    const cs = own(deps.engine.world().cases, r.case_id)
    return {
      configured: false,
      mode: 'browser',
      caseId: r.case_id,
      language: cs?.language ?? 'en',
      state: r.state,
      guestConsent: r.guest_ok === null ? null : !!r.guest_ok,
      staffConsent: r.staff_ok === null ? null : !!r.staff_ok,
      transcriptionAvailable: Boolean(callTranscriber),
      notes: r.guest_ok === 1 && r.staff_ok === 1,
      ...(staffView && { tickets: cs?.facts['phone.followup.' + r.id]?.value }),
      ...(staffView && (r.bridge === 1 || r.operator_filing === 1) && { ticketFiling: r.operator_filing ? 'operator' : 'automatic' }),
    }
  }
  function staffView(id: CaseId, who: StaffId) {
    const r = current(id)
    if (!available(r) || (r.state === 'waiting' && r.call_id !== callLifecycle(deps.engine.eventsOfCase(id)).callId))
      return { configured: false, mode: 'browser' }
    const mine = r.staff_id === who,
      canClaim = !r.staff_id || mine || deps.tokens.hasActiveStaffSession?.(r.staff_id) === false
    return { ...view(r, true), mine, canClaim, ...(!mine && { staffConsent: null, notes: false }) }
  }
  app.use(entry + '/*', async (c, next) => {
    c.header('cache-control', 'no-store')
    c.header('referrer-policy', 'no-referrer')
    if (
      c.req.header('sec-fetch-site') === 'cross-site' ||
      (c.req.header('origin') && c.req.header('origin') !== new URL(c.req.url).origin)
    )
      return c.body(null, 403)
    const receipt = c.req.method === 'GET' && c.req.path === '/api/phone/web/' + c.req.param('token')
    if (!tokenRow(c.req.param('token') ?? '', receipt)) return c.body(null, 401)
    await next()
  })
  app.get(entry, (c) => {
    const r = tokenRow(c.req.param('token'), true)
    return r ? c.json(view(r)) : c.body(null, 401)
  })
  const consents = z.strictObject({ transcription: z.boolean() })
  app.post(entry + '/consent', bodyLimit({ maxSize: 512 }), async (c) => {
    const p = consents.safeParse(await c.req.json().catch(() => null)),
      r = tokenRow(c.req.param('token')!)
    if (!r || !p.success) return c.body(null, 400)
    setGuestConsent(r.id, p.data.transcription)
    return c.json(view(current(r.case_id)!))
  })
  app.post(staff + '/consent', bodyLimit({ maxSize: 512 }), async (c) => {
    const actor = staffGrant(c, deps, { mutating: true })
    if (!actor.ok) return actor.response
    const who = asId<StaffId>(actor.sessionRef ?? actor.staffId)
    const p = consents.safeParse(await c.req.json().catch(() => null))
    if (!p.success) return c.body(null, 400)
    if (actor.sessionRef && deps.tokens.hasActiveStaffSession?.(actor.sessionRef) === false)
      return c.body(null, 401)
    const r = current(asId<CaseId>(c.req.param('id')!))
    if (!available(r) || r.state !== 'waiting') return c.body(null, 404)
    const replacing = !!r.staff_id && r.staff_id !== who
    if (replacing && deps.tokens.hasActiveStaffSession?.(r.staff_id!) !== false) return c.body(null, 409)
    const changed = db
      .prepare(
        `UPDATE phone_web_sessions SET
        consent_revision=consent_revision+CASE WHEN staff_id IS NOT ? OR staff_ok IS NOT ? THEN 1 ELSE 0 END,
        incomplete=CASE WHEN (bridge=1 OR video_scope IS NOT NULL OR operator_filing=1) AND guest_ok=1 AND staff_ok=1 AND (? OR ?=0) THEN 1 ELSE incomplete END,
        consent_after=CASE WHEN ? THEN ? ELSE consent_after END,
        staff_id=?, staff_ok=?, guest_ok=CASE WHEN ? THEN NULL ELSE guest_ok END
      WHERE id=? AND state='waiting' AND staff_id IS ?`,
      )
      .run(who, Number(p.data.transcription), Number(replacing), Number(p.data.transcription), Number(replacing), now(), who, Number(p.data.transcription), Number(replacing), r.id, r.staff_id)
    if (changed.changes && replacing) {
      relay.clear(r.case_id)
      closing.get(r.case_id)?.acknowledge(false)
    }
    return changed.changes ? c.json(view(current(r.case_id)!, true)) : c.body(null, 409)
  })
  app.post(entry + '/end', async (c) => {
    const r = tokenRow(c.req.param('token')!)
    if (!r?.call_id || !r.staff_id) return c.body(null, 409)
    await finish(r.case_id, r.staff_id, r.call_id, true)
    return c.body(null, 204)
  })
  async function forward(req: Request, path: string) {
    if (!rooms) return new Response(null, { status: 503 })
    const target = new URL(req.url)
    target.pathname = path
    return rooms.fetch(new Request(target, req))
  }
  for (const side of ['guest', 'staff'] as const) {
    const base = side === 'guest' ? entry + '/call' : staff + '/call'
    app.post(base + '/incomplete', bodyLimit({ maxSize: 512 }), async (c) => {
      const staffAuth = side === 'staff' ? staffGrant(c, deps, { mutating: true }) : undefined
      if (staffAuth && !staffAuth.ok) return staffAuth.response
      const data = z
        .strictObject({ callId: z.string().min(1).max(128), consentRevision: z.string().max(128) })
        .safeParse(await c.req.json().catch(() => null))
      if (!data.success) return c.body(null, 400)
      const row =
        side === 'guest' ? tokenRow(c.req.param('token')!) : current(asId<CaseId>(c.req.param('id')!))
      if (!available(row) || row.state !== 'waiting') return c.body(null, 404)
      if (staffAuth && row.staff_id !== (staffAuth.sessionRef ?? staffAuth.staffId)) return c.body(null, 403)
      if (
        row.call_id !== data.data.callId ||
        callLifecycle(deps.engine.eventsOfCase(row.case_id)).callId !== row.call_id ||
        captureRevision(row.case_id) !== data.data.consentRevision
      )
        return c.body(null, 409)
      markIncomplete.run(row.id)
      return c.body(null, 204)
    })
    app.post(base + '/audio', async (c) => {
      const origin = c.req.header('origin')
      if (
        c.req.header('x-requested-with') !== 'backoffice' ||
        c.req.header('sec-fetch-site') === 'cross-site' ||
        (origin && origin !== new URL(c.req.url).origin)
      )
        return c.body(null, 403)
      if ((c.req.header('content-type') ?? '').toLowerCase() !== AUDIO_TYPE) return c.body(null, 415)
      const callId = c.req.header('x-call-id')
      const authorize = () => {
        const r =
          side === 'guest'
            ? tokenRow(c.req.param('token') ?? '')
            : current(asId<CaseId>(c.req.param('id') ?? ''))
        if (!available(r) || r.state !== 'waiting' || !callId || r.call_id !== callId) return
        if (side === 'staff') {
          const session = deps.tokens.verifyStaffSession(getCookie(c, STAFF_COOKIE) ?? '')
          if (!session || r.staff_id !== (session.sessionRef ?? session.staffId)) return
        }
        return r
      }
      const r = authorize()
      if (!r) return c.body(null, 401)
      const ownsCall = (row: Row) => {
        const state = callLifecycle(deps.engine.eventsOfCase(row.case_id))
        return (
          (!row.bridge || bridgeActive?.(row.id)===true) && !!row.staff_id &&
          row.staff_ok !== null &&
          row.guest_ok !== null &&
          state.callId === row.call_id &&
          state.owner === row.staff_id &&
          deps.tokens.hasActiveStaffSession?.(row.staff_id) !== false
        )
      }
      if (!ownsCall(r)) {
        relay.clear(r.case_id)
        c.header('x-audio-peer', '0')
        return c.body(null, 204)
      }
      const finish = closing.get(r.case_id)
      if (
        finish &&
        finish.session === r.id &&
        finish.side !== side &&
        c.req.header('x-audio-connection') === finish.peer
      ) {
        if (c.req.query('flushed') === '1') {
          finish.acknowledge(true)
          return c.body(null, 204)
        }
        if (!c.req.query('leave')) {
          c.header('x-audio-finish', '1')
          return c.body(null, 202)
        }
      }
      if (c.req.query('flushed')) return c.body(null, 409)
      if (transfers >= 96) return c.body(null, 429)
      transfers++
      try {
        const body = await readCallAudioPacket(c.req.raw)
        if (!body.ok) return c.body(null, body.status)
        const latest = authorize()
        if (!latest || !ownsCall(latest)) {
          relay.clear(r.case_id)
          return c.body(null, 401)
        }
        const trackPeer = r.bridge === 1 || r.video_scope !== null || r.operator_filing === 1
        const result = relay.exchange(
          r.case_id,
          r.id,
          side,
          c.req.raw.headers,
          body.bytes,
          c.req.query('leave') === '1',
          trackPeer ? ()=>{const row=authorize();return !!row && ownsCall(row)} : undefined,
        )
        if (trackPeer && !latest.peer_connected && result.headers.get('x-audio-peer') === '1') markPeerConnected.run(r.id)
        return result
      } finally {
        transfers--
      }
    })
    for (const path of [base, base + '/*'])
      app.all(path, async (c) => {
        const r =
          side === 'guest' ? tokenRow(c.req.param('token')!) : current(asId<CaseId>(c.req.param('id')!))
        if (!available(r) || r.state !== 'waiting') return c.body(null, 404)
        if (side === 'staff') {
          const auth = staffGrant(c, deps, { mutating: c.req.method !== 'GET' })
          if (!auth.ok) return auth.response
          if (r.staff_id !== (auth.sessionRef ?? auth.staffId)) return c.body(null, 403)
        }
        const segment = c.req.path.split('/call').at(-1) ?? ''
        if (!['', '/join', '/return', '/turn', '/signal', '/lookup'].includes(segment))
          return c.body(null, 404)
        const to =
          side === 'guest'
            ? '/api/g/' + c.req.param('token') + '/cases/' + r.case_id + '/call'
            : '/api/staff/cases/' + r.case_id + '/call'
        // A failed or in-flight speech turn can contain a correction. A successful retry clears the same key.
        const key = c.req.header('x-turn-id')
        const revision = c.req.header('x-transcription-revision')
        if ((r.video_scope || r.operator_filing) && segment === '/turn' && c.req.method === 'POST' &&
            c.req.header('content-type')?.startsWith('audio/') && key && z.uuid().safeParse(key).success &&
            c.req.header('x-call-id') === r.call_id &&
            (revision === captureRevision(r.case_id) || (!r.bridge && !r.video_scope && revision === undefined)) &&
            granted(r.case_id)) {
          rememberTurn.run(r.id, side, key, r.id)
          if (!knownTurn.get(r.id, side, key)) markIncomplete.run(r.id)
          const response = await forward(c.req.raw, to + segment)
          if (response.ok) acknowledgeTurn.run(r.id, side, key)
          return response
        }
        const response = await forward(c.req.raw, to + segment)
        if (side === 'staff' && segment === '/join' && c.req.method === 'POST' && response.ok) {
          const state = callLifecycle(deps.engine.eventsOfCase(r.case_id))
          if (state.callId === r.call_id && state.owner === r.staff_id)
            recordStaffJoin.run(state.phaseRevision, r.id, r.call_id, r.staff_id)
        }
        return response
      })
  }
  return {
    invite,
    openSession,
    ticketFiling(id: CaseId, generation: string | null, newCallback = false) {
      let row = current(id)
      const currentRef = row?.id
      if (!row?.call_id || !generation) return
      if (row.call_id === generation && row.state === 'waiting' && (row.staff_ok !== 1 || row.guest_ok !== 1)) {
        const prior = db.prepare('SELECT * FROM phone_web_sessions WHERE case_id=? ORDER BY rowid DESC LIMIT 1 OFFSET 1').get(id) as Row | undefined
        if (prior?.call_id && prior.state === 'operator_review' && previousGeneration(id, generation) === prior.call_id) row = prior
      } else if (row.call_id !== generation &&
        !(newCallback && row.state === 'operator_review' && previousGeneration(id, generation) === row.call_id)) return
      const status = row.operator_filing ? 'operator' : row.state === 'waiting' && row.expires > now() ? 'automatic' :
        row.state === 'filed' ? 'filed' : 'review'
      const draftReady = row.draft_ready === 1 && row.state === 'operator_review' && row.id === currentRef &&
        row.call_id === generation && !caseReserved?.(id)
      return { ref: row.id, status, started: row.expires - roomLifetime, draftReady } as const
    },
    videoSelection(id: CaseId) {
      const row = current(id)
      return row ? [row.id, row.state, row.consent_revision] : null
    },
    isVideoRoom(id: CaseId, ref: string) {
      const row = current(id)
      return row?.id === ref && !!row.video_scope && row.state === 'waiting' && available(row)
    },
    videoAvailable(id: CaseId) {
      return !!rooms && !!videoSender?.(id) && !caseReserved?.(id) && canStartBridge(id)
    },
    async openVideo(id: CaseId, ref: string, authorized: () => boolean) {
      const phone = videoSender?.(id)
      return phone ? (await openSession(id, phone, undefined, authorized, 'guest_requested', ref))?.token : undefined
    },
    videoStartedAt(id: CaseId) {
      const row = current(id)
      if (available(row) && row.video_scope) return row.expires - roomLifetime
    },
    hasVideo(id: CaseId, waitingOnly = false) {
      const row = current(id)
      return available(row) && !!row.video_scope && (!waitingOnly || row.state === 'waiting')
    },
    guestToken: (id: string) => id + '.' + mac('web', id),
    captureGranted: granted,
    requestReception,
    canStartBridge,
    retireUnopenedInvite,
    captureRevision,
    setGuestConsent,
    markBridgeIncomplete(ref: string) {
      db.prepare(
        "UPDATE phone_web_sessions SET incomplete=1 WHERE id=? AND bridge=1 AND state='waiting'",
      ).run(ref)
    },
    async disconnectBridge(ref: string) {
      const r = db
        .prepare("SELECT * FROM phone_web_sessions WHERE id=? AND bridge=1 AND state='waiting'")
        .get(ref) as Row | undefined
      if (!r) return
      db.prepare('UPDATE phone_web_sessions SET incomplete=1 WHERE id=?').run(ref)
      relay.clear(r.case_id)
      closing.get(r.case_id)?.acknowledge(false)
      const state = callLifecycle(deps.engine.eventsOfCase(r.case_id))
      if (
        available(r) &&
        current(r.case_id)?.id === r.id &&
        r.staff_id &&
        state.owner === r.staff_id &&
        r.call_id &&
        state.callId === r.call_id
      ) {
        await complete(r.case_id, r.staff_id, r.call_id, true, false)
      } else {
        db.prepare("UPDATE phone_web_sessions SET state='unrecorded' WHERE id=? AND state='waiting'").run(ref)
      }
    },
    isNativeBridge: (id: CaseId) => {
      const row = current(id)
      return available(row) && !!row.bridge && row.state === 'waiting'
    },
    staffView,
    /** Read only: the open audio room of the case and whether a team member joined it. */
    staffCall(id: CaseId) {
      const r = current(id)
      if (!available(r) || r.state !== 'waiting' || (r.bridge && !bridgeActive?.(r.id))) return
      // A camera handoff already comes from the guest requesting reception in their active session.
      if (!r.bridge && !r.video_scope && r.guest_ok === null) return
      const state = callLifecycle(deps.engine.eventsOfCase(id))
      if (!state.callId || r.call_id !== state.callId) return
      // An existing case owner can connect their audio directly without a second join.
      const joined = !!r.staff_id && r.staff_id === state.owner && deps.tokens.hasActiveStaffSession?.(r.staff_id) !== false &&
        (r.staff_join_revision === state.phaseRevision || !!relay.connection(id, r.id, 'staff'))
      return { whatsApp: r.bridge === 1, joined, since: r.expires - roomLifetime }
    },
    app,
    async close() {
      unsubscribe()
      const calls = [...closing.values()]
      for (const pending of calls) pending.acknowledge(false)
      relay.close()
      await Promise.allSettled(calls.map((call) => call.finished))
    },
  }
}

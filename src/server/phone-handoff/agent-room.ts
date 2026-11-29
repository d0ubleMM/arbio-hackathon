import { createHmac, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import { asId, type CaseId, type HttpDeps, type LiveSessionId } from '@core/contracts'
import { liveCaseAccessible } from '@core/live-access'
import { readJson } from '../http/body'
import { own, staffGrant, STAFF_COOKIE } from '../http/guards'
import type { AppEnv } from '../http/types'
import type { createBrowserCalls } from './browser'

export function whatsAppCallLink(input: string) {
  const match = /^https:\/\/call\.whatsapp\.com\/(voice|video)\/([a-zA-Z0-9_-]{18,128})\/?$/.exec(input.trim())
  if (!match) return
  return {
    mode: match[1] as 'voice' | 'video',
    code: match[2]!,
    url: 'https://call.whatsapp.com/' + match[1] + '/' + match[2],
  }
}
type Mode = 'voice' | 'video'
type Row = {
  id: string
  case_id: CaseId
  binding: string
  mode: Mode
  link: string
  expires: number
  requested: number
  owner: string | null
  attempt: string | null
  live_id: LiveSessionId | null
  live_token: string | null
  phase: 'ready' | 'starting' | 'agent' | 'handover' | 'ended'
  prior_handover_seq: number
  guest_notes_seen: number
  guest_notes_at: number
  guest_notes: number
  call_id: string | null
}
type Browser = ReturnType<typeof createBrowserCalls>
export type WhatsAppAgentCalls = Pick<
  ReturnType<typeof createAgentRooms>,
  'offer' | 'invitation' | 'consent' | 'waitForLink' | 'deliverReady'
> &
  Partial<Pick<ReturnType<typeof createAgentRooms>, 'isWaiting'>>
const input = z.strictObject({ link: z.string().max(230) })
const choice = z.strictObject({ attempt: z.uuid(), consent: z.literal(true) })
const requestId = z.strictObject({ attempt: z.uuid() })
const base = '/api/staff/cases/:id/phone/agent'
/** How long a guest's request for a WhatsApp call waits for the team. */
const REQUEST_LIFETIME = 30 * 60_000

/** The desk relays exactly one WhatsApp caller. The employee joins with their own desk identity and microphone. */
export function createAgentRooms(
  deps: HttpDeps,
  db: DatabaseSync,
  sender: (id: CaseId) => string | undefined,
  browser: Browser,
  enabled = false,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS whatsapp_agent_rooms(
    id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, case_id TEXT NOT NULL, binding TEXT NOT NULL,
    mode TEXT NOT NULL, link TEXT NOT NULL, expires INTEGER NOT NULL, requested INTEGER NOT NULL DEFAULT 0,
    owner TEXT, attempt TEXT, live_id TEXT, live_token TEXT, phase TEXT NOT NULL DEFAULT 'ready',
    guest_notes INTEGER NOT NULL DEFAULT 0, call_id TEXT);
    CREATE INDEX IF NOT EXISTS whatsapp_agent_case ON whatsapp_agent_rooms(case_id, mode, expires);
    CREATE TABLE IF NOT EXISTS whatsapp_agent_requests(case_id TEXT NOT NULL,mode TEXT NOT NULL,binding TEXT NOT NULL,
      expires INTEGER NOT NULL, PRIMARY KEY(case_id,mode));`)
  const fields = db.prepare('PRAGMA table_info(whatsapp_agent_rooms)').all()
  if (!fields.some((field) => field.name === 'guest_notes_at'))
    db.exec('ALTER TABLE whatsapp_agent_rooms ADD COLUMN guest_notes_at INTEGER NOT NULL DEFAULT 0')
  if (!fields.some((field) => field.name === 'guest_notes_seen'))
    db.exec('ALTER TABLE whatsapp_agent_rooms ADD COLUMN guest_notes_seen INTEGER NOT NULL DEFAULT 0')
  if (!fields.some((field) => field.name === 'prior_handover_seq'))
    db.exec('ALTER TABLE whatsapp_agent_rooms ADD COLUMN prior_handover_seq INTEGER NOT NULL DEFAULT 0')
  // Persist replay receipts across restarts, but never resume another tab's live media session.
  db.prepare(
    "UPDATE whatsapp_agent_rooms SET phase='ended',link='',live_token=NULL WHERE phase IN ('starting','agent','handover')",
  ).run()
  // A lost bridge may leave an employee on an ordinary web call. Ask for review if their evidence is incomplete.
  const cleaning = new Set<string>()
  function disconnect(ref: string) {
    if (cleaning.has(ref)) return
    cleaning.add(ref)
    void browser
      .disconnectBridge(ref)
      .catch(() => deps.logger.warn('whatsapp.agent_call_cleanup_pending'))
      .finally(() => cleaning.delete(ref))
  }
  const leases = new Map<string, { at: number; valid: () => boolean }>()
  function active(ref: string): boolean {
    const lease = leases.get(ref)
    return !!lease && Date.now() - lease.at < 30000 && lease.valid() && !!get(ref)
  }
  function sweep() {
    db.prepare(
      "UPDATE whatsapp_agent_rooms SET phase='ended',link='',live_token=NULL WHERE phase<>'ended' AND expires<=?",
    ).run(Date.now())
    db.prepare('DELETE FROM whatsapp_agent_requests WHERE expires<=?').run(Date.now())
    for (const row of db
      .prepare(
        "SELECT p.id FROM phone_web_sessions p JOIN whatsapp_agent_rooms a ON a.id=p.id WHERE p.state='waiting' AND p.bridge=1 AND a.phase='ended' LIMIT 16",
      )
      .all())
      disconnect(String(row.id))
    for (const [ref, lease] of leases) {
      const room = get(ref)
      if (Date.now() - lease.at < 30000 && lease.valid() && room) {
        const live = deps.engine.world().cases[room.case_id]?.liveSession
        if (
          (room.phase === 'handover' && !room.call_id) ||
          (room.phase === 'agent' && live?.sessionId === room.live_id && live?.endReason === 'needs_human')
        )
          void transferToTeam(room).catch(() => deps.logger.warn('whatsapp.agent_transfer_pending'))
        continue
      }
      leases.delete(ref)
      db.prepare("UPDATE whatsapp_agent_rooms SET phase='ended',link='',live_token=NULL WHERE id=?").run(ref)
      db.prepare("UPDATE phone_web_sessions SET incomplete=1 WHERE id=? AND state='waiting'").run(ref)
    }
  }
  const timer = setInterval(sweep, 5000)
  timer.unref()
  const hash = (...parts: string[]) =>
    createHmac('sha256', deps.config.secrets.app).update(JSON.stringify(parts)).digest('hex')
  function binding(id: CaseId, expected?: string) {
    const cs = own(deps.engine.world().cases, id),
      number = sender(id)
    if (
      !enabled ||
      !cs ||
      !number ||
      (expected !== undefined && number !== expected) ||
      !liveCaseAccessible(cs, deps.directory, deps.clock.now()) ||
      !deps.config.features.liveInspection
    )
      return
    return hash('case', id, cs.reservationId, cs.guestId ?? '', cs.unitId, number)
  }
  function get(id: string) {
    const row = db.prepare('SELECT * FROM whatsapp_agent_rooms WHERE id=?').get(id) as Row | undefined
    return row && row.phase !== 'ended' && row.expires > Date.now() && row.binding === binding(row.case_id)
      ? row
      : undefined
  }
  function forMode(id: CaseId, mode: Mode) {
    const key = binding(id)
    if (!key) return
    return db
      .prepare(
        "SELECT * FROM whatsapp_agent_rooms WHERE case_id=? AND binding=? AND mode=? AND phase<>'ended' AND expires>? ORDER BY rowid DESC LIMIT 1",
      )
      .get(id, key, mode, Date.now()) as Row | undefined
  }
  function register(id: CaseId, link: string, expected?: string) {
    const parsed = whatsAppCallLink(link),
      key = binding(id, expected)
    if (!parsed || !key) return
    const fingerprint = hash('link', parsed.code)
    const used = db.prepare('SELECT id FROM whatsapp_agent_rooms WHERE fingerprint=?').get(fingerprint)
    if (used) {
      const row = get(String(used.id))
      return row?.case_id === id && row.mode === parsed.mode ? row : undefined
    }
    const prev = forMode(id, parsed.mode)
    if (prev && prev.phase !== 'ready') return
    const ref = randomUUID()
    db.exec('BEGIN IMMEDIATE')
    try {
      if (prev) db.prepare("UPDATE whatsapp_agent_rooms SET phase='ended',link='' WHERE id=?").run(prev.id)
      db.prepare(
        'INSERT INTO whatsapp_agent_rooms(id,fingerprint,case_id,binding,mode,link,expires) VALUES(?,?,?,?,?,?,?)',
      ).run(ref, fingerprint, id, key, parsed.mode, parsed.url, Date.now() + 2 * 3600_000)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return get(ref)
  }
  function offer(id: CaseId, phone: string, mode: Mode, link?: string) {
    if (!binding(id, phone) || !browser.canStartBridge(id)) return
    const row = link ? register(id, link, phone) : forMode(id, mode)
    if (!row || row.mode !== mode || row.phase !== 'ready') return
    db.prepare('UPDATE whatsapp_agent_rooms SET requested=1 WHERE id=?').run(row.id)
    return row.id
  }
  function waitForLink(id: CaseId, phone: string, mode: Mode) {
    const key = binding(id, phone)
    if (!key || !browser.canStartBridge(id)) return false
    db.prepare(
      `INSERT INTO whatsapp_agent_requests(case_id,mode,binding,expires) VALUES(?,?,?,?)
      ON CONFLICT(case_id,mode) DO UPDATE SET binding=excluded.binding,expires=excluded.expires`,
    ).run(id, mode, key, Date.now() + REQUEST_LIFETIME)
    return true
  }
  /** When the newest open request of the guest for a WhatsApp call started, read only. */
  function waitingSince(id: CaseId) {
    const row = db
      .prepare('SELECT MAX(expires) AS expires FROM whatsapp_agent_requests WHERE case_id=? AND binding=? AND expires>?')
      .get(id, binding(id) ?? '', Date.now())
    return typeof row?.expires === 'number' ? row.expires - REQUEST_LIFETIME : undefined
  }
  function waiting(id: CaseId) {
    return db
      .prepare('SELECT mode FROM whatsapp_agent_requests WHERE case_id=? AND binding=? AND expires>?')
      .all(id, binding(id) ?? '', Date.now())
      .map((row) => row.mode)
  }
  function deliverReady(enqueue: (id: CaseId, phone: string, ref: string, mode: Mode) => void) {
    // A pending camera request from an earlier desk can now open the direct guest camera immediately.
    const videos = db.prepare("SELECT case_id,binding,expires FROM whatsapp_agent_requests WHERE mode='video' AND expires>? LIMIT 32").all(Date.now())
    for (const request of videos) {
      const id = asId<CaseId>(String(request.case_id)), phone = sender(id)
      if (phone && request.binding === binding(id, phone)) enqueue(id, phone, 'video-' + request.expires, 'video')
      db.prepare("DELETE FROM whatsapp_agent_requests WHERE case_id=? AND mode='video' AND binding=?").run(id, request.binding)
    }
    const matches = db
      .prepare(
        `SELECT r.id,r.case_id,r.mode,r.binding FROM whatsapp_agent_requests q JOIN whatsapp_agent_rooms r
      ON q.case_id=r.case_id AND q.mode=r.mode AND q.binding=r.binding WHERE q.mode='voice' AND q.expires>? AND r.expires>? AND r.phase='ready' LIMIT 32`,
      )
      .all(Date.now(), Date.now())
    for (const m of matches) {
      const id = asId<CaseId>(String(m.case_id)),
        phone = sender(id)
      const ref = phone && offer(id, phone, m.mode as Mode)
      if (ref && phone) enqueue(id, phone, ref, 'voice')
      db.prepare('DELETE FROM whatsapp_agent_requests WHERE case_id=? AND mode=? AND binding=?').run(
        id,
        m.mode,
        m.binding,
      )
    }
  }
  function invitation(id: CaseId, phone: string, ref: string) {
    const row = get(ref)
    if (!row || !row.requested || row.case_id !== id || !binding(id, phone) || row.phase !== 'ready') return
    const cs = deps.engine.world().cases[id]!
    const de = cs.language.startsWith('de')
    const media =
      row.mode === 'video'
        ? de
          ? ' und deiner freigegebenen Kamera'
          : ' and the camera you choose to share'
        : ''
    return (
      (de
        ? 'Hier erreichst du den KI-Assistenten in WhatsApp. Gemini hilft dir mit deiner Stimme' +
          media +
          '. Ein Mitarbeiter kann im selben Anruf dazukommen. Wenn die KI dann mitschreiben darf, antworte direkt auf diese Nachricht mit „Ja“. Antworte später direkt auf dieselbe Nachricht mit „Nein“, um die Mitschrift zu stoppen.\n'
        : 'Call the AI assistant in WhatsApp. Gemini helps using your voice' +
          media +
          '. A team member can join the same call. Reply directly to this message with “Yes” to allow notes during the handover. To stop the notes, reply directly to this same message with “No”.\n') +
      row.link
    )
  }
  function consent(id: CaseId, phone: string, ref: string, yes: boolean, sentAt: number, seenAt = sentAt) {
    const row = get(ref)
    if (!row || !row.requested || row.case_id !== id || !binding(id, phone)) return false
    if (!Number.isSafeInteger(sentAt) || sentAt <= 0 || !Number.isSafeInteger(seenAt) || seenAt <= 0)
      return false
    // Out-of-order signed webhooks retain the newest decision. At equal timestamps a refusal wins.
    db.exec('BEGIN IMMEDIATE')
    try {
      const change = db
        .prepare(
          `UPDATE whatsapp_agent_rooms SET guest_notes=?,guest_notes_at=?,guest_notes_seen=?
        WHERE id=? AND (guest_notes_at<? OR (guest_notes_at=? AND (guest_notes=1 OR ?=0)))`,
        )
        .run(Number(yes), sentAt, Math.min(sentAt, seenAt), ref, sentAt, sentAt, Number(yes))
      if (change.changes) browser.setGuestConsent(ref, yes, Math.min(sentAt, seenAt))
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return true
  }
  const app = new Hono<AppEnv>()
  for (const route of [base, base + '/*'])
    app.use(route, async (c, next) => {
      c.header('cache-control', 'private, no-store')
      c.header('referrer-policy', 'no-referrer')
      const origin = c.req.header('origin')
      if (
        c.req.header('sec-fetch-site') === 'cross-site' ||
        (origin && origin !== new URL(deps.config.publicBaseUrl).origin)
      )
        return c.body(null, 403)
      await next()
    })
  function view(id: CaseId) {
    return (['voice', 'video'] as const).flatMap((mode) => {
      const row = forMode(id, mode)
      return row
        ? [
            {
              ref: row.id,
              mode,
              language: deps.engine.world().cases[id]?.language ?? 'en',
              link: row.link,
              requested: !!row.requested,
              phase: row.phase,
            },
          ]
        : []
    })
  }
  app.get(base, (c) => {
    const auth = staffGrant(c, deps, { mutating: false })
    if (!auth.ok) return auth.response
    const id = asId<CaseId>(c.req.param('id'))
    return binding(id) ? c.json({ rooms: view(id), waiting: waiting(id) }) : c.body(null, 404)
  })
  app.post(base, async (c) => {
    const auth = staffGrant(c, deps, { mutating: true })
    if (!auth.ok) return auth.response
    const body = await readJson(c, input)
    if (!body.ok) return body.response
    const id = asId<CaseId>(c.req.param('id'))
    return register(id, body.data.link) ? c.json({ rooms: view(id), waiting: waiting(id) }) : c.body(null, 409)
  })
  app.post(base + '/:ref/start', async (c) => {
    const auth = staffGrant(c, deps, { mutating: true })
    if (!auth.ok) return auth.response
    const body = await readJson(c, choice)
    if (!body.ok) return body.response
    const row = get(c.req.param('ref') ?? ''),
      owner = auth.sessionRef ?? auth.staffId,
      attempt = body.data.attempt
    if (!row?.requested || row.case_id !== c.req.param('id') || c.req.raw.signal.aborted)
      return c.body(null, 404)
    if (
      row.owner === owner &&
      row.attempt === attempt &&
      row.phase === 'agent' &&
      row.live_id &&
      deps.engine.isLiveSessionActive?.(row.case_id, row.live_id)
    )
      return c.json({ token: row.live_token })
    if (
      row.phase !== 'ready' ||
      !browser.canStartBridge(row.case_id, row.id) ||
      db
        .prepare(
          "SELECT id FROM whatsapp_agent_rooms WHERE case_id=? AND phase IN ('starting','agent','handover') AND expires>?",
        )
        .get(row.case_id, Date.now())
    )
      return c.body(null, 409)
    const changed = db
      .prepare(
        "UPDATE whatsapp_agent_rooms SET phase='starting',owner=?,attempt=? WHERE id=? AND phase='ready'",
      )
      .run(owner, attempt, row.id)
    if (!changed.changes) return c.body(null, 409)
    const cookie = getCookie(c, STAFF_COOKIE) ?? ''
    leases.set(row.id, {
      at: Date.now(),
      valid: () => {
        const who = deps.tokens.verifyStaffSession(cookie)
        return !!who && (who.sessionRef ?? who.staffId) === owner
      },
    })
    const authorized = () => {
      const current = get(row.id),
        who = deps.tokens.verifyStaffSession(cookie)
      return Boolean(
        active(row.id) &&
          (current?.phase === 'agent' || !c.req.raw.signal.aborted) &&
          current &&
          (current.phase === 'starting' || current.phase === 'agent') &&
          current.owner === owner &&
          current.attempt === attempt &&
          who &&
          (who.sessionRef ?? who.staffId) === owner,
      )
    }
    try {
      const result = await deps.engine.startLiveSession({
        caseId: row.case_id,
        onlyIfIdle: true,
        ...(row.mode === 'voice' && { audioOnly: true }),
        authorized,
        finalizeStart: (session) => {
          if (!authorized() || !browser.canStartBridge(row.case_id, row.id)) return false
          db.exec('BEGIN IMMEDIATE')
          try {
            // An unopened browser invite can already have rung the case. Retire its credential
            // with the new native start and only consider later handover events for this call.
            const prior = browser.retireUnopenedInvite(row.case_id)
              ? (deps.engine.eventsOfCase(row.case_id).at(-1)?.seq ?? 0)
              : 0
            const updated = db
              .prepare(
                `UPDATE whatsapp_agent_rooms SET phase='agent',prior_handover_seq=?,live_id=?,live_token=?
              WHERE id=? AND phase='starting' AND attempt=?`,
              )
              .run(prior, session.sessionId, session.sessionToken, row.id, attempt)
            db.exec(updated.changes ? 'COMMIT' : 'ROLLBACK')
            return !!updated.changes
          } catch (error) {
            db.exec('ROLLBACK')
            throw error
          }
        },
      })
      return result.ok ? c.json({ token: result.sessionToken }) : c.body(null, 409)
    } finally {
      const reset = db
        .prepare(
          "UPDATE whatsapp_agent_rooms SET phase='ready',owner=NULL,attempt=NULL WHERE id=? AND phase='starting' AND attempt=?",
        )
        .run(row.id, attempt)
      if (reset.changes) leases.delete(row.id)
    }
  })
  app.get(base + '/:ref/presence', (c) => {
    const who = deps.tokens.verifyStaffSession(getCookie(c, STAFF_COOKIE) ?? '')
    const row = get(c.req.param('ref') ?? ''),
      lease = row && leases.get(row.id)
    if (
      !who ||
      !row ||
      !lease ||
      !active(row.id) ||
      row.case_id !== c.req.param('id') ||
      row.owner !== (who.sessionRef ?? who.staffId) ||
      row.attempt !== c.req.header('x-bridge-attempt')
    )
      return c.body(null, 403)
    lease.at = Date.now()
    const cs = deps.engine.world().cases[row.case_id]
    const wantsTeam = cs?.status === 'handed_over' || cs?.owner.kind === 'staff'
    const newRequest =
      wantsTeam &&
      (!row.prior_handover_seq ||
        deps.engine
          .eventsOfCase(row.case_id)
          .some(
            (e) =>
              e.seq > row.prior_handover_seq &&
              ['human.requested', 'case.handed_over', 'case.taken_over'].includes(e.payload.type),
          ))
    return c.json({
      needsTeam:
        row.phase === 'handover' ||
        newRequest ||
        (cs?.liveSession?.sessionId === row.live_id && cs.liveSession?.endReason === 'needs_human'),
    })
  })
  const transferring = new Map<string, Promise<Awaited<ReturnType<typeof browser.openSession>>>>()
  function transferToTeam(row: Row) {
    const pending = transferring.get(row.id)
    if (pending) return pending
    const work = enterTeam(row).finally(() => transferring.delete(row.id))
    transferring.set(row.id, work)
    return work
  }
  async function enterTeam(row: Row) {
    if (!active(row.id) || !browser.canStartBridge(row.case_id, row.id)) return
    db.prepare("UPDATE whatsapp_agent_rooms SET phase='handover',live_token=NULL WHERE id=?").run(row.id)
    const phone = sender(row.case_id)
    if (!phone) return
    const stillHere = () => {
      const current = get(row.id)
      return (
        active(row.id) &&
        current?.phase === 'handover' &&
        current.attempt === row.attempt &&
        current.owner === row.owner
      )
    }
    const session = await browser.openSession(row.case_id, phone, row.id, stillHere)
    if (!session || !stillHere()) return
    const first = db
      .prepare('UPDATE whatsapp_agent_rooms SET call_id=? WHERE id=? AND call_id IS NULL')
      .run(session.callId, row.id)
    if (first.changes) {
      const consent = get(row.id)!
      browser.setGuestConsent(
        row.id,
        consent.guest_notes === 1,
        consent.guest_notes_seen || consent.guest_notes_at,
      )
    }
    return session
  }
  app.post(base + '/:ref/handover', async (c) => {
    const auth = staffGrant(c, deps, { mutating: true })
    if (!auth.ok) return auth.response
    const body = await readJson(c, requestId)
    if (!body.ok) return body.response
    const row = get(c.req.param('ref') ?? '')
    if (
      !row ||
      !active(row.id) ||
      row.case_id !== c.req.param('id') ||
      row.owner !== (auth.sessionRef ?? auth.staffId) ||
      row.attempt !== body.data.attempt ||
      !['agent', 'handover'].includes(row.phase)
    )
      return c.body(null, 409)
    const session = await transferToTeam(row)
    if (!session) return c.body(null, 409)
    return c.json({ callId: session.callId })
  })
  // The operator can relay live guest audio, never submit an invented guest text turn or grant guest consent.
  app.all(base + '/:ref/guest/:action', async (c) => {
    const action = c.req.param('action') ?? '',
      method = c.req.method,
      audio = action === 'audio'
    if (
      !(method === 'POST' && ['audio', 'turn', 'end'].includes(action)) &&
      !(method === 'GET' && action === 'state')
    )
      return c.body(null, 404)
    const who = deps.tokens.verifyStaffSession(getCookie(c, STAFF_COOKIE) ?? '')
    if (!who || (method === 'POST' && c.req.header('x-requested-with') !== 'backoffice'))
      return c.body(null, 403)
    const row = get(c.req.param('ref') ?? '')
    if (
      !row ||
      row.owner !== (who.sessionRef ?? who.staffId) ||
      row.case_id !== c.req.param('id') ||
      row.attempt !== c.req.header('x-bridge-attempt') ||
      row.phase !== 'handover' ||
      !row.call_id
    )
      return c.body(null, 409)
    if (action === 'turn' && !/^audio\/(?:wav|webm|ogg)(?:;|$)/i.test(c.req.header('content-type') ?? ''))
      return c.body(null, 415)
    if (action === 'end' && c.req.query('incomplete') === '1')
      db.prepare('UPDATE phone_web_sessions SET incomplete=1 WHERE id=?').run(row.id)
    const token = browser.guestToken(row.id)
    const path =
      '/api/phone/web/' + token + (action === 'state' ? '' : action === 'end' ? '/end' : '/call/' + action)
    const url = new URL(c.req.url)
    url.pathname = path
    const headers = new Headers(c.req.raw.headers)
    headers.delete('cookie')
    headers.set('x-call-id', row.call_id)
    const response = await browser.app.fetch(
      new Request(url, {
        method,
        headers,
        body: method === 'POST' ? c.req.raw.body : undefined,
        duplex: 'half',
      } as RequestInit),
    )
    if (action === 'state' && response.ok) {
      const state = (await response.json()) as { notes: boolean; mine?: boolean; state: string }
      if (state.state !== 'waiting')
        db.prepare("UPDATE whatsapp_agent_rooms SET phase='ended',link='' WHERE id=?").run(row.id)
      return c.json({
        notes: state.notes && browser.captureGranted(row.case_id),
        consentRevision: browser.captureRevision(row.case_id),
        serverTime: Date.now(),
        state: state.state,
      })
    }
    if (action === 'end' && !response.ok && !browser.captureGranted(row.case_id)) {
      await browser.disconnectBridge(row.id)
      db.prepare("UPDATE whatsapp_agent_rooms SET phase='ended',link='' WHERE id=?").run(row.id)
      return c.body(null, 204)
    }
    if (!audio && action === 'end' && response.ok)
      db.prepare("UPDATE whatsapp_agent_rooms SET phase='ended',link='' WHERE id=?").run(row.id)
    return response
  })
  app.post(base + '/:ref/end', async (c) => {
    const auth = staffGrant(c, deps, { mutating: true })
    if (!auth.ok) return auth.response
    const body = await readJson(c, requestId)
    if (!body.ok) return body.response
    const row = get(c.req.param('ref') ?? '')
    if (
      !row ||
      row.owner !== (auth.sessionRef ?? auth.staffId) ||
      row.attempt !== body.data.attempt ||
      row.case_id !== c.req.param('id')
    )
      return c.body(null, 409)
    db.prepare("UPDATE whatsapp_agent_rooms SET phase='ended',link='',live_token=NULL WHERE id=?").run(row.id)
    // A server-initiated transfer may have opened the team room before the relay tab saw it.
    // This endpoint has no flushed human turns. Close that same room as incomplete.
    if (row.phase === 'handover') await browser.disconnectBridge(row.id)
    return c.body(null, 204)
  })
  return {
    app,
    offer,
    invitation,
    consent,
    view,
    active,
    waitForLink,
    isWaiting: (id: CaseId, mode: Mode) => waiting(id).includes(mode),
    deliverReady,
    close: () => {
      clearInterval(timer)
      leases.clear()
    },
    reserved: (id: CaseId) =>
      !!db
        .prepare(
          "SELECT 1 FROM whatsapp_agent_rooms WHERE case_id=? AND phase IN ('starting','agent','handover') AND expires>?",
        )
        .get(id, Date.now()),
    waiting,
    waitingSince,
    available: (id: CaseId) => !!binding(id),
  }
}

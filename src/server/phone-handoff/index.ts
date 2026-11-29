import type { LiveInspectionService } from '@core/contracts'
import { liveCaseAccessible } from '@core/live-access'
import { createNativeReception } from './native-reception'
import { startNativeHuman } from './native-human'
import { startNativeGemini } from './native-gemini'
import { guestOwnsCase } from '@core/guest-access'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { asId, isoTime, type CallTicketFiling, type CaseId, type CaseState, type StaffCallSignal, type StaffId, type HttpDeps } from '@core/contracts'
import { PrivateSqliteDatabase } from '@shared/private-sqlite-file'
import { phoneDigits } from '../../adapters/vonage/phone'
import { staffGrant, own } from '../http/guards'
import type { AppEnv } from '../http/types'
import { createBrowserCalls } from './browser'
import { createAgentRooms } from './agent-room'
import { createWhatsAppIncoming } from './whatsapp-incoming'
import { fileMissedWhatsAppCall } from './whatsapp-follow-up'
import { filePhoneAgreements } from './filing'
import { latestCall } from '../ticketing/call-filing'
import {
  CallbackRejected,
  fileUrl,
  legId,
  phoneProvider,
  validWebhook,
  type PhoneConfig,
  type NativeWhatsAppCallingConfig,
  type PhoneProvider,
} from './provider'
export { phoneConfigFromEnv } from './provider'

type Call = {
  id: string
  case_id: CaseId
  sender: string
  expires: number
  state: string
  staff_id: StaffId | null
  staff_pin_salt: string
  callback_confirmed: number
  callback: number
  callback_requested_at: number | null
  guest_leg: string | null
  desk_leg: string | null
  convo: string | null
  guest_consent: number | null
  staff_consent: number | null
  desk_verified: number
  record_id: string | null
  file: string | null
  tickets: string | null
  started: number
  ticket_generation: string | null
  recording_time: number | null
  retry: number
}
const talk = (text: string, de = false) => ({ action: 'talk', text, language: de ? 'de-DE' : 'en-US' })
const input = (url: string, count: number, pause = 12) => ({
  action: 'input',
  type: ['dtmf'],
  dtmf: { maxDigits: count, timeOut: pause },
  eventUrl: [url],
  eventMethod: 'POST',
})
const failed = new Set(['busy', 'unanswered', 'timeout', 'failed', 'rejected', 'cancelled', 'machine'])
const terminal = new Set([
  'filed',
  'review',
  'unrecorded',
  'failed',
  'no_answer',
  'expired',
  'guest_unavailable',
  'guest_cancelled',
])
const phoneLeg = z.object({
  endpoint_type: z.literal('phone').optional(),
  uuid: legId,
  conversation_uuid: z.string().min(12).max(80),
  to: z.string().max(24),
  from: z.string().max(24),
})
const keys = phoneLeg.extend({ dtmf: z.object({ digits: z.string().max(15) }) })
const safeEqual = (a: string, b: string) =>
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const stop = [talk('This phone session is unavailable. Please return to your WhatsApp conversation.')]
const cast = (value: unknown) => value as Call | undefined
export type CallbackNotice = { requestId: string; kind: 'invitation' | 'confirmation' }
export function createCasePhoneHandoff({
  deps,
  directory,
  config,
  nativeCalling,
  agentCalling,
  nativeLive,
  operatorFiling = true,
  deskIntake = false,
  resolveWhatsAppCase,
  provider,
  resolveSender,
  resolveVideoSender,
  cloudBridge,
  transcribe,
}: {
  deps: HttpDeps
  directory: string
  config?: PhoneConfig
  agentCalling?: boolean
  nativeLive?: LiveInspectionService
  operatorFiling?: boolean
  deskIntake?: boolean
  nativeCalling?: NativeWhatsAppCallingConfig
  resolveWhatsAppCase?: (phone: string) => CaseState | undefined
  provider?: PhoneProvider
  resolveSender?: (caseId: CaseId) => string | undefined
  resolveVideoSender?: (caseId: CaseId) => string | undefined
  cloudBridge?: {
    busy(id: CaseId): boolean
    active(ref: string): boolean
    sender(id: CaseId): string | undefined
    status(id: CaseId): ReturnType<ReturnType<typeof createWhatsAppIncoming>['status']>
  }
  transcribe?: (bytes: Uint8Array, mime: string, language: string) => Promise<string>
}) {
  const app = new Hono<AppEnv>()
  let db: DatabaseSync | undefined
  {
    const path = directory === ':memory:' ? directory : join(directory, 'phone-handoffs.sqlite')
    db =
      path === ':memory:'
        ? new DatabaseSync(path, { timeout: 3000 })
        : new PrivateSqliteDatabase(path, { timeout: 3000 })
    db.exec(`PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS phone_calls(
      id TEXT PRIMARY KEY,case_id TEXT NOT NULL,sender TEXT NOT NULL,expires INTEGER NOT NULL,state TEXT NOT NULL,staff_id TEXT,
      guest_leg TEXT,desk_leg TEXT,convo TEXT,guest_consent INTEGER,staff_consent INTEGER,desk_verified INTEGER NOT NULL DEFAULT 0,
      record_id TEXT,file TEXT,tickets TEXT,started INTEGER NOT NULL,recording_time INTEGER,retry INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS phone_case ON phone_calls(case_id,started);CREATE UNIQUE INDEX IF NOT EXISTS phone_guest_leg ON phone_calls(guest_leg);
      CREATE UNIQUE INDEX IF NOT EXISTS phone_desk_leg ON phone_calls(desk_leg);`)
    if (
      !db
        .prepare('PRAGMA table_info(phone_calls)')
        .all()
        .some((column) => column.name === 'staff_pin_salt')
    )
      db.exec("ALTER TABLE phone_calls ADD COLUMN staff_pin_salt TEXT NOT NULL DEFAULT ''")
    const columns = db
      .prepare('PRAGMA table_info(phone_calls)')
      .all()
      .map((c) => c.name)
    if (!columns.includes('ticket_generation')) db.exec('ALTER TABLE phone_calls ADD COLUMN ticket_generation TEXT')
    if (!columns.includes('callback'))
      db.exec('ALTER TABLE phone_calls ADD COLUMN callback INTEGER NOT NULL DEFAULT 0')
    if (!columns.includes('callback_confirmed'))
      db.exec('ALTER TABLE phone_calls ADD COLUMN callback_confirmed INTEGER NOT NULL DEFAULT 0')
    db.exec(
      'CREATE TABLE IF NOT EXISTS phone_callback_controls(receipt TEXT PRIMARY KEY,call_id TEXT NOT NULL,result TEXT NOT NULL)',
    )
    if (!columns.includes('callback_notice_sent'))
      db.exec('ALTER TABLE phone_calls ADD COLUMN callback_notice_sent INTEGER NOT NULL DEFAULT 0')
    if (!columns.includes('callback_requested_at'))
      db.exec('ALTER TABLE phone_calls ADD COLUMN callback_requested_at INTEGER')
    db.exec(
      'CREATE TABLE IF NOT EXISTS phone_callback_receipts(receipt TEXT PRIMARY KEY,call_id TEXT NOT NULL)',
    )
  }
  function boundSender(caseId: CaseId) {
    const c = own(deps.engine.world().cases, caseId),
      r = c && deps.directory.getReservation(c.reservationId)
    if (
      !c ||
      !r ||
      c.channel !== 'whatsapp' ||
      c.status === 'resolved' ||
      ['cancelled', 'checked_out'].includes(r.status)
    )
      return
    if (!guestOwnsCase(c, r)) return undefined
    return phoneDigits(
      resolveSender ? (resolveSender(caseId) ?? '') : (deps.directory.getGuest(r.guestId)?.phoneE164 ?? ''),
    )
  }
  let reception: ReturnType<typeof createNativeReception> | undefined
  const browser = createBrowserCalls({
    deps, db, boundSender: id => boundSender(id) ?? cloudBridge?.sender(id), videoSender: resolveVideoSender, transcribe, operatorFiling, deskIntake,
    caseReserved: (id: CaseId): boolean => agentRooms.reserved(id) || reception?.busy(id) === true || cloudBridge?.busy(id) === true,
    bridgeActive: (ref: string): boolean => agentRooms.active(ref) || reception?.active(ref) === true || cloudBridge?.active(ref) === true,
  })
  app.route('/', browser.app)
  const agentRooms = createAgentRooms(deps, db, boundSender, {
    ...browser,
    canStartBridge: (id, ref) => !cloudBridge?.busy(id) && !reception?.busy(id) && browser.canStartBridge(id, ref),
  }, agentCalling)
  app.route('/',agentRooms.app)
  const transport = provider ?? (config && phoneProvider(config, deps))
  const now = () => deps.clock.now().valueOf()
  if (nativeLive && nativeCalling && resolveWhatsAppCase) {
    reception = createNativeReception({
      origin: nativeCalling.origin, number: nativeCalling.number,
      startAgent: ({ call, media, active, handoff, end }) => startNativeGemini({
        caseId: call.caseId, engine: deps.engine, service: nativeLive, media, active, onHandoff: handoff, onEnd: end,
      }),
      startHuman: ({ call, ...input }) => startNativeHuman({ ...input, caseId: call.caseId, sender: call.sender, browser }),
      setNotes: (ref, granted) => browser.setGuestConsent(ref, granted),
      alert: (call, reason) => browser.requestReception(call.caseId, reason, () => call.permitted(true))
        .catch(() => deps.logger.error('whatsapp.call_handover_unavailable')),
    })
  }
  const incoming = nativeCalling && resolveWhatsAppCase && createWhatsAppIncoming({
    db, config: nativeCalling, resolveCase: resolveWhatsAppCase, resolveSender, now,
    agentBusy: reception && (id => cloudBridge?.busy(id) === true || reception?.busy(id) === true || agentRooms.reserved(id) || !browser.canStartBridge(id)),
    agentOffer: reception && ((binding, retry) => {
      const entitled = () => liveCaseAccessible(own(deps.engine.world().cases, binding.caseId), deps.directory, deps.clock.now())
      return reception?.offer({
        ...binding, permitted: finishing => entitled() && binding.permitted(finishing),
      }, retry)
    }),
  })
  const row = (id: string) => cast(db?.prepare('SELECT * FROM phone_calls WHERE id=?').get(id))
  const latest = (caseId: string) =>
    cast(
      db
        ?.prepare('SELECT * FROM phone_calls WHERE case_id=? ORDER BY started DESC,rowid DESC LIMIT 1')
        .get(caseId),
    )
  const ticketGeneration = (id: CaseId) => latestCall(deps.engine.eventsOfCase(id)).generation ?? ''
  function ticketFiling(id: CaseId, generation: string | null, since: number): CallTicketFiling | undefined {
    const selected = latest(id)
    // A requested, ringing, declined or unanswered carrier leg cannot file a transcript.
    const call = selected?.desk_verified && selected.staff_consent === 1 && selected.guest_consent === 1 ? selected : cast(db?.prepare(
      'SELECT * FROM phone_calls WHERE case_id=? AND desk_verified=1 AND staff_consent=1 AND guest_consent=1 ORDER BY started DESC,rowid DESC LIMIT 1'
    ).get(id))
    const newCallback = selected?.callback === 1 && !selected.desk_verified && selected.ticket_generation === generation
    const web = browser.ticketFiling(id, generation, newCallback)
    // Rows from before the generation column use their start time. A later handover owns its own panel.
    const sameGeneration = call && (call.ticket_generation === null ? call.started >= since : call.ticket_generation === (generation ?? ''))
    if (call && sameGeneration && (!web || call.started > web.started ||
      (call.started === web.started && web.status !== 'operator' && web.status !== 'automatic'))) {
      return { ref: call.id, status: call.state === 'filed' ? 'filed' :
        terminal.has(call.state) ? 'review' : 'automatic', ticketIds: call.tickets ? JSON.parse(call.tickets) : [] }
    }
    if (web) return { ref: web.ref, status: web.status, ticketIds: [],
      ...(web.draftReady && !pendingPhone(id) && deps.engine.world().cases[id]?.status !== 'resolved' && { draftReady: true }) }
    // A delayed carrier transcript from a previous handover must not claim this conversation.
    if (call && generation && !sameGeneration) return { ref: generation, status: 'operator', ticketIds: [] }
  }
  /**
   * Read only, for the back office's calls page: per open case at most one call that waits for the team or runs
   * with someone from it, from the same sources as the staff phone route. Newest first; no numbers or links.
   */
  function callsWaiting(): StaffCallSignal[] {
    const calls: StaffCallSignal[] = []
    for (const cs of Object.values(deps.engine.world().cases)) {
      if (!cs || cs.status === 'resolved') continue
      const room = browser.staffCall(cs.id)
      if (room) {
        calls.push({ caseId: cs.id, kind: room.whatsApp ? 'whatsapp' : 'browser', state: room.joined ? 'connected' : 'waiting',
          since: isoTime(new Date(room.since)) })
        continue
      }
      // A WhatsApp call handed to reception before its audio room opened.
      const cloud = cloudBridge?.status(cs.id)
      if (cloud?.state === 'connected' && (cloud as { handler?: string }).handler === 'reception') {
        calls.push({ caseId: cs.id, kind: 'whatsapp', state: 'waiting', since: isoTime(new Date(cloud.updatedAt)) })
        continue
      }
      const asked = agentRooms.available(cs.id) ? agentRooms.waitingSince(cs.id) : undefined
      if (asked !== undefined) calls.push({ caseId: cs.id, kind: 'whatsapp_ai', state: 'waiting', since: isoTime(new Date(asked)) })
    }
    return calls.sort((a, b) => b.since.localeCompare(a.since))
  }
  // A delayed first exchange must respect a newer selection, even when the clock did not tick.
  function audioSelection(id: CaseId): string | null {
    const web = browser.videoSelection(id), phone = latest(id)
    return web || phone ? JSON.stringify([web, phone?.id ?? null]) : null
  }
  function pendingPhone(id: CaseId) {
    const call = latest(id)
    return !!call && !terminal.has(call.state) &&
      (call.expires > now() || (!!call.guest_leg && ['ringing', 'connected', 'processing'].includes(call.state)))
  }
  const mac = (role: string, value: string) =>
    createHmac('sha256', config!.signature)
      .update(role + '/' + value)
      .digest()
  const pin = (call: Call, role: 'staff' | 'guest') =>
    String(
      mac(
        role,
        call.id + (role === 'staff' && call.staff_pin_salt ? '/' + call.staff_pin_salt : ''),
      ).readUInt32BE(0) % 10000000,
    ).padStart(7, '0')
  const url = (call: Call, action: string) => config!.origin + '/api/phone/' + call.id + '/' + action
  const guestId = (phone: string) => mac('whatsapp', phone).toString('hex')
  function validCase(call: Call) {
    const c = own(deps.engine.world().cases, call.case_id),
      r = c && deps.directory.getReservation(c.reservationId)
    const number = boundSender(call.case_id)
    return c &&
      c.channel === 'whatsapp' &&
      c.status !== 'resolved' &&
      r &&
      !['cancelled', 'checked_out'].includes(r.status) &&
      number &&
      guestId(number) === call.sender
      ? c
      : undefined
  }
  async function invite(caseId: CaseId, whatsappSender: string, callback?: { requestId: string }) {
    if (!config) {
      const link = await browser.invite(caseId, whatsappSender)
      if (!callback || !link) return link
      return (
        (deps.engine.world().cases[caseId]?.language.startsWith('de')
          ? 'Ein Rückruf ins Telefonnetz ist hier nicht eingerichtet. Du kannst direkt im Browser mit uns sprechen. '
          : 'Telephone callbacks are unavailable here. You can speak with us in your browser. ') + link
      )
    }
    if (!db || !deps.redactor) return
    const c = own(deps.engine.world().cases, caseId),
      r = c && deps.directory.getReservation(c.reservationId)
    const sender = phoneDigits(whatsappSender)
    if (
      !c ||
      c.channel !== 'whatsapp' ||
      c.status === 'resolved' ||
      !r ||
      ['cancelled', 'checked_out'].includes(r.status) ||
      !sender ||
      sender === config.desk ||
      sender === config.number ||
      sender !== boundSender(caseId) ||
      (browser.hasVideo(caseId, true) && !browser.canStartBridge(caseId))
    )
      return
    db.exec('BEGIN IMMEDIATE')
    let active: Call
    try {
      const receipt =
        callback && mac('callback-request', caseId + '/' + sender + '/' + callback.requestId).toString('hex')
      const recorded =
        receipt && db.prepare('SELECT call_id FROM phone_callback_receipts WHERE receipt=?').get(receipt)
      const prev = recorded ? row(String(recorded.call_id)) : latest(caseId)
      const pending =
        prev &&
        !terminal.has(prev.state) &&
        (prev.expires > now() ||
          (prev.guest_leg && ['ringing', 'connected', 'processing'].includes(prev.state)))
      // An unclaimed dial-in invitation can be replaced by the guest's explicit callback request.
      const compatible = prev && (!callback || prev.callback || prev.guest_leg || prev.staff_id)
      if (prev && (recorded || (pending && compatible && prev.sender === guestId(sender)))) active = prev
      else {
        if (prev && !prev.guest_leg && !prev.staff_id && prev.state === 'requested')
          db.prepare("UPDATE phone_calls SET state='expired' WHERE id=?").run(prev.id)
        const id = randomUUID()
        db.prepare(
          'INSERT INTO phone_calls(id,case_id,sender,expires,state,started,callback,ticket_generation) VALUES(?,?,?,?,?,?,?,?)',
        ).run(id, caseId, guestId(sender), now() + 30 * 60000, 'requested', now(), Number(!!callback), ticketGeneration(caseId))
        active = row(id)!
        if (browser.hasVideo(caseId, true)) browser.retireUnopenedInvite(caseId)
      }
      if (receipt)
        db.prepare('INSERT OR IGNORE INTO phone_callback_receipts VALUES(?,?)').run(receipt, active.id)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    const code = pin(active, 'guest'),
      number = '+' + config.number
    if (active.callback) {
      if (terminal.has(active.state) || active.expires <= now())
        return c.language.startsWith('de')
          ? 'Dieser Rückruf ist beendet. Schreib uns hier, wenn du noch einmal mit uns sprechen möchtest.'
          : 'This callback has ended. Let us know here if you would like another call.'
      if (!callback)
        return c.language.startsWith('de')
          ? 'Du hast schon um einen Rückruf gebeten. Falls dir der Fallcode fehlt, bitte uns hier noch einmal um einen Rückruf.'
          : 'You have already requested a callback. If you haven’t received the case code, ask us for a callback again here.'
      if (active.callback_confirmed)
        return c.language.startsWith('de')
          ? 'Dein Rückruf ist bestätigt. Beim Abheben brauchst du den Fallcode aus der ersten Nachricht.'
          : 'Your callback is confirmed. When answering, use the case code from the first message.'
      return c.language.startsWith('de')
        ? 'Dein Fallcode ' +
            code +
            ' gilt 30 Minuten ab deiner ersten Anfrage. Antworte hier mit den sieben Ziffern, damit das Team dich anrufen kann. Gib denselben Code beim Abheben ein. Falls du es dir vor dem Anruf anders überlegst, schreib uns zum Beispiel „Bitte den Rückruf absagen“.'
        : 'Your case code ' +
            code +
            ' is valid for 30 minutes from your first request. Reply here with those seven digits to confirm your callback. Enter the same code when you answer. If you change your mind before we dial, you can write “Please cancel my callback”.'
    }
    return c.language.startsWith('de')
      ? 'Für ein Telefonat mit unserem Team ruf ' +
          number +
          ' an und gib deinen Fallcode ' +
          code +
          ' ein. Er gilt 30 Minuten. Am Telefon entscheidest du, ob der Assistent mitschreiben darf.'
      : 'To speak with our team, call ' +
          number +
          ' and enter your case code ' +
          code +
          '. It is valid for 30 minutes. You can choose whether the assistant takes notes.'
  }
  function noticeCall(caseId: CaseId, number: string, notice: CallbackNotice) {
    const id = caseId + '/' + number + '/' + notice.requestId
    const record =
      notice.kind === 'invitation'
        ? db!
            .prepare('SELECT call_id FROM phone_callback_receipts WHERE receipt=?')
            .get(mac('callback-request', id).toString('hex'))
        : db!
            .prepare("SELECT call_id FROM phone_callback_controls WHERE receipt=? AND result='confirmed'")
            .get(mac('callback-control', id).toString('hex'))
    return record && row(String(record.call_id))
  }
  function currentCallbackNotice(caseId: CaseId, sender: string, notice: CallbackNotice) {
    const number = phoneDigits(sender)
    if (!config || !number || !db) return false
    const call = noticeCall(caseId, number, notice)
    return (
      !!call &&
      !!call.callback &&
      !!call.callback_confirmed === (notice.kind === 'confirmation') &&
      call.state === 'requested' &&
      call.expires > now() &&
      !!validCase(call) &&
      latest(caseId)?.id === call.id &&
      guestId(number) === call.sender
    )
  }
  function pendingCallback(caseId: CaseId, sender: string): boolean {
    const number = phoneDigits(sender)
    if (!config || !number || !db) return false
    const call = latest(caseId)
    return !!call?.callback && !!call.callback_confirmed && call.sender === guestId(number) &&
      !terminal.has(call.state) && (call.expires > now() || !!call.guest_leg &&
        ['ringing', 'connected', 'processing'].includes(call.state)) && !!validCase(call)
  }
  function callbackControl(
    caseId: CaseId,
    sender: string,
    command: { pin?: string; requestId: string; at: number; target?: CallbackNotice },
  ) {
    const number = phoneDigits(sender)
    if (!config || !number || !db || number !== boundSender(caseId)) return 'unavailable' as const
    const receipt = mac('callback-control', caseId + '/' + number + '/' + command.requestId).toString('hex')
    const applyChoice = () => {
      const recorded = db!.prepare('SELECT result FROM phone_callback_controls WHERE receipt=?').get(receipt)
      if (recorded) return recorded.result as 'confirmed' | 'cancelled' | 'started' | 'unavailable'
      const call = latest(caseId)
      if (
        !call?.callback ||
        !validCase(call) ||
        call.sender !== guestId(number) ||
        call.expires <= now() ||
        call.started > command.at + 999 ||
        terminal.has(call.state)
      )
        return 'unavailable' as const
      if (command.target && noticeCall(caseId, number, command.target)?.id !== call.id)
        return 'unavailable' as const
      if (command.pin !== undefined && !deps.rateLimiter.take('phone-callback-choice/' + call.sender).ok)
        return 'unavailable' as const
      let answer: 'confirmed' | 'cancelled' | 'started' | 'unavailable' = 'unavailable'
      if (call.callback_requested_at !== null) answer = 'started'
      else if (call.state === 'requested' && command.pin === undefined) {
        db!.prepare("UPDATE phone_calls SET state='guest_cancelled' WHERE id=?").run(call.id)
        answer = 'cancelled'
      } else if (call.state === 'requested' && command.pin && safeEqual(pin(call, 'guest'), command.pin)) {
        db!.prepare('UPDATE phone_calls SET callback_confirmed=1 WHERE id=?').run(call.id)
        answer = 'confirmed'
      }
      db!.prepare('INSERT INTO phone_callback_controls VALUES(?,?,?)').run(receipt, call.id, answer)
      return answer
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      const answer = applyChoice()
      db.exec('COMMIT')
      return answer
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  async function process(call: Call) {
    if (!call.file || !transport || !db || call.state !== 'processing') return
    if (
      !validCase(call) ||
      !call.staff_id ||
      (call.callback && !callbackOwned(call.case_id, call.staff_id)) ||
      !call.desk_verified ||
      call.guest_consent !== 1 ||
      call.staff_consent !== 1
    ) {
      db.prepare("UPDATE phone_calls SET state='review',file=NULL WHERE id=? AND state='processing'").run(
        call.id,
      )
      return
    }
    try {
      const raw = await transport.transcript(call.file)
      const fresh = row(call.id)
      if (!fresh || fresh.state !== 'processing' || !validCase(fresh)) return
      if (fresh.callback && (!fresh.staff_id || !callbackOwned(fresh.case_id, fresh.staff_id))) {
        db.prepare("UPDATE phone_calls SET state='review',file=NULL WHERE id=? AND state='processing'").run(
          fresh.id,
        )
        return
      }
      const result = await filePhoneAgreements(deps, call.case_id, call.staff_id, call.id, raw)
      db.prepare("UPDATE phone_calls SET state=?,tickets=?,file=NULL WHERE id=? AND state='processing'").run(
        result.state,
        JSON.stringify(result.tickets),
        call.id,
      )
    } catch {
      db.prepare("UPDATE phone_calls SET retry=retry+1 WHERE id=? AND state='processing'").run(call.id)
      throw Error('Phone transcript temporarily unavailable')
    }
  }
  async function notifyMissedCallback(call: Call) {
    if (!validCase(call) || latest(call.case_id)?.id !== call.id) return
    const c = deps.engine.world().cases[call.case_id]!
    const messageId = asId<import('@core/contracts').MessageId>('callback-result-' + call.id)
    const current = () =>
      !deps.engine
        .eventsOfCase(call.case_id)
        .some((e) => e.payload.type === 'agent.message_sent' && e.payload.messageId === messageId)
    if (current())
      await deps.engine.submit(
        [
          {
            actor: { kind: 'system', component: 'phone-handoff' },
            payload: {
              type: 'agent.message_sent',
              kind: 'status',
              caseId: c.id,
              messageId,
              text: c.language.startsWith('de')
                ? 'Wir konnten keine Verbindung bestätigen. Du kannst uns hier weiterschreiben. Sag gern Bescheid, wenn wir es noch einmal versuchen sollen.'
                : 'We have no confirmed connection for your callback. You can keep messaging us here. Let us know if you would like us to try calling again.',
            },
          },
        ],
        () => !!validCase(call) && latest(call.case_id)?.id === call.id && current(),
        { atomic: true },
      )
    if (!current()) db!.prepare('UPDATE phone_calls SET callback_notice_sent=1 WHERE id=?').run(call.id)
  }
  let processing: Promise<void> | undefined
  function sync() {
    if (!db) return Promise.resolve()
    if (processing) return processing
    const database = db
    processing = (async () => {
      incoming?.maintenance()
      if (incoming) {
        for (const miss of incoming.missed()) {
          const stillCurrent = () => incoming.isCurrentMiss(miss.guestLeg, miss.caseId, resolveSender?.(miss.caseId))
          const result = await fileMissedWhatsAppCall(deps, miss, stillCurrent).catch(() => {
            deps.logger.warn('whatsapp.call_follow_up_deferred')
            return 'retry' as const
          })
          if (result !== 'retry') incoming.markReviewed(miss.guestLeg)
        }
      }
      for (const call of database
        .prepare(
          "SELECT * FROM phone_calls WHERE state='processing' AND file IS NOT NULL ORDER BY retry,started LIMIT 8",
        )
        .all()) {
        await process(cast(call)!).catch(() => {})
      }
      database
        .prepare(
          "UPDATE phone_calls SET state='expired' WHERE state IN ('requested','waiting','dialing_guest','callback_uncertain','guest_pin') AND expires<?",
        )
        .run(now())
      database
        .prepare(
          "UPDATE phone_calls SET state='review' WHERE state='awaiting_transcript' AND recording_time<?",
        )
        .run(now() - 2 * 3600000)
      database
        .prepare("UPDATE phone_calls SET state='failed' WHERE state IN ('ringing','connected') AND started<?")
        .run(now() - 3 * 3600000)
      database
        .prepare(
          "DELETE FROM phone_calls WHERE started<? AND state IN ('filed','review','unrecorded','failed','no_answer','guest_unavailable','guest_cancelled','expired')",
        )
        .run(now() - 30 * 86400000)
      database.exec(
        'DELETE FROM phone_callback_controls WHERE NOT EXISTS (SELECT 1 FROM phone_calls WHERE phone_calls.id=phone_callback_controls.call_id)',
      )
      const missed = database
        .prepare(
          "SELECT * FROM phone_calls WHERE callback=1 AND callback_notice_sent=0 AND state IN ('failed','guest_unavailable','no_answer','expired') ORDER BY started LIMIT 32",
        )
        .all()
      for (const entry of missed) {
        const call = cast(entry)!
        if (!validCase(call) || latest(call.case_id)?.id !== call.id)
          database.prepare('UPDATE phone_calls SET callback_notice_sent=1 WHERE id=?').run(call.id)
        else await notifyMissedCallback(call)
      }
      database.exec(
        'DELETE FROM phone_callback_receipts WHERE NOT EXISTS (SELECT 1 FROM phone_calls WHERE phone_calls.id=phone_callback_receipts.call_id)',
      )
    })().finally(() => {
      processing = undefined
    })
    return processing
  }
  const timer = db
    ? setInterval(() => {
        void sync().catch(() => {})
      }, 30000)
    : undefined
  timer?.unref()
  const staffBase = '/api/staff/cases/:id/phone'
  app.use(staffBase, async (c, next) => {
    c.header('cache-control', 'private, no-store')
    await next()
  })
  app.get(staffBase, (c) => {
    const auth = staffGrant(c, deps, { mutating: false })
    if (!auth.ok) return auth.response
    const cs = own(deps.engine.world().cases, asId<CaseId>(c.req.param('id')))
    if (!cs) return c.body(null, 404)
    const nativeStatus = incoming?.status(cs.id), cloudStatus = cloudBridge?.status(cs.id)
    const whatsAppCall = nativeStatus && cloudStatus
      ? (nativeStatus.startedAt > cloudStatus.startedAt ? nativeStatus : cloudStatus) : cloudStatus ?? nativeStatus
    const agentRoomAvailable = agentRooms.available(cs.id)
    const agentCallWaiting = agentRoomAvailable && agentRooms.waiting(cs.id).length > 0
    const browserInfo=browser.staffView(cs.id,asId<StaffId>(auth.sessionRef??auth.staffId))
    if (!config || !db || !deps.redactor || browser.isNativeBridge(cs.id) || browser.hasVideo(cs.id, true))
      return c.json({ ...browserInfo, whatsAppCall, agentRoomAvailable, agentCallWaiting })
    const call = latest(cs.id)
    const videoStarted = browser.videoStartedAt(cs.id)
    if ('state' in browserInfo && ((!call && browserInfo.state === 'operator_review') ||
        (videoStarted !== undefined && (!call || videoStarted > call.started))))
      return c.json({ ...browserInfo, whatsAppCall, agentRoomAvailable, agentCallWaiting })
    if (!call) return c.json({ configured: true, whatsAppCall, agentRoomAvailable, agentCallWaiting })
    const actor = asId<StaffId>(auth.sessionRef ?? auth.staffId)
    const mine =
      call.staff_id === actor && (!call.callback || (!!validCase(call) && callbackOwned(cs.id, actor)))
    return c.json({
      configured: true,
      whatsAppCall, agentRoomAvailable, agentCallWaiting,
      ...(call.callback
        ? { mode: 'callback', callbackId: call.id, confirmed: !!call.callback_confirmed }
        : {}),
      state: call.state,
      requestedAt: new Date(call.started).toISOString(),
      number: '+' + config.number,
      desk: '+' + config.desk,
      extension: config.extension,
      claimed: !!call.staff_id,
      mine,
      canClaim:
        !!validCase(call) &&
        call.expires > now() &&
        (call.callback
          ? !!call.callback_confirmed &&
            call.state === 'requested' &&
            call.callback_requested_at === null &&
            (cs.owner.kind === 'agent' ||
              cs.owner.staffId === actor ||
              deps.tokens.hasActiveStaffSession?.(cs.owner.staffId) === false)
          : ['requested', 'waiting'].includes(call.state)) &&
        (!call.staff_id || mine || deps.tokens.hasActiveStaffSession?.(call.staff_id) === false),
      staffCode: mine && !terminal.has(call.state) ? pin(call, 'staff') : undefined,
      transcription: call.guest_consent === 1 && call.staff_consent === 1,
      tickets: call.tickets ? JSON.parse(call.tickets) : [],
    })
  })
  app.post(staffBase, bodyLimit({ maxSize: 1024 }), async (c) => {
    const auth = staffGrant(c, deps, { mutating: true })
    if (!auth.ok) return auth.response
    const body = z
      .strictObject({ transcription: z.boolean(), callbackId: z.uuid().optional() })
      .safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    if (auth.sessionRef && deps.tokens.hasActiveStaffSession?.(auth.sessionRef) === false)
      return c.body(null, 401)
    const actor = asId<StaffId>(auth.sessionRef ?? auth.staffId),
      call = latest(c.req.param('id')!)
    if (!db || !call || !validCase(call) || call.expires <= now()) return c.body(null, 404)
    if ((call.callback && body.data.callbackId !== call.id) || (!call.callback && body.data.callbackId))
      return c.body(null, 409)
    if (call.callback) {
      // Acquiring the native case owner and reserving the one provider submission are separate persisted steps.
      // A crash before the reservation can resume. A reservation with an unknown provider outcome never dials again.
      if (call.callback_requested_at !== null) {
        if (
          call.staff_id !== actor ||
          call.staff_consent !== Number(body.data.transcription) ||
          !callbackOwned(call.case_id, actor)
        )
          return c.body(null, 409)
        return c.json({ ok: true })
      }
      if (
        !call.callback_confirmed ||
        call.state !== 'requested' ||
        !(await ownCallback(call, actor, auth.staffId))
      )
        return c.body(null, 409)
      const number = boundSender(call.case_id)
      if (!number || !validCase(call) || call.expires <= now() || !callbackOwned(call.case_id, actor))
        return c.body(null, 409)
      const reserved = db
        .prepare(
          "UPDATE phone_calls SET state='dialing_guest',callback_requested_at=?,staff_id=?,staff_consent=?,ticket_generation=? WHERE id=? AND state='requested' AND callback_confirmed=1 AND callback_requested_at IS NULL",
        )
        .run(now(), actor, Number(body.data.transcription), ticketGeneration(call.case_id), call.id)
      if (!reserved.changes) return c.body(null, 409)
      try {
        const leg = await transport!.dialGuest(number, call.id)
        db.prepare(
          'UPDATE phone_calls SET guest_leg=? WHERE id=? AND (guest_leg IS NULL OR guest_leg=?)',
        ).run(leg, call.id, leg)
      } catch (error) {
        db.prepare(
          "UPDATE phone_calls SET state=? WHERE id=? AND state='dialing_guest' AND guest_leg IS NULL",
        ).run(error instanceof CallbackRejected ? 'failed' : 'callback_uncertain', call.id)
      }
      return c.json({ staffCode: pin(call, 'staff') })
    }
    const replacing = !!call.staff_id && call.staff_id !== actor
    if (replacing && deps.tokens.hasActiveStaffSession?.(call.staff_id!) !== false) return c.body(null, 409)
    const next = { ...call, staff_id: actor }
    if (replacing)
      do {
        next.staff_pin_salt = randomUUID()
      } while (pin(next, 'staff') === pin(call, 'staff'))
    const changed = db
      .prepare(
        `UPDATE phone_calls SET staff_id=?,staff_consent=?,staff_pin_salt=?,ticket_generation=? WHERE id=? AND staff_id IS ?
      AND state IN ('waiting','requested') AND desk_verified=0`,
      )
      .run(actor, Number(body.data.transcription), next.staff_pin_salt, ticketGeneration(call.case_id), call.id, call.staff_id)
    return changed.changes ? c.json({ staffCode: pin(next, 'staff') }) : c.body(null, 409)
  })
  function callbackOwned(caseId: CaseId, actor: StaffId) {
    const owner = own(deps.engine.world().cases, caseId)?.owner
    return (
      owner?.kind === 'staff' &&
      owner.staffId === actor &&
      deps.tokens.hasActiveStaffSession?.(actor) !== false
    )
  }
  async function ownCallback(call: Call, actor: StaffId, staffId: StaffId) {
    if (call.staff_id && call.staff_id !== actor) return false
    if (callbackOwned(call.case_id, actor)) return true
    const written = await deps.engine.submit(
      [
        {
          actor: { kind: 'staff', staffId },
          payload: { type: 'case.taken_over', caseId: call.case_id, staffId: actor },
        },
      ],
      (world) => {
        const c = own(world.cases, call.case_id)
        const pending = latest(call.case_id)
        return (
          !!c &&
          !!validCase(call) &&
          call.expires > now() &&
          pending?.id === call.id &&
          pending.state === 'requested' &&
          !!pending.callback_confirmed &&
          deps.tokens.hasActiveStaffSession?.(actor) !== false &&
          (c.owner.kind === 'agent' || deps.tokens.hasActiveStaffSession?.(c.owner.staffId) === false)
        )
      },
      { atomic: true },
    )
    return written.length > 0 && callbackOwned(call.case_id, actor)
  }
  const providerBase = '/api/phone'
  app.use(providerBase + '/*', bodyLimit({ maxSize: 16384 }), async (c, next) => {
    c.header('cache-control', 'no-store')
    await next()
  })
  // A single Vonage application has one Answer URL and one Event URL, even with multiple channels.
  app.on('POST', [providerBase + '/answer', providerBase + '/events'], async (c, next) => {
    const bytes = Buffer.from(await c.req.arrayBuffer())
    const data = await read(c)
    const answer = c.req.path.endsWith('/answer')
    const nativeEndpoint = data.endpoint_type === 'whatsapp'
    if (answer && !nativeEndpoint) return next()
    if (!nativeEndpoint && !incoming) return next()
    if (!incoming || !nativeCalling) return c.body(null, 404)
    const signed = validWebhook(c.req.header('authorization'), bytes, nativeCalling, now())
    if (!nativeEndpoint && config && (!signed || !incoming.legKnown(data.uuid))) return next()
    if (!signed) return c.body(null, 401)
    if (answer) {
      try {
        return c.json(incoming.answer(data))
      } catch {
        deps.logger.error('whatsapp.call_answer_unavailable')
        return c.json([
          talk('Bitte schreib uns im WhatsApp-Chat weiter.', true),
          talk('Please continue in your WhatsApp chat.'),
        ])
      }
    }
    const handled = incoming.event(data)
    if (handled && typeof data.uuid === 'string' && typeof data.status === 'string') {
      if (data.status === 'completed' || failed.has(data.status)) {
        reception?.ended(data.uuid, data.status === 'completed' && data.disconnected_by === 'user')
      }
    }
    if (!handled && (incoming.legKnown(data.uuid) || (nativeEndpoint && data.status === 'completed')))
      deps.logger.warn('whatsapp.call_event_unmatched', { route: 'application' })
    return c.body(null, 204)
  })
  app.post(providerBase + '/whatsapp/:guestLeg/agent/:action', async (c) => {
    if (!nativeCalling || !reception) return c.body(null, 404)
    const raw = Buffer.from(await c.req.arrayBuffer())
    if (!validWebhook(c.req.header('authorization'),raw, nativeCalling, now())) return c.body(null, 401)
    const actions = await reception.control(c.req.param('guestLeg') ?? '', c.req.param('action') ?? '', await read(c))
    return actions ? c.json(actions) : c.body(null, 410)
  })
  app.post(providerBase + '/whatsapp/:guestLeg/connection', async (c) => {
    if (!incoming || !nativeCalling) return c.body(null, 404)
    const bytes = Buffer.from(await c.req.arrayBuffer())
    if (!validWebhook(c.req.header('authorization'), bytes, nativeCalling, now())) return c.body(null, 401)
    if (!incoming.event(await read(c), c.req.param('guestLeg')))
      deps.logger.warn('whatsapp.call_event_unmatched', { route: 'connection' })
    return c.body(null, 204)
  })
  app.use(providerBase + '/*', async (c, next) => {
    if (!config || !db || !transport) return c.body(null, 404)
    if (c.req.method === 'GET' && c.req.path.endsWith('/whisper')) {
      await next()
      return
    }
    if (c.req.method !== 'POST') return c.body(null, 405)
    const raw = await c.req.text()
    if (!validWebhook(c.req.header('authorization'), raw, config, now())) return c.body(null, 401)
    await next()
  })
  async function read(c: { req: { text(): Promise<string> } }): Promise<Record<string, unknown>> {
    try {
      const value = JSON.parse(await c.req.text())
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    } catch {
      return {}
    }
  }
  app.post(providerBase + '/answer', async (c) => {
    const p = phoneLeg.safeParse(await read(c))
    if (!p.success || phoneDigits(p.data.to) !== config!.number || !phoneDigits(p.data.from))
      return c.json(stop)
    return c.json([
      talk(
        'Welcome to Arbio. Please enter the seven digit case code from WhatsApp. Bitte geben Sie den siebenstelligen Fallcode aus WhatsApp ein.',
      ),
      input(config!.origin + providerBase + '/identify', 7),
    ])
  })
  app.post(providerBase + '/identify', async (c) => {
    const p = keys.safeParse(await read(c))
    if (!p.success || phoneDigits(p.data.to) !== config!.number) return c.json(stop)
    const sender = phoneDigits(p.data.from)
    if (!sender || !deps.rateLimiter.take('phone-identify/' + guestId(sender)).ok) return c.json(stop)
    const matches = db!
      .prepare(
        "SELECT * FROM phone_calls WHERE callback=0 AND sender=? AND expires>? AND (guest_leg IS NULL OR guest_leg=?) AND state IN ('requested','waiting')",
      )
      .all(guestId(sender), now(), p.data.uuid)
      .map((r) => cast(r)!)
      .filter((call) => safeEqual(pin(call, 'guest'), p.data.dtmf.digits) && validCase(call))
    if (matches.length !== 1) return c.json(stop)
    const call = matches[0],
      de = validCase(call)!.language.startsWith('de')
    db!
      .prepare(
        "UPDATE phone_calls SET guest_leg=?,convo=?,state='waiting' WHERE id=? AND (guest_leg IS NULL OR guest_leg=?)",
      )
      .run(p.data.uuid, p.data.conversation_uuid, call.id, p.data.uuid)
    return c.json(consentPrompt(call, de))
  })
  function consentPrompt(call: Call, de: boolean) {
    return [
      talk(
        de
          ? 'Für die Aufzeichnung und Transkription zum Erstellen vereinbarter Aufträge drücken Sie eins. Für ein Gespräch ohne Aufzeichnung drücken Sie zwei.'
          : 'Press one to allow recording and transcription so the assistant can file agreed work. Press two to speak without recording.',
        de,
      ),
      input(url(call, 'consent'), 1),
    ]
  }
  function guestNcco(call: Call) {
    const cs = validCase(call)
    if (!cs || call.expires <= now() || call.guest_consent === null) return stop
    const de = cs.language.startsWith('de')
    if (!call.staff_id || deps.tokens.hasActiveStaffSession?.(call.staff_id) === false)
      return [
        talk(
          de
            ? 'Wir warten auf das Serviceteam. Sie können auflegen und uns auf WhatsApp weiterschreiben.'
            : 'Please hold for the service team. You can also hang up and continue on WhatsApp.',
          de,
        ),
        input(url(call, 'wait'), 1, 7),
      ]
    if (!['waiting', 'ringing'].includes(call.state)) return stop
    db!.prepare("UPDATE phone_calls SET state='ringing' WHERE id=? AND state='waiting'").run(call.id)
    const recording = call.guest_consent === 1 && call.staff_consent === 1
    const called = recording
      ? de
        ? 'Das Gespräch wird für die vereinbarten Aufträge aufgezeichnet.'
        : 'This call will be recorded for the agreed follow-up.'
      : de
        ? 'Das Gespräch wird ohne Aufzeichnung verbunden.'
        : 'This call will be connected without recording.'
    return [
      talk(called, de),
      ...(recording
        ? [
            {
              action: 'record',
              split: 'conversation',
              channels: 2,
              beepStart: true,
              eventUrl: [url(call, 'recording')],
              transcription: {
                language: de ? 'de-DE' : 'en-US',
                eventUrl: [url(call, 'transcript')],
                eventMethod: 'POST',
              },
            },
          ]
        : []),
      {
        action: 'connect',
        from: config!.number,
        timeout: 45,
        limit: 3600,
        machineDetection: 'hangup',
        eventUrl: [url(call, 'connection')],
        eventMethod: 'POST',
        endpoint: [
          {
            type: 'phone',
            number: config!.desk,
            ...(config!.extension ? { dtmfAnswer: 'pp' + config!.extension } : {}),
            onAnswer: {
              url: url(call, 'whisper') + '?grant=' + mac('whisper', call.id).toString('base64url'),
            },
          },
        ],
      },
      talk(
        de
          ? 'Das Telefonat ist beendet. Ihr WhatsApp-Fall bleibt erreichbar.'
          : 'Your call has ended. You can continue in the same WhatsApp conversation.',
        de,
      ),
    ]
  }
  for (const route of ['consent', 'wait'] as const)
    app.post(providerBase + '/:call/' + route, async (c) => {
      const p = keys.safeParse(await read(c)),
        s = row(c.req.param('call')!)
      if (
        !p.success ||
        !s ||
        !validCase(s) ||
        s.guest_leg !== p.data.uuid ||
        s.convo !== p.data.conversation_uuid ||
        !matchesGuestLeg(s, p.data) ||
        (s.callback && (!s.staff_id || !callbackOwned(s.case_id, s.staff_id))) ||
        !['waiting', 'ringing'].includes(s.state)
      )
        return c.json(stop)
      if (route === 'consent') {
        if (!['1', '2'].includes(p.data.dtmf.digits)) return c.json(stop)
        const consent = Number(p.data.dtmf.digits === '1')
        if (s.guest_consent !== null && s.guest_consent !== consent) return c.json(stop)
        db!
          .prepare('UPDATE phone_calls SET guest_consent=? WHERE id=? AND guest_consent IS NULL')
          .run(consent, s.id)
      }
      return c.json(guestNcco(row(s.id)!))
    })
  app.get(providerBase + '/:call/whisper', (c) => {
    const call = row(c.req.param('call')!),
      grant = c.req.query('grant') ?? ''
    if (
      !call ||
      call.state !== 'ringing' ||
      (call.callback &&
        (!validCase(call) || !call.staff_id || !callbackOwned(call.case_id, call.staff_id))) ||
      !safeEqual(mac('whisper', call.id).toString('base64url'), grant)
    )
      return c.body(null, 403)
    const de = !!validCase(call)?.language.startsWith('de')
    const message = de
      ? 'Arbio-Serviceanruf. Geben Sie den siebenstelligen Teamcode aus dem Fall ein.'
      : 'Arbio service call. Enter the seven digit staff code from this case.'
    return c.json([talk(message, de), input(url(call, 'desk-pin'), 7)])
  })
  app.post(providerBase + '/:call/desk-pin', async (c) => {
    const p = keys.safeParse(await read(c)),
      s = row(c.req.param('call')!)
    if (
      !s ||
      !p.success ||
      !validCase(s) ||
      !s.staff_id ||
      (s.callback && !callbackOwned(s.case_id, s.staff_id)) ||
      !['ringing', 'connected'].includes(s.state) ||
      p.data.uuid === s.guest_leg ||
      phoneDigits(p.data.to) !== config!.desk ||
      phoneDigits(p.data.from) !== config!.number ||
      (!!s.desk_leg && s.desk_leg !== p.data.uuid)
    )
      return c.json(stop)
    if (
      (!s.desk_verified && deps.tokens.hasActiveStaffSession?.(s.staff_id) === false) ||
      !safeEqual(pin(s, 'staff'), p.data.dtmf.digits)
    ) {
      await transport!.hangup(p.data.uuid)
      db!.prepare("UPDATE phone_calls SET state='failed' WHERE id=? AND desk_verified=0").run(s.id)
      return c.json(stop)
    }
    db!
      .prepare(
        "UPDATE phone_calls SET desk_leg=?,desk_verified=1,state='connected' WHERE id=? AND (desk_leg IS NULL OR desk_leg=?)",
      )
      .run(p.data.uuid, s.id, p.data.uuid)
    const de = validCase(s)!.language.startsWith('de')
    return c.json([
      talk(
        s.guest_consent === 1 && s.staff_consent === 1
          ? de
            ? 'Aufzeichnung aktiv. Sie werden verbunden.'
            : 'Recording enabled. Connecting your call.'
          : de
            ? 'Ohne Aufzeichnung. Sie werden verbunden.'
            : 'Connecting without recording.',
        de,
      ),
    ])
  })
  function matchesGuestLeg(call: Call, p: { from: string; to: string }) {
    const sender = phoneDigits(call.callback ? p.to : p.from)
    return (
      !!sender &&
      phoneDigits(call.callback ? p.from : p.to) === config!.number &&
      guestId(sender) === call.sender
    )
  }
  function callbackLeg(call: Call | undefined, p: z.infer<typeof phoneLeg>) {
    return (
      call &&
      call.callback &&
      call.callback_requested_at !== null &&
      call.staff_id &&
      callbackOwned(call.case_id, call.staff_id) &&
      !!validCase(call) &&
      call.expires > now() &&
      (!call.guest_leg || call.guest_leg === p.uuid) &&
      (!call.convo || call.convo === p.conversation_uuid) &&
      matchesGuestLeg(call, p)
    )
  }
  app.post(providerBase + '/:call/callback-answer', async (c) => {
    const s = row(c.req.param('call')!),
      p = phoneLeg.safeParse(await read(c))
    if (
      !s ||
      !p.success ||
      !callbackLeg(s, p.data) ||
      !['dialing_guest', 'callback_uncertain', 'guest_pin'].includes(s.state)
    )
      return c.json(stop)
    db!
      .prepare("UPDATE phone_calls SET guest_leg=?,convo=?,state='guest_pin' WHERE id=?")
      .run(p.data.uuid, p.data.conversation_uuid, s.id)
    const de = !!validCase(s)?.language.startsWith('de')
    return c.json([
      talk(
        de
          ? 'Hier ist dein angefragter Rückruf von Arbio. Bitte gib den siebenstelligen Fallcode aus WhatsApp ein.'
          : 'This is your requested callback from Arbio. Please enter the seven-digit case code from WhatsApp.',
        de,
      ),
      input(url(s, 'callback-pin'), 7),
    ])
  })
  app.post(providerBase + '/:call/callback-pin', async (c) => {
    const s = row(c.req.param('call')!),
      p = keys.safeParse(await read(c))
    if (
      !s ||
      !p.success ||
      !callbackLeg(s, p.data) ||
      s.guest_leg !== p.data.uuid ||
      s.convo !== p.data.conversation_uuid ||
      !['guest_pin', 'waiting'].includes(s.state) ||
      !safeEqual(pin(s, 'guest'), p.data.dtmf.digits)
    )
      return c.json(stop)
    db!.prepare("UPDATE phone_calls SET state='waiting' WHERE id=? AND state='guest_pin'").run(s.id)
    return c.json(consentPrompt(s, !!validCase(s)?.language.startsWith('de')))
  })
  app.post(providerBase + '/:call/callback-event', async (c) => {
    const s = row(c.req.param('call')!),
      p = phoneLeg.extend({ status: z.string() }).safeParse(await read(c))
    if (
      !s ||
      !p.success ||
      !s.callback ||
      !matchesGuestLeg(s, p.data) ||
      s.callback_requested_at === null ||
      (s.guest_leg && s.guest_leg !== p.data.uuid) ||
      (s.convo && s.convo !== p.data.conversation_uuid) ||
      !['dialing_guest', 'callback_uncertain', 'guest_pin', 'waiting', 'ringing', 'connected'].includes(
        s.state,
      )
    )
      return c.body(null, 204)
    let state = s.state
    if (p.data.status === 'completed' || failed.has(p.data.status))
      state = !s.desk_verified
        ? 'guest_unavailable'
        : s.guest_consent === 1 && s.staff_consent === 1
          ? 'awaiting_transcript'
          : 'unrecorded'
    else if (!['started', 'ringing', 'answered'].includes(p.data.status)) return c.body(null, 204)
    else if (state === 'callback_uncertain') state = 'dialing_guest'
    db!
      .prepare(
        'UPDATE phone_calls SET state=?,guest_leg=?,convo=?,recording_time=CASE WHEN ? THEN ? ELSE recording_time END WHERE id=?',
      )
      .run(state, p.data.uuid, p.data.conversation_uuid, Number(state === 'awaiting_transcript'), now(), s.id)
    return c.body(null, 204)
  })
  app.post(providerBase + '/:call/connection', async (c) => {
    const s = row(c.req.param('call')!),
      p = await read(c)
    if (
      !s ||
      typeof p.uuid !== 'string' ||
      !legId.safeParse(p.uuid).success ||
      p.conversation_uuid !== s.convo ||
      p.uuid === s.guest_leg ||
      (s.desk_leg && p.uuid !== s.desk_leg) ||
      (p.to && phoneDigits(String(p.to)) !== config!.desk) ||
      terminal.has(s.state)
    )
      return c.body(null, 204)
    if (['started', 'ringing', 'answered'].includes(String(p.status)))
      db!.prepare('UPDATE phone_calls SET desk_leg=? WHERE id=? AND desk_leg IS NULL').run(p.uuid, s.id)
    if (failed.has(String(p.status)) && !s.desk_verified)
      db!.prepare("UPDATE phone_calls SET state='no_answer' WHERE id=?").run(s.id)
    if (p.status === 'completed' && ['ringing', 'connected'].includes(s.state))
      db!
        .prepare('UPDATE phone_calls SET state=?,recording_time=? WHERE id=?')
        .run(
          !s.desk_verified
            ? 'no_answer'
            : s.staff_consent && s.guest_consent
              ? 'awaiting_transcript'
              : 'unrecorded',
          now(),
          s.id,
        )
    return c.body(null, 204)
  })
  app.post(providerBase + '/events', async (c) => {
    const p = await read(c)
    if (p.status === 'completed' && typeof p.uuid === 'string' && typeof p.conversation_uuid === 'string') {
      db!
        .prepare(
          "UPDATE phone_calls SET state=CASE WHEN desk_verified=0 THEN 'no_answer' WHEN guest_consent=1 AND staff_consent=1 THEN 'awaiting_transcript' ELSE 'unrecorded' END,recording_time=? WHERE guest_leg=? AND convo=? AND state IN ('waiting','ringing','connected')",
        )
        .run(now(), p.uuid, p.conversation_uuid)
    }
    return c.body(null, 204)
  })
  for (const endpoint of ['recording', 'transcript'] as const)
    app.post(providerBase + '/:call/' + endpoint, async (c) => {
      const s = row(c.req.param('call')!),
        p = await read(c)
      if (
        !s ||
        s.convo !== p.conversation_uuid ||
        !s.staff_id ||
        !s.desk_verified ||
        s.staff_consent !== 1 ||
        s.guest_consent !== 1 ||
        !legId.safeParse(p.recording_uuid).success ||
        (s.record_id && s.record_id !== p.recording_uuid)
      )
        return c.body(null, 404)
      if (terminal.has(s.state)) return c.body(null, 204)
      db!
        .prepare('UPDATE phone_calls SET record_id=? WHERE id=? AND record_id IS NULL')
        .run(String(p.recording_uuid), s.id)
      if (endpoint === 'recording') return c.body(null, 204)
      if (p.status === 'failed') {
        await filePhoneAgreements(deps, s.case_id, s.staff_id, s.id, null)
        db!.prepare("UPDATE phone_calls SET state='review',file=NULL WHERE id=?").run(s.id)
        return c.body(null, 204)
      }
      const link = fileUrl(p.transcription_url)
      if (!link || p.status !== 'transcribed') return c.body(null, 400)
      db!
        .prepare("UPDATE phone_calls SET state='processing',file=? WHERE id=? AND (file IS NULL OR file=?)")
        .run(link, s.id, link)
      await sync()
      return row(s.id)?.state === 'processing' ? c.body(null, 503) : c.body(null, 204)
    })
  return {
    app,
    agentRooms,
    nativeReception: reception,
    cloudCaseBusy: (id: CaseId) => pendingPhone(id) || agentRooms.reserved(id) || reception?.busy(id) === true || !browser.canStartBridge(id),
    revokeCloudNotes: (ref: string) => browser.setGuestConsent(ref,false),
    startCloudHuman: (input: Omit<Parameters<typeof startNativeHuman>[0], 'browser'>) => startNativeHuman({...input, browser}),
    ticketFiling,
    callsWaiting,
    isNativeBridge: (id: CaseId) => browser.isNativeBridge(id) || browser.hasVideo(id, true) || agentRooms.reserved(id) || reception?.busy(id) === true || cloudBridge?.busy(id) === true,
    openVideoAudio: {
      available: (id: CaseId) => browser.videoAvailable(id) && !pendingPhone(id),
      selection: audioSelection,
      open: (id: CaseId, ref: string, selection: string | null, authorized: () => boolean) =>
        browser.openVideo(id, ref, () => authorized() && !pendingPhone(id) &&
          (browser.isVideoRoom(id, ref) || audioSelection(id) === selection)),
    },
    invite,
    callbackControl,
    currentCallbackNotice,
    pendingCallback,
    sync,
    async close() {
      if (timer) clearInterval(timer)
      await processing
      await reception?.close()
      agentRooms.close()
      await browser.close()
      db?.close()
    },
  }
}

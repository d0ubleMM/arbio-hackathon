import { createHmac } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { CaseState } from '@core/contracts'
import { phoneDigits } from '../../adapters/vonage/phone'
import { legId, type NativeWhatsAppCallingConfig } from './provider'

const identity = z.object({
  uuid: legId,
  conversation_uuid: z.string().regex(/^CON-(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i),
  endpoint_type: z.string().max(20).optional(),
  direction: z.enum(['inbound', 'outbound']).optional(),
  from: z.string().max(250).optional(),
  to: z.string().max(250).optional(),
  to_user: z.string().max(250).optional(),
})
const eventPayload = identity.extend({ status: z.string().max(32), timestamp: z.string().max(40).optional() })
const closed = new Set(['busy', 'cancelled', 'unanswered', 'rejected', 'failed', 'timeout', 'completed'])
const ringTimeout = 120_000
const maxCallAge = 3 * 3600_000
const retention = 30 * 86400_000
type Incoming = z.infer<typeof identity>
type BoundCase = Pick<CaseState, 'channel' | 'status' | 'id' | 'language' | 'openedAt'>
type Call = {
  guest_leg: string
  desk_leg: string | null
  conversation: string
  caller: string
  case_id: string | null
  staff_endpoint: string
  started: number
  updated: number
  answered: number | null
  finished: number | null
}
function capture<T>(db: DatabaseSync, apply: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = apply()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Receives raw provider fields only after the HTTP boundary authenticates the Voice application's signed POST. */
export function createWhatsAppIncoming({
  db,
  config,
  resolveCase,
  now,
}: {
  db: DatabaseSync
  config: NativeWhatsAppCallingConfig
  resolveCase: (phone: string) => BoundCase | undefined
  now: () => number
}) {
  db.exec(`CREATE TABLE IF NOT EXISTS whatsapp_voice_incoming(
    guest_leg TEXT PRIMARY KEY, conversation TEXT NOT NULL UNIQUE, desk_leg TEXT UNIQUE,
    caller TEXT NOT NULL, case_id TEXT, staff_endpoint TEXT NOT NULL, started INTEGER NOT NULL,
    updated INTEGER NOT NULL, answered INTEGER, finished INTEGER);
    CREATE INDEX IF NOT EXISTS whatsapp_voice_case ON whatsapp_voice_incoming(case_id,started);`)
  const route = config.endpoint
  const destination = route.type === 'app' ? route.user : route.uri
  // A SIP event may name the same desk without the optional transport parameters from its NCCO.
  const deskAddress = route.type === 'sip' ? destination.split(';')[0] : destination
  const matchesDestination = (value: string | undefined) => value === destination || value === deskAddress
  const opaque = (role: string, value: string) =>
    createHmac('sha256', config.signature)
      .update(role + '/' + value)
      .digest('hex')
  const destinationId = opaque(route.type, destination)
  const generic = [
    {
      action: 'talk',
      text: 'Please continue in your WhatsApp chat. Bitte schreiben Sie uns im WhatsApp-Chat.',
    },
  ]
  const byLeg = (id: string) =>
    db.prepare('SELECT * FROM whatsapp_voice_incoming WHERE guest_leg=? OR desk_leg=?').get(id, id) as
      | Call
      | undefined
  const byConversation = (id: string) =>
    db.prepare('SELECT * FROM whatsapp_voice_incoming WHERE conversation=?').get(id) as Call | undefined
  let sweptAt = -Infinity
  function maintenance() {
    const at = now()
    if (at >= sweptAt && at - sweptAt < 30_000) return
    db.prepare(
      'UPDATE whatsapp_voice_incoming SET finished=started+?,updated=? WHERE finished IS NULL AND answered IS NULL AND started<=?',
    ).run(ringTimeout, at, at - ringTimeout)
    db.prepare(
      'UPDATE whatsapp_voice_incoming SET finished=answered+?,updated=? WHERE finished IS NULL AND answered IS NOT NULL AND answered<=?',
    ).run(maxCallAge, at, at - maxCallAge)
    db.prepare('DELETE FROM whatsapp_voice_incoming WHERE finished IS NOT NULL AND updated<?').run(at - retention)
    sweptAt = at
  }
  function caller(p: Incoming) {
    if (
      p.endpoint_type !== 'whatsapp' ||
      (p.direction && p.direction !== 'inbound') ||
      !p.from ||
      !p.to ||
      phoneDigits(p.to) !== config.number
    )
      return
    const from = phoneDigits(p.from)
    return from && from !== config.number ? from : undefined
  }
  function currentCase(from: string) {
    const cs = resolveCase(from)
    return cs?.channel === 'whatsapp' && cs.status !== 'resolved' ? cs : undefined
  }
  function add(p: Incoming, from: string, caseId: string | null, finished: boolean, started = now()) {
    const at = now()
    db.prepare(
      `INSERT INTO whatsapp_voice_incoming(guest_leg,conversation,caller,case_id,staff_endpoint,started,updated,finished)
      VALUES(?,?,?,?,?,?,?,?)`,
    ).run(
      p.uuid,
      p.conversation_uuid,
      opaque('caller', from),
      caseId,
      destinationId,
      started,
      at,
      finished ? started : null,
    )
  }
  function answer(body: unknown) {
    const parsed = identity.safeParse(body)
    if (!parsed.success) return generic
    const p = parsed.data,
      from = caller(p)
    if (!from) return generic
    maintenance()
    return capture(db, () => {
      const cs = currentCase(from),
        same = byLeg(p.uuid)
      if (same) {
        if (
          same.guest_leg !== p.uuid ||
          same.conversation !== p.conversation_uuid ||
          same.caller !== opaque('caller', from) ||
          same.staff_endpoint !== destinationId ||
          same.finished !== null ||
          same.desk_leg
        )
          return generic
        if (!cs || same.case_id !== cs.id) {
          db.prepare('UPDATE whatsapp_voice_incoming SET finished=?,updated=? WHERE guest_leg=?').run(
            now(),
            now(),
            same.guest_leg,
          )
          return generic
        }
      } else {
        if (byConversation(p.conversation_uuid)) return generic
        const active =
          cs &&
          db.prepare('SELECT 1 FROM whatsapp_voice_incoming WHERE case_id=? AND finished IS NULL').get(cs.id)
        if (!cs || active) {
          add(p, from, null, true)
          return generic
        }
        add(p, from, cs.id, false)
      }
      const de = cs!.language.startsWith('de')
      return [
        {
          action: 'talk',
          text: de
            ? 'Wir verbinden dich mit dem Arbio-Serviceteam.'
            : 'Connecting you to the Arbio service team.',
          language: de ? 'de-DE' : 'en-US',
        },
        {
          action: 'connect',
          from: config.number,
          endpoint: [
            route.type === 'app' ? { type: 'app', user: route.user } : { type: 'sip', uri: route.uri },
          ],
          timeout: 45,
          eventMethod: 'POST',
          eventUrl: [config.origin + '/api/phone/whatsapp/' + p.uuid + '/connection'],
        },
        {
          action: 'talk',
          text: de
            ? 'Du kannst uns im selben WhatsApp-Chat weiterschreiben.'
            : 'You can continue messaging us in the same WhatsApp chat.',
          language: de ? 'de-DE' : 'en-US',
        },
      ]
    })
  }
  function event(body: unknown, guestLeg?: string) {
    const parsed = eventPayload.safeParse(body)
    if (!parsed.success) return false
    const p = parsed.data
    maintenance()
    return capture(db, () => {
      const known = byLeg(p.uuid)
      const call = guestLeg !== undefined ? byLeg(guestLeg) : known
      if (!call) {
        const from = caller(p)
        if (guestLeg !== undefined || !from || !closed.has(p.status) || byConversation(p.conversation_uuid))
          return false
        // An end event can precede delivery of the Answer webhook. Preserve it across retries and restarts.
        const providerAt = p.timestamp ? Date.parse(p.timestamp) : NaN
        const cs = currentCase(from)
        const started = Number.isFinite(providerAt) ? Math.min(providerAt, now()) : now()
        // Only attribute a call that predates our Answer webhook to a case known to have already existed.
        // The leg remains closed if the provider omits the timestamp or the sender has since opened another case.
        const caseId = cs && Number.isFinite(providerAt) && Date.parse(cs.openedAt) <= started ? cs.id : null
        add(p, from, caseId, true, started)
        return true
      }
      if (call.conversation !== p.conversation_uuid || (known && known.guest_leg !== call.guest_leg))
        return false
      const desk = p.uuid !== call.guest_leg
      if (guestLeg !== undefined && (call.guest_leg !== guestLeg || !desk)) return false
      if (desk) {
        if (
          !call.case_id ||
          call.staff_endpoint !== destinationId ||
          (call.desk_leg && call.desk_leg !== p.uuid) ||
          (p.direction && p.direction !== 'outbound') ||
          (p.endpoint_type && p.endpoint_type !== route.type) ||
          (p.from && phoneDigits(p.from) !== config.number) ||
          (p.to && !matchesDestination(p.to)) ||
          (p.to_user && !matchesDestination(p.to_user))
        )
          return false
        // The application-wide webhook can report a known desk leg. A new one requires its scoped connect callback and exact endpoint.
        if (
          !call.desk_leg &&
          (guestLeg === undefined || (!matchesDestination(p.to) && !matchesDestination(p.to_user)))
        )
          return false
      } else if (
        (p.direction && p.direction !== 'inbound') ||
        (p.endpoint_type && p.endpoint_type !== 'whatsapp') ||
        (p.to && phoneDigits(p.to) !== config.number) ||
        (p.from && opaque('caller', phoneDigits(p.from) ?? '') !== call.caller)
      )
        return false
      if (!closed.has(p.status) && !['started', 'ringing', 'answered'].includes(p.status)) return true
      const at = now()
      const providerAt = p.timestamp ? Date.parse(p.timestamp) : NaN
      const when = Number.isFinite(providerAt) ? Math.min(providerAt, at) : at
      if (desk && !call.desk_leg)
        db.prepare('UPDATE whatsapp_voice_incoming SET desk_leg=? WHERE guest_leg=?').run(
          p.uuid,
          call.guest_leg,
        )
      if (
        desk &&
        p.status === 'answered' &&
        call.answered === null &&
        (call.finished === null || (Number.isFinite(providerAt) && when <= call.finished))
      ) {
        db.prepare('UPDATE whatsapp_voice_incoming SET answered=?,updated=? WHERE guest_leg=?').run(
          when,
          at,
          call.guest_leg,
        )
      } else if (closed.has(p.status) && call.finished === null) {
        db.prepare('UPDATE whatsapp_voice_incoming SET finished=?,updated=? WHERE guest_leg=?').run(
          when,
          at,
          call.guest_leg,
        )
      }
      return true
    })
  }
  function status(caseId: string) {
    maintenance()
    const call = db
      .prepare(
        'SELECT * FROM whatsapp_voice_incoming WHERE case_id=? ORDER BY (finished IS NULL) DESC, started DESC,rowid DESC LIMIT 1',
      )
      .get(caseId) as Call | undefined
    if (!call) return
    const state =
      call.finished !== null
        ? call.answered !== null
          ? 'ended'
          : 'missed'
        : call.answered !== null
          ? 'connected'
          : 'ringing'
    return {
      state,
      startedAt: new Date(call.started).toISOString(),
      updatedAt: new Date(call.updated).toISOString(),
    } as const
  }
  return {
    answer,
    event,
    status,
    maintenance,
    legKnown: (id: unknown) => typeof id === 'string' && !!byLeg(id),
  }
}

import { createHmac } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { CaseId, CaseState } from '@core/contracts'
import type { NativeCaller } from './native-reception'
import { phoneDigits } from '../../adapters/vonage/phone'
import { legId, type NativeWhatsAppCallingConfig } from './provider'

const identity = z.object({
  uuid: legId,
  conversation_uuid: z.string().regex(/^CON-(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i),
  endpoint_type: z.string().max(20).nullish(),
  direction: z.enum(['inbound', 'outbound']).nullish(),
  from: z.string().max(512).nullish(),
  to: z.string().max(512).nullish(),
  to_user: z.string().max(512).nullish(),
})
const eventPayload = identity.extend({ status: z.string().max(32), timestamp: z.string().max(40).nullish() })
const closed = new Set(['busy', 'cancelled', 'unanswered', 'rejected', 'failed', 'timeout', 'completed'])
const ringingSeconds = 45
const maxCallSeconds = 7200
const callbackGraceMs = 60_000
const ringTimeout = ringingSeconds * 1000 + callbackGraceMs
const maxCallAge = maxCallSeconds * 1000 + callbackGraceMs
const rejectedRetention = 15 * 60_000
const retention = 30 * 86400_000
type Incoming = z.infer<typeof identity>
type BoundCase = Pick<CaseState, 'channel' | 'status' | 'id' | 'language' | 'openedAt'>
type Call = {
  guest_leg: string
  desk_leg: string | null
  conversation: string
  caller: string
  case_id: CaseId | null
  reviewed: number
  staff_endpoint: string
  agent_flow: number
  started: number
  updated: number
  answered: number | null
  finished: number | null
}
function sipAddress(value: string) {
  const [address, ...rawParameters] = value.split(';')
  const parts = /^(?:sip:)?([a-z0-9_.-]+)@([a-z0-9.-]+|\[[a-f0-9:]+\])(?::(\d{1,5}))?$/i.exec(address)
  if (!parts) return
  const params = new Map<string, string>()
  for (const parameter of rawParameters) {
    const pair = /^(transport)=(udp|tcp|tls)$|^(media)=(srtp)$/i.exec(parameter)
    if (!pair) return
    const key = (pair[1] || pair[3]).toLowerCase(),
      val = (pair[2] || pair[4]).toLowerCase()
    if (params.has(key)) return
    params.set(key, val)
  }
  return {
    user: parts[1],
    host: parts[2].toLowerCase(),
    port: parts[3] ? Number(parts[3]) : undefined,
    params,
  }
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
  resolveSender,
  agentOffer,
  agentBusy,
  now,
}: {
  db: DatabaseSync
  config: NativeWhatsAppCallingConfig
  resolveCase: (phone: string) => BoundCase | undefined
  resolveSender?: (id: CaseId) => string | undefined
  agentBusy?: (id:CaseId)=>boolean
  agentOffer?: (caller: NativeCaller, retry: boolean) => Record<string, unknown>[] | undefined
  now: () => number
}) {
  db.exec(`CREATE TABLE IF NOT EXISTS whatsapp_voice_incoming(
    guest_leg TEXT PRIMARY KEY, conversation TEXT NOT NULL UNIQUE, desk_leg TEXT UNIQUE,
    caller TEXT NOT NULL, case_id TEXT, staff_endpoint TEXT NOT NULL, started INTEGER NOT NULL,
    updated INTEGER NOT NULL, answered INTEGER, finished INTEGER);
    CREATE INDEX IF NOT EXISTS whatsapp_voice_case ON whatsapp_voice_incoming(case_id,started);`)
  if (
    !db
      .prepare('PRAGMA table_info(whatsapp_voice_incoming)')
      .all()
      .some((c) => c.name === 'reviewed')
  )
    db.exec('ALTER TABLE whatsapp_voice_incoming ADD COLUMN reviewed INTEGER NOT NULL DEFAULT 0')
  if (!db.prepare('PRAGMA table_info(whatsapp_voice_incoming)').all().some(c => c.name === 'agent_flow'))
    db.exec('ALTER TABLE whatsapp_voice_incoming ADD COLUMN agent_flow INTEGER NOT NULL DEFAULT 0')
  db.exec(`CREATE INDEX IF NOT EXISTS whatsapp_voice_unreviewed ON whatsapp_voice_incoming(finished)
    WHERE reviewed=0 AND case_id IS NOT NULL AND answered IS NULL AND finished IS NOT NULL`)
  const route = config.endpoint
  const destination = route.type === 'app' ? route.user : route.uri
  const configuredSip = route.type === 'sip' ? sipAddress(route.uri) : undefined
  function matchesDestination(value: string | null | undefined) {
    if (!value) return false
    if (route.type === 'app') return value === route.user
    const reported = sipAddress(value)
    if (
      !configuredSip ||
      !reported ||
      reported.user !== configuredSip.user ||
      reported.host !== configuredSip.host
    )
      return false
    const transport = configuredSip.params.get('transport') ?? 'udp'
    const defaultPort = transport === 'tls' ? 5061 : 5060
    if ((reported.port ?? defaultPort) !== (configuredSip.port ?? defaultPort)) return false
    for (const [key, val] of reported.params) {
      if (val !== (key === 'transport' ? transport : configuredSip.params.get(key))) return false
    }
    return true
  }
  const opaque = (role: string, value: string) =>
    createHmac('sha256', config.signature)
      .update(role + '/' + value)
      .digest('hex')
  const destinationId = opaque(route.type, destination)
  const generic = [
    { action: 'talk', text: 'Schreib uns bitte in deinem WhatsApp-Chat.', language: 'de-DE' },
    { action: 'talk', text: 'Please continue in your WhatsApp chat.', language: 'en-US' },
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
    db.prepare(
      'DELETE FROM whatsapp_voice_incoming WHERE finished IS NOT NULL AND updated<? AND case_id IS NOT NULL',
    ).run(at - retention)
    db.prepare(
      'DELETE FROM whatsapp_voice_incoming WHERE finished IS NOT NULL AND updated<? AND case_id IS NULL',
    ).run(at - rejectedRetention)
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
        if (latest(cs.id)?.guest_leg !== same.guest_leg) return generic
      } else {
        if (byConversation(p.conversation_uuid)) return generic
        if (!cs || agentBusy?.(cs.id)) {
          add(p, from, null, true)
          return generic
        }
        add(p, from, cs.id, false)
      }
      if ((!same || same.agent_flow) && agentOffer && cs && resolveSender && phoneDigits(resolveSender(cs.id) ?? '') === from) {
        const caseId = cs.id
        const bound: NativeCaller = {
          caseId, guestLeg: p.uuid, conversation: p.conversation_uuid, sender: from, language: cs.language,
          permitted(finishing = false) {
            const row = latest(caseId)
            return !!row && row.guest_leg === p.uuid && row.conversation === p.conversation_uuid &&
              (row.finished === null || (finishing && row.finished >= now() - callbackGraceMs)) &&
              currentCase(from)?.id === caseId && phoneDigits(resolveSender(caseId) ?? '') === from
          },
          answered() {
            if (this.permitted()) db.prepare(
              'UPDATE whatsapp_voice_incoming SET answered=COALESCE(answered,?),updated=? WHERE guest_leg=? AND finished IS NULL',
            ).run(now(),now(),p.uuid)
          },
        }
        const actions = agentOffer(bound, !!same)
        if (actions) {
          if (!same) db.prepare('UPDATE whatsapp_voice_incoming SET agent_flow=1 WHERE guest_leg=?').run(p.uuid)
          return actions
        }
      }
      if (same?.agent_flow || (agentOffer && !same)) {
        // An agent-capable Answer may only proceed on the original case and reservation grant.
        db.prepare('UPDATE whatsapp_voice_incoming SET finished=COALESCE(finished,?),updated=? WHERE guest_leg=?').run(now(),now(),p.uuid)
        return generic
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
          timeout: ringingSeconds,
          limit: maxCallSeconds,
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
  const latest = (caseId: string) =>
    db
      .prepare(
        'SELECT * FROM whatsapp_voice_incoming WHERE case_id=? ORDER BY started DESC,rowid DESC LIMIT 1',
      )
      .get(caseId) as Call | undefined
  function isCurrentMiss(guestLeg: string, caseId: CaseId, phone: string | undefined) {
    const number = phone && phoneDigits(phone)
    const call = latest(caseId)
    return (
      !!number &&
      !!call &&
      call.guest_leg === guestLeg &&
      !call.reviewed &&
      call.answered === null &&
      call.finished !== null &&
      call.caller === opaque('caller', number) &&
      currentCase(number)?.id === caseId
    )
  }
  function missed() {
    maintenance()
    const result: { guestLeg: string; caseId: CaseId }[] = []
    if (!resolveSender) return result
    const candidates = db
      .prepare(
        `SELECT case_id,guest_leg FROM whatsapp_voice_incoming
      WHERE reviewed=0 AND case_id IS NOT NULL AND answered IS NULL AND finished IS NOT NULL
      ORDER BY finished,rowid LIMIT 32`,
      )
      .all()
    for (const row of candidates) {
      const caseId = row.case_id as CaseId,
        guestLeg = String(row.guest_leg)
      if (isCurrentMiss(guestLeg, caseId, resolveSender(caseId))) result.push({ guestLeg, caseId })
      else markReviewed(guestLeg)
    }
    return result
  }
  function markReviewed(guestLeg: string) {
    db.prepare(
      'UPDATE whatsapp_voice_incoming SET reviewed=1 WHERE guest_leg=? AND answered IS NULL AND finished IS NOT NULL',
    ).run(guestLeg)
  }
  function status(caseId: string) {
    maintenance()
    const call = latest(caseId)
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
      ...(call.agent_flow && { agentReception: true as const }),
      startedAt: new Date(call.started).toISOString(),
      updatedAt: new Date(call.updated).toISOString(),
    } as const
  }
  return {
    answer,
    event,
    status,
    maintenance,
    missed,
    isCurrentMiss,
    markReviewed,
    legKnown: (id: unknown) => typeof id === 'string' && !!byLeg(id),
  }
}

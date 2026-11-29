import { z } from 'zod'
import type { ContactCallView } from '@core/contracts'
import { legId } from '../phone-handoff/provider'
import { ContactRequestRejected, type ContactTransport, type NativeContactConfig } from './provider'
import type { CallStore } from './store'

export interface NativeLine {
  config: NativeContactConfig
  transport: ContactTransport
  numbers: ReadonlyMap<string, string>
}
const phone = z
  .string()
  .regex(/^\+?[1-9]\d{6,14}$/)
  .transform((s) => s.replace(/^\+/, ''))
const response = z.object({
  response: z.enum(['accept', 'reject']),
  is_permanent: z.boolean().optional(),
  expiration_timestamp: z.union([z.string().regex(/^\d+$/), z.number().int()]).nullish(),
})
const interactive = z.object({ type: z.literal('call_permission_reply'), call_permission_reply: response })
const message = z.object({
  channel: z.literal('whatsapp'),
  message_uuid: legId,
  from: phone,
  to: phone,
  timestamp: z.iso.datetime({ offset: true }),
  message_type: z.enum(['custom', 'reply', 'interactive']),
  context: z.object({ message_uuid: legId.optional() }).optional(),
  custom: z.object({ interactive }).optional(),
  interactive: interactive.optional(),
  reply: z
    .union([interactive, z.object({ type: z.literal('call_permission_reply'), id: z.string().optional() })])
    .optional(),
})
type Permission = { request: string | null; expires: number; asked: number; seen: number }
export function callPermissions(store: CallStore, line?: NativeLine) {
  const { db } = store
  const key = (target: string) => JSON.stringify([line?.config.applicationId, line?.config.number, target])
  const get = (target: string) =>
    db.prepare('SELECT * FROM permissions WHERE target=?').get(key(target)) as Permission | undefined
  function state(target: string): ContactCallView['nativeContacts'][number]['permission'] {
    const p = get(target)
    if (p && p.expires > Date.now()) return 'granted'
    if (!p || p.asked <= Date.now() - 86400_000) return 'required'
    if (p.seen) return 'declined'
    return p.request ? 'pending' : 'unconfirmed'
  }
  async function ask(target: string) {
    if (!line) return false
    if (state(target) !== 'required') return true
    const now = Date.now()
    const claim = db
      .prepare(
        'INSERT INTO permissions(target,asked) VALUES(?,?) ON CONFLICT(target) DO UPDATE SET asked=excluded.asked,seen=0,expires=0,request=NULL WHERE asked<?',
      )
      .run(key(target), now, now - 86400_000)
    if (!claim.changes) return false
    try {
      const id = await line.transport.permission(target)
      db.prepare('UPDATE permissions SET request=? WHERE target=? AND asked=?').run(id, key(target), now)
      return true
    } catch (error) {
      if (error instanceof ContactRequestRejected)
        db.prepare('DELETE FROM permissions WHERE target=? AND asked=? AND request IS NULL').run(key(target), now)
      throw error
    }
  }
  // Called exclusively after verification of the raw Messages webhook signature.
  function receive(body: unknown): boolean | 'retry' {
    const parsed = message.safeParse(body)
    if (!line || !parsed.success) return false
    const m = parsed.data
    const reply = m.custom?.interactive ?? m.interactive ?? m.reply
    if (!reply || !('call_permission_reply' in reply)) return false
    if (m.to !== line.config.number || ![...line.numbers.values()].includes(m.from)) return true
    const existing = get(m.from)
    if (existing && !existing.request && Date.now() - existing.asked < 60_000) return 'retry'
    const at = Date.parse(m.timestamp)
    if (
      !existing ||
      !existing.request ||
      at < Math.floor(existing.asked / 1000) * 1000 ||
      at > Date.now() + 300_000 ||
      at < existing.seen
    )
      return true
    const value = reply.call_permission_reply
    // A signed revocation always wins. A grant for a different permission request never authorizes a dial.
    if (
      value.response === 'accept' &&
      ((m.context?.message_uuid && m.context.message_uuid !== existing.request) ||
        (at === existing.seen && existing.expires === 0))
    )
      return true
    const expires =
      value.response === 'reject'
        ? 0
        : value.is_permanent
          ? Number.MAX_SAFE_INTEGER
          : Number(value.expiration_timestamp ?? 0) * 1000
    db.prepare('UPDATE permissions SET expires=?,seen=? WHERE target=?').run(
      Number.isSafeInteger(expires) ? expires : 0,
      at,
      key(m.from),
    )
    return true
  }
  return { state, ask, receive }
}

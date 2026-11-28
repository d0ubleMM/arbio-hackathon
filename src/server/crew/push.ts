import type { ContractorId, EventEnvelope, TicketId, TicketStatus, WorldState } from '@core/contracts'
import { ECDH, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { generateVAPIDKeys, sendNotification, type PushSubscription } from 'web-push'
import { z } from 'zod'
import { deliveredEnquiry } from './availability'

const providerUrl = z.string().min(1).max(2048).refine(value => {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.pathname === '/') return false
    const host = url.hostname
    return (host === 'fcm.googleapis.com' && /^\/(fcm\/send|wp)\//.test(url.pathname)) ||
      host === 'updates.push.services.mozilla.com' || host.endsWith('.push.services.mozilla.com') ||
      host.endsWith('.push.apple.com') || host.endsWith('.notify.windows.com')
  } catch { return false }
})

function validKey(value: string, length: number) {
  const bytes = Buffer.from(value,'base64url')
  if (bytes.length !== length || bytes.toString('base64url') !== value) return false
  if (length === 16) return true
  try { return bytes[0] === 4 && ECDH.convertKey(bytes,'prime256v1').length === 65 } catch { return false }
}

export const crewPushSubscription = z.object({
  endpoint:providerUrl,
  keys:z.strictObject({
    p256dh:z.string().length(87).refine(value => validKey(value,65)),
    auth:z.string().length(22).refine(value => validKey(value,16)),
  }),
})
export const crewPushEndpoint = z.strictObject({endpoint:providerUrl})

type Send = (subscription: PushSubscription, payload: string, options: {
  TTL: number; timeout: number; topic: string
  vapidDetails: {publicKey:string;privateKey:string;subject:string}
}) => Promise<unknown>
const ttl = 5 * 60_000

/** The same SQLite connection owns the crew sessions and deletes their devices on logout. */
export function createCrewPush(db: DatabaseSync, subject: string, send: Send = sendNotification, now = Date.now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS subscriptions(endpoint TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS crew_push_session ON subscriptions(session);
    CREATE TABLE IF NOT EXISTS vapid(id INTEGER PRIMARY KEY CHECK(id=1), publicKey TEXT NOT NULL, privateKey TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS crew_push_delivery(
      endpoint TEXT PRIMARY KEY REFERENCES subscriptions(endpoint) ON DELETE CASCADE,
      revision TEXT NOT NULL, expires INTEGER NOT NULL, due INTEGER, lease TEXT, attempts INTEGER NOT NULL DEFAULT 0
    );
  `)
  const selectKeys = db.prepare('SELECT publicKey,privateKey FROM vapid WHERE id=1')
  let keys = selectKeys.get()
  if (!keys) {
    const fresh = generateVAPIDKeys()
    db.prepare('INSERT OR IGNORE INTO vapid VALUES(1,?,?)').run(fresh.publicKey,fresh.privateKey)
    keys = selectKeys.get()!
  }
  const vapidDetails = {publicKey:String(keys.publicKey),privateKey:String(keys.privateKey),subject}
  const bySession = db.prepare('SELECT partner FROM sessions WHERE hash=? AND expiry>?')
  const ownerOf = db.prepare('SELECT s.partner FROM subscriptions d JOIN sessions s ON d.session=s.hash WHERE d.endpoint=? AND s.expiry>?')
  const count = db.prepare('SELECT COUNT(*) AS n FROM subscriptions d JOIN sessions s ON s.hash=d.session WHERE s.partner=? AND s.expiry>?')
  function subscribe(session: string, raw: unknown) {
    const sub = crewPushSubscription.parse(raw)
    db.exec('BEGIN IMMEDIATE')
    try {
      const at = now()
      const owner = bySession.get(session,at), existing = ownerOf.get(sub.endpoint,at)
      if (!owner || (existing && existing.partner !== owner.partner) || (!existing && Number(count.get(owner.partner,at)?.n) >= 12)) {
        db.exec('ROLLBACK')
        return false
      }
      const body = JSON.stringify(sub)
      const previous = db.prepare('SELECT session,body FROM subscriptions WHERE endpoint=?').get(sub.endpoint)
      if (!previous || previous.session !== session || previous.body !== body) {
        // REPLACE removes any pending delivery tied to the old device registration.
        db.prepare('INSERT OR REPLACE INTO subscriptions VALUES(?,?,?)').run(sub.endpoint,session,body)
      }
      db.exec('COMMIT')
      return true
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }

  const due = db.prepare(`SELECT p.endpoint,p.revision,p.attempts,p.expires,d.session,d.body FROM crew_push_delivery p
    JOIN subscriptions d ON d.endpoint=p.endpoint JOIN sessions s ON s.hash=d.session
    WHERE p.due<=? AND p.expires>? AND s.expiry>? ORDER BY p.due LIMIT 8`)
  const claim = db.prepare('UPDATE crew_push_delivery SET lease=?,due=?,attempts=attempts+1 WHERE endpoint=? AND revision=? AND due<=?')
  const finish = db.prepare('UPDATE crew_push_delivery SET due=?,lease=NULL WHERE endpoint=? AND revision=? AND lease=?')
  let inFlight: Promise<void> | undefined
  let flushRequested = false
  async function drain() {
    db.prepare('DELETE FROM crew_push_delivery WHERE expires<=?').run(now())
    for (;;) {
      const at = now(), rows = due.all(at,at,at)
      if (!rows.length) return
      await Promise.all(rows.map(async row => {
        const lease = randomUUID(), endpoint = String(row.endpoint), revision = String(row.revision)
        if (!claim.run(lease, at + 30_000, endpoint, revision, at).changes) return
        let next: number | null = null
        try {
          const sub = crewPushSubscription.parse(JSON.parse(String(row.body)))
          await send(sub,'{}',{TTL:Math.max(1,Math.floor((Number(row.expires)-now())/1000)),timeout:5000,topic:'arbio-crew-jobs',vapidDetails})
        } catch (error) {
          const status = Number(error && typeof error === 'object' && 'statusCode' in error ? error.statusCode : 0)
          if (status === 404 || status === 410 || error instanceof z.ZodError) {
            db.prepare('DELETE FROM subscriptions WHERE endpoint=? AND session=? AND body=?').run(endpoint,row.session,row.body)
          } else {
            next = now() + Math.min(60_000,5000 * 2 ** Math.min(4,Number(row.attempts)))
          }
        }
        finish.run(next,endpoint,revision,lease)
      }))
    }
  }
  function flush(): Promise<void> {
    flushRequested = true
    if (!inFlight) inFlight = Promise.resolve().then(async () => {
      try {
        do {
          flushRequested = false
          await drain()
        } while (flushRequested)
      } finally { inFlight = undefined }
    })
    return inFlight
  }

  return {
    publicKey:vapidDetails.publicKey, subscribe, flush,
    hasDevices() {
      return Boolean(db.prepare('SELECT 1 FROM subscriptions d JOIN sessions s ON s.hash=d.session WHERE s.expiry>? LIMIT 1').get(now()))
    },
    enabled(session:string,endpoint:string) {
      return Boolean(db.prepare('SELECT 1 FROM subscriptions d JOIN sessions s ON s.hash=d.session WHERE d.endpoint=? AND d.session=? AND s.expiry>?').get(endpoint,session,now()))
    },
    unsubscribe(session:string,endpoint:string) {
      db.prepare('DELETE FROM subscriptions WHERE endpoint=? AND session=?').run(endpoint,session)
    },
    notify(recipient:string,revision:string) {
      const at = now()
      // A device needs only the newest generic wake-up; refresh the authorized queue on opening it.
      db.prepare(`INSERT INTO crew_push_delivery(endpoint, revision, expires, due)
        SELECT d.endpoint,?,?,? FROM subscriptions d JOIN sessions s ON s.hash=d.session WHERE s.partner=? AND s.expiry>?
        ON CONFLICT(endpoint) DO UPDATE SET revision=excluded.revision,expires=excluded.expires,due=excluded.due,lease=NULL,attempts=0
        WHERE crew_push_delivery.revision!=excluded.revision`).run(revision,at+ttl,at,recipient,at)
      return flush()
    },
  }
}

/** Wake the current assignee for material changes and the previous one when a job leaves their list. */
export function crewPushRecipients(initial: WorldState, isVisible: (status: TicketStatus) => boolean) {
  const owners = new Map<TicketId,ContractorId>()
  for (const t of Object.values(initial.tickets)) if (t.contractorId && isVisible(t.status) && !t.mergedInto) owners.set(t.id,t.contractorId)
  const relevant = new Set(['ticket.dispatch_requested','ticket.dispatched','ticket.dispatch_failed','ticket.accepted','ticket.declined',
    'ticket.updated','ticket.scheduled','ticket.work_reported','ticket.reminder_sent','ticket.closed','ticket.reopened'])
  return (batch:readonly EventEnvelope[],world:WorldState) => {
    const changed = new Map<TicketId,string>()
    const recipients = new Map<ContractorId,string>()
    for (const {payload:p,id} of batch) {
      if (p.type === 'outbound.delivered') {
        const enquiry = deliveredEnquiry(world,world.effects[p.effectId])
        if (enquiry) recipients.set(enquiry.contractorId,id)
      } else if (p.type === 'ticket.merged') {
        for (const ticket of [p.survivorTicketId,...p.mergedTicketIds]) changed.set(ticket,id)
      } else if ('ticketId' in p && p.ticketId && relevant.has(p.type)) changed.set(p.ticketId,id)
    }
    for (const [id,revision] of changed) {
      const previous = owners.get(id), ticket = world.tickets[id]
      const current = ticket && isVisible(ticket.status) && !ticket.mergedInto ? ticket.contractorId : undefined
      if (previous) recipients.set(previous,revision)
      if (current) {
        recipients.set(current,revision)
        owners.set(id,current)
      } else owners.delete(id)
    }
    return recipients
  }
}

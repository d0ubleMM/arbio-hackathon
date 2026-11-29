import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { asId, type ContactCallView, type HttpDeps, type QuestionId, type WorldState } from '@core/contracts'
import { contactCallTask } from '@core/reconciler/questions'
import { isOpenTicket } from '@core/reconciler/keys'
import { readJson } from '../http/body'
import { dictationDecoder } from '../http/dictation'
import { own, staffGrant } from '../http/guards'
import { conflict, fail } from '../http/respond'
import type { AppEnv } from '../http/types'
import { redactOutside, staysOfCases } from '../engine/io/redact'
import { ContactRequestRejected } from './provider'
import { providerCallbacks } from './callbacks'
import { callPermissions, type NativeLine } from './permission'
import { proposeContactFollowUp, type ReadContact } from './proposal'
import { callStore, liveStates, type CallRow } from './store'

const base = '/api/staff/contact-calls/:q'
const start = z
  .object({
    id: z.uuid(),
    mode: z.enum(['whatsapp', 'speaker']),
    contactId: z.string().min(1).max(128).optional(),
    consent: z.literal(true),
    language: z.enum(['de', 'en']),
  })
  .strict()
export function createContactCalls(deps: HttpDeps, path: string, read: ReadContact, line?: NativeLine) {
  const store = callStore(path),
    { db } = store
  const app = new Hono<AppEnv>()
  const lineKey = line
    ? createHash('sha256')
        .update(JSON.stringify([line.config.applicationId, line.config.number, line.config.endpoint]))
        .digest('hex')
    : null
  const permissions = callPermissions(store, line)
  const decode = dictationDecoder(deps)
  function context(id: string, world: WorldState = deps.engine.world()) {
    const question = own(world.questions, asId<QuestionId>(id))
    const ticket = question && own(world.tickets, question.ticketId)
    const task = ticket && contactCallTask(world, question!, deps.directory, deps.core)
    return question && ticket && task ? { question, ticket, task } : undefined
  }
  function eligible(s: CallRow, world: WorldState = deps.engine.world()) {
    const x = context(s.q, world)
    return (
      !!x &&
      s.ticket === x.ticket.id &&
      x.question.status === 'open' &&
      isOpenTicket(x.ticket) &&
      (!s.party || x.task.contacts.some((p) => p.id === s.party)) &&
      (s.mode !== 'whatsapp' || (!!s.party && lineKey === s.line && line?.numbers.get(s.party) === s.target))
    )
  }
  const pending = new Map<string, Promise<void>>()
  async function prepare(id: string) {
    const s = store.row(id)
    if (!s || s.state !== 'processing' || !s.ended) return
    if (s.approver && s.review) {
      const review: NonNullable<NonNullable<ContactCallView['call']>['review']> = JSON.parse(s.review)
      const answerText = review.evidence.join(' '),
        understoodAs = review.nextStep + ' ' + answerText
      const saved = await deps.engine.submit(
        [
          {
            actor: { kind: 'staff', staffId: s.approver },
            payload: {
              type: 'question.answered',
              questionId: s.q,
              staffId: s.approver,
              via: 'voice',
              answerText,
              understoodAs,
              store: { as: 'none', scope: { level: 'case' } },
            },
          },
        ],
        (world) => eligible(s, world),
      )
      // A retry after the event was committed but before SQLite acknowledged it.
      const prior = context(s.q)?.question.answer
      const applied =
        saved.length ||
        (prior?.via === 'voice' &&
          prior.staffId === s.approver &&
          prior.understoodAs === understoodAs &&
          prior.answerText === answerText)
      store.finish(s.id, applied ? 'accepted' : 'cancelled', Date.now())
      return
    }
    if (!eligible(s)) {
      store.finish(id, 'cancelled', Date.now())
      return
    }
    if (s.mode === 'whatsapp' && (!s.joined || !s.file || !s.capture || s.consent !== 1)) return
    if (s.file === 'failed') {
      store.finish(id, 'no_audio', Date.now())
      return
    }
    const x = context(s.q)!
    const turns = s.mode === 'speaker' ? store.segments(id) : await line!.transport.transcript(s.file!)
    const review = await proposeContactFollowUp(deps, read, x.question, x.ticket, x.task, turns, s.lang)
    if (store.row(id)?.state === 'processing') {
      if (!eligible(s)) store.finish(id, 'cancelled', Date.now())
      else store.finish(id, review ? 'review' : 'no_audio', Date.now(), review)
    }
  }
  function evaluate(id: string) {
    const running = pending.get(id)
    if (running) return running
    const current = store.row(id)
    if (!current || current.retry_at > Date.now()) return Promise.resolve()
    const work = prepare(id)
      .catch(() => {
        const latest = store.row(id)
        if (!latest || latest.state !== 'processing') return
        if (!latest.approver && Date.now() - latest.updated >= 3600_000) {
          deps.logger.warn('contact_calls.follow_up_failed')
          store.finish(id, 'failed', Date.now())
        } else {
          if (!latest.retries) deps.logger.warn('contact_calls.follow_up_retry')
          db.prepare('UPDATE calls SET retries=retries+1,retry_at=? WHERE id=?').run(
            Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(6, latest.retries)),
            id,
          )
        }
      })
      .finally(() => pending.delete(id))
    pending.set(id, work)
    return work
  }
  const deskCode = (s: CallRow) =>
    String(
      createHmac('sha256', deps.config.secrets.app)
        .update(JSON.stringify(['contact-call', s.id, s.owner, s.desk]))
        .digest()
        .readUInt32BE(0) % 1000000,
    ).padStart(6, '0')
  const hooks = providerCallbacks(store, line, eligible, evaluate, deskCode)
  app.route('/', hooks)
  const auth = (c: Context<AppEnv>) => {
    const grant = staffGrant(c, deps, { mutating: c.req.method !== 'GET' })
    if (!grant.ok) return grant.response
    if (!grant.sessionRef) return fail(c, 'unauthorized')
    const x = context(c.req.param('q') ?? '')
    if (!x) return fail(c, 'not_found')
    return { ...x, owner: grant.sessionRef, staffId: grant.staffId }
  }
  function view(q: QuestionId, owner: string): ContactCallView {
    const task = context(q)!.task
    const nativeContacts = task.contacts.flatMap((p) => {
      const number = line?.numbers.get(p.id)
      return number && number !== line?.config.number ? [{ id: p.id, permission: permissions.state(number) }] : []
    })
    const s = store.latest(q)
    const out: ContactCallView = { nativeContacts, canListen: !!(deps.config.gradium || deps.config.localWhisper) && !!deps.redactor }
    if (!deps.redactor) out.nativeContacts = []
    if (!s) return out
    const mine = s.owner === owner
    const captions = mine && s.mode === 'speaker' && s.state === 'listening' ? store.segments(s.id) : undefined
    out.call = {
      id: s.id,
      mode: s.mode,
      state: s.state,
      mine,
      ...(s.party && { contactId: s.party }),
      ...(mine && s.mode === 'whatsapp' && s.joined && !s.ended && (s.consent === 0 || (s.prompted && s.capture !== 2))
        ? {
            deskConsent:
              s.consent === 0 || (s.attempts >= 6 && !s.capture)
                ? ('declined' as const)
                : s.capture
                  ? ('unconfirmed' as const)
                  : ('code' as const),
          }
        : {}),
      ...(captions && { captions: captions.filter(Boolean).slice(-4), segments: captions.length }),
      ...(s.review && { review: JSON.parse(s.review) }),
    }
    return out
  }
  async function disconnect(s: CallRow) {
    if (s.mode !== 'whatsapp' || !s.leg || s.ended) return
    // Leg UUIDs belong to the application that created them, including after a roster or desk change.
    if (!line || (s.line !== lineKey && s.application !== line.config.applicationId)) throw Error('line unavailable')
    await line.transport.hangup(s.leg)
  }
  async function maintain(s: CallRow) {
    if (
      liveStates.has(s.state) &&
      !s.approver &&
      (!eligible(s) || (s.state === 'dialing' && !s.leg && Date.now() - s.updated > 90_000))
    ) {
      await disconnect(s)
      if (!store.row(s.id)?.approver) store.finish(s.id, 'cancelled', Date.now())
    } else if (s.state === 'processing') {
      if (!s.approver && Date.now() - s.updated > 15 * 60_000 && (!s.file || !s.joined) && s.mode === 'whatsapp')
        store.finish(s.id, 'no_audio', Date.now())
      else await evaluate(s.id)
    }
  }
  app.get(base, async (c) => {
    const x = auth(c)
    if (x instanceof Response) return x
    const s = store.latest(x.question.id)
    if (s) {
      try {
        await maintain(s)
      } catch {
        return fail(c, 'unavailable')
      }
    }
    return c.json(view(x.question.id, x.owner))
  })
  app.post(base + '/permission', async (c) => {
    const x = auth(c)
    if (x instanceof Response) return x
    const req = await readJson(c, z.object({ contactId: z.string().max(128) }).strict())
    if (!req.ok) return req.response
    const target = line?.numbers.get(req.data.contactId)
    if (
      !target ||
      target === line?.config.number ||
      !x.task.contacts.some((p) => p.id === req.data.contactId) ||
      x.question.status !== 'open' ||
      !isOpenTicket(x.ticket)
    )
      return conflict(c)
    try {
      if (!(await permissions.ask(target))) return conflict(c)
    } catch {
      return fail(c, 'unavailable')
    }
    return c.json(view(x.question.id, x.owner))
  })
  app.post(base + '/start', async (c) => {
    const x = auth(c)
    if (x instanceof Response) return x
    const req = await readJson(c, start)
    if (!req.ok) return req.response
    const { id, mode, contactId, language } = req.data
    const current = context(x.question.id)
    if (
      !deps.redactor ||
      !current ||
      current.question.status !== 'open' ||
      !isOpenTicket(current.ticket) ||
      (contactId && !current.task.contacts.some((p) => p.id === contactId)) ||
      (current.task.contacts.length > 0 && !contactId)
    )
      return conflict(c)
    const prior = store.row(id)
    if (prior)
      return prior.owner === x.owner &&
        prior.q === x.question.id &&
        prior.mode === mode &&
        prior.party === (contactId ?? null)
        ? c.json(view(x.question.id, x.owner))
        : conflict(c)
    const target = mode === 'whatsapp' && contactId ? line?.numbers.get(contactId) : undefined
    if (
      mode === 'whatsapp'
        ? !target || target === line?.config.number || permissions.state(target) !== 'granted'
        : !(deps.config.gradium || deps.config.localWhisper)
    )
      return conflict(c)
    store.prune(Date.now())
    const active = store.latest(x.question.id)
    if (active && (liveStates.has(active.state) || active.state === 'review')) return conflict(c)
    const now = Date.now()
    const party = contactId
      ? deps.directory.listParties().find((p) => p.id === contactId || p.contractorId === contactId)
      : undefined
    const languages = party?.languages.map((l) => l.trim().toLowerCase().split(/[-_]/)[0]) ?? []
    const spoken = languages.includes(language)
      ? language
      : languages.includes('de')
        ? 'de'
        : languages.includes('en')
          ? 'en'
          : language
    db.prepare(
      'INSERT INTO calls(id,q,ticket,party,target,line,application,owner,mode,state,lang,spoken,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      id,
      x.question.id,
      x.ticket.id,
      contactId ?? null,
      target ?? null,
      mode === 'whatsapp' ? lineKey : null,
      mode === 'whatsapp' ? line!.config.applicationId : null,
      x.owner,
      mode,
      mode === 'speaker' ? 'listening' : 'dialing',
      language,
      spoken,
      now,
      now,
    )
    if (target && line) {
      try {
        const leg = await line.transport.dial(target, id)
        const saved = store.row(id)!
        if ((saved.leg && saved.leg !== leg) || saved.state === 'cancelled') {
          await line.transport.hangup(leg)
          return conflict(c)
        }
        db.prepare('UPDATE calls SET leg=? WHERE id=?').run(leg, id)
      } catch (error) {
        if (error instanceof ContactRequestRejected && !store.row(id)?.leg) {
          store.finish(id, 'failed', Date.now())
          return fail(c, 'unavailable')
        }
        // The provider may have dialed even when its acknowledgement was lost. Refuse another dial until timeout or cancellation.
        if (!store.row(id)?.leg) return fail(c, 'unavailable')
      }
    }
    return c.json(view(x.question.id, x.owner))
  })
  app.post(base + '/:id/audio/:seq', async (c) => {
    const x = auth(c)
    if (x instanceof Response) return x
    const s = store.row(c.req.param('id')!),
      seq = Number(c.req.param('seq'))
    if (
      !s ||
      s.owner !== x.owner ||
      s.q !== x.question.id ||
      s.mode !== 'speaker' ||
      s.state !== 'listening' ||
      !eligible(s)
    )
      return conflict(c)
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= 1500) return fail(c, 'invalid_request')
    const next = Number(db.prepare('SELECT count(*) AS n FROM segments WHERE call_id=?').get(s.id)?.n)
    if (seq < next) return c.json(view(s.q, x.owner))
    if (seq !== next) return conflict(c)
    return decode(c, s.spoken, (text) => {
      const latest = store.row(s.id)
      if (latest?.state !== 'listening' || !eligible(latest)) return conflict(c)
      const safe = redactOutside(
        text.slice(0, 2000),
        { directory: deps.directory, redactor: deps.redactor! },
        staysOfCases(deps.engine.world(), x.question.caseIds),
      )
      db.prepare('INSERT OR IGNORE INTO segments(call_id,seq,text) VALUES(?,?,?)').run(s.id, seq, safe)
      db.prepare('UPDATE calls SET updated=? WHERE id=?').run(Date.now(), s.id)
      return c.json(view(s.q, x.owner))
    })
  })
  app.post(base + '/:id/:action', async (c) => {
    const x = auth(c)
    if (x instanceof Response) return x
    const s = store.row(c.req.param('id')!),
      action = c.req.param('action')
    if (!s || s.q !== x.question.id || s.ticket !== x.ticket.id) return fail(c, 'not_found')
    if (action === 'accept') {
      if (s.state === 'accepted') return c.json({ ok: true })
      if (!s.review || (s.state !== 'review' && !s.approver)) return conflict(c)
      db.prepare("UPDATE calls SET state='processing',approver=?,updated=? WHERE id=? AND state='review'").run(
        x.staffId,
        Date.now(),
        s.id,
      )
      await evaluate(s.id)
      return store.row(s.id)?.state === 'accepted' ? c.json({ ok: true }) : conflict(c)
    }
    if (s.approver && s.state !== 'accepted') return conflict(c)
    if (
      s.owner !== x.owner &&
      !(action === 'cancel' && (s.state === 'review' || deps.tokens.hasActiveStaffSession?.(s.owner) === false))
    )
      return fail(c, 'forbidden')
    if (action === 'record') {
      if (
        !line ||
        !eligible(s) ||
        s.mode !== 'whatsapp' ||
        s.consent !== 1 ||
        !s.convo ||
        !s.joined ||
        s.ended ||
        !s.prompted
      )
        return conflict(c)
      const req = await readJson(c, z.object({ code: z.string().regex(/^\d{6}$/) }).strict())
      if (!req.ok) return req.response
      if (s.attempts >= 6 && !s.capture) return fail(c, 'forbidden')
      if (!timingSafeEqual(Buffer.from(req.data.code), Buffer.from(deskCode(s)))) {
        db.prepare('UPDATE calls SET attempts=attempts+1 WHERE id=? AND capture=0').run(s.id)
        return fail(c, 'forbidden')
      }
      if (
        db.prepare("UPDATE calls SET capture=1 WHERE id=? AND capture=0 AND ended=0 AND state='connected'").run(s.id)
          .changes
      ) {
        try {
          await line.transport.record(s.convo, s.id, s.spoken)
        } catch (err) {
          if (err instanceof ContactRequestRejected)
            db.prepare('UPDATE calls SET capture=0 WHERE id=? AND capture=1').run(s.id)
          return fail(c, 'unavailable')
        }
        db.prepare(
          "UPDATE calls SET capture=2,state=CASE WHEN ended=0 AND state='connected' THEN 'listening' ELSE state END WHERE id=?",
        ).run(s.id)
      }
      return c.json(view(s.q, x.owner))
    }
    if (action === 'cancel') {
      if (s.state === 'accepted' || s.state === 'cancelled') return c.json(view(s.q, x.owner))
      if (liveStates.has(s.state)) {
        try {
          await disconnect(s)
        } catch {
          return fail(c, 'unavailable')
        }
      }
      if (!store.row(s.id)?.approver) store.finish(s.id, 'cancelled', Date.now())
    } else if (action === 'finish') {
      if (s.mode !== 'speaker' || !eligible(s)) return conflict(c)
      const req = await readJson(c, z.object({ segments: z.number().int().min(0).max(1500) }).strict())
      if (!req.ok) return req.response
      if (s.state === 'listening') {
        if (store.segments(s.id).length !== req.data.segments) return conflict(c)
        db.prepare("UPDATE calls SET ended=1,state='processing',updated=? WHERE id=?").run(Date.now(), s.id)
      } else if (!['processing', 'no_audio', 'review'].includes(s.state)) return conflict(c)
      await evaluate(s.id)
    } else return fail(c, 'not_found')
    return c.json(view(s.q, x.owner))
  })
  store.prune(Date.now())
  // Resume pending transcripts and approvals after restart, also while the desk is closed.
  let recovery: Promise<void> | undefined
  const recover = setInterval(() => {
    if (recovery) return
    const due = db
      .prepare(
        "SELECT id FROM calls WHERE (state='processing' AND retry_at<=?) OR (mode='whatsapp' AND state IN ('dialing','ringing','connected','listening'))",
      )
      .all(Date.now())
    recovery = Promise.allSettled(
      due.map(({ id }) => {
        const call = store.row(String(id))
        return call ? maintain(call) : Promise.resolve()
      }),
    ).then(() => {
      recovery = undefined
    })
  }, 15_000)
  recover.unref()
  const cleanup = setInterval(() => store.prune(Date.now()), 30 * 60_000)
  cleanup.unref()
  return {
    app,
    receivePermission: permissions.receive,
    async close() {
      clearInterval(cleanup)
      clearInterval(recover)
      await recovery
      await Promise.allSettled(pending.values())
      db.close()
    },
  }
}

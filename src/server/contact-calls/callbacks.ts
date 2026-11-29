import { Hono } from 'hono'
import { z } from 'zod'
import { readLimited } from '../http/body'
import type { AppEnv } from '../http/types'
import { fileUrl, legId, validWebhook } from '../phone-handoff/provider'
import { hookPath } from './provider'
import type { NativeLine } from './permission'
import { liveStates, type CallRow, type CallStore } from './store'

const event = z.object({
  uuid: legId.optional(),
  conversation_uuid: z.string().regex(/^CON-[a-f\d-]{32,36}$/i),
  from: z.string().max(256).optional(),
  to: z.string().max(512).optional(),
  to_user: z.string().max(100).optional(),
  endpoint_type: z.string().optional(),
  direction: z.string().optional(),
  status: z.string().optional(),
  dtmf: z.object({ digits: z.string().max(8).optional(), timed_out: z.boolean().optional() }).optional(),
  recording_uuid: legId.optional(),
  transcription_url: z.string().max(300).optional(),
})
const ended = new Set(['completed', 'cancelled', 'rejected', 'unanswered', 'timeout', 'failed', 'busy', 'disconnected'])
const digits = (s?: string) => s?.replace(/^\+/, '')
export function providerCallbacks(
  store: CallStore,
  line: NativeLine | undefined,
  eligible: (s: CallRow) => boolean,
  evaluate: (id: string) => Promise<void>,
  deskCode: (s: CallRow) => string,
) {
  const app = new Hono<AppEnv>()
  app.post(hookPath + '/:id/:kind', async (c) => {
    if (!line) return c.body(null, 404)
    const raw = await readLimited(c.req.raw, 64 * 1024)
    if (!raw.ok) return c.body(null, 400)
    const cfg = line.config
    if (!validWebhook(c.req.header('authorization'), raw.bytes, cfg, Date.now())) return c.body(null, 401)
    let json: unknown
    try {
      json = JSON.parse(new TextDecoder().decode(raw.bytes))
    } catch {
      return c.body(null, 400)
    }
    const parsed = event.safeParse(json)
    const s = store.row(c.req.param('id')!),
      kind = c.req.param('kind')!
    if (!s || s.mode !== 'whatsapp' || !parsed.success) return c.body(null, 404)
    const p = parsed.data
    if (s.convo && s.convo !== p.conversation_uuid) return c.body(null, 404)
    const { db } = store
    const now = Date.now()
    const callback = (name: string) => [cfg.origin + hookPath + '/' + s.id + '/' + name]
    const de = s.spoken === 'de'
    const language = de ? 'de-DE' : 'en-US'
    const talk = (text: string) => ({ action: 'talk', language, text })
    if (s.approver || !eligible(s) || !liveStates.has(s.state))
      return kind === 'answer' || kind === 'consent' ? c.json([]) : c.body(null, 204)

    if (kind === 'recording' || kind === 'transcript') {
      if (
        !s.convo ||
        s.consent !== 1 ||
        !s.capture ||
        !s.joined ||
        !p.recording_uuid ||
        (s.recording && s.recording !== p.recording_uuid)
      )
        return c.body(null, 404)
      const link = fileUrl(p.transcription_url)
      if (
        kind === 'transcript' &&
        p.status !== 'failed' &&
        (p.status !== 'transcribed' || !link || (s.file && s.file !== link))
      )
        return c.body(null, 400)
      db.prepare('UPDATE calls SET recording=?,updated=? WHERE id=?').run(p.recording_uuid, now, s.id)
      if (kind === 'transcript') {
        // A failed transcript is terminal only after hangup; a pending review never interrupts a live call.
        db.prepare('UPDATE calls SET file=? WHERE id=?').run(p.status === 'failed' ? 'failed' : link!, s.id)
        await evaluate(s.id)
      }
      return c.body(null, 204)
    }

    // Vonage can omit the leg UUID on a timeout. This path can only connect without recording.
    if (
      !p.uuid &&
      kind === 'consent' &&
      s.leg &&
      s.convo === p.conversation_uuid &&
      p.dtmf?.timed_out &&
      !p.dtmf.digits &&
      (!p.from || digits(p.from) === cfg.number) &&
      (!p.to || digits(p.to) === s.target)
    )
      p.uuid = s.leg
    if (!p.uuid) return c.body(null, 400)
    if (kind === 'desk') {
      const endpoint = cfg.endpoint
      const dest = endpoint.type === 'app' ? endpoint.user : endpoint.uri
      const matches = (value: string) => value === dest || (endpoint.type === 'sip' && value === dest.split(';')[0])
      if (
        !s.convo ||
        s.consent === null ||
        p.uuid === s.leg ||
        (s.desk && s.desk !== p.uuid) ||
        (p.direction && p.direction !== 'outbound') ||
        (p.endpoint_type && p.endpoint_type !== endpoint.type) ||
        (p.from && digits(p.from) !== cfg.number) ||
        (p.to && !matches(p.to)) ||
        (p.to_user && !matches(p.to_user)) ||
        (!s.desk && ![p.to, p.to_user].some((v) => v && matches(v)))
      )
        return c.body(null, 404)
      const joined = p.status === 'answered' || p.status === 'completed'
      db.prepare('UPDATE calls SET desk=?,joined=MAX(joined,?),updated=? WHERE id=?').run(
        p.uuid,
        Number(joined),
        now,
        s.id,
      )
      if (ended.has(p.status ?? '')) {
        db.prepare("UPDATE calls SET ended=1,state='processing' WHERE id=?").run(s.id)
        if (!s.capture) store.finish(s.id, joined || s.joined ? 'no_audio' : 'missed', now)
        else await evaluate(s.id)
      } else if (joined && !s.ended && !s.capture && s.consent === 1) {
        if (db.prepare("UPDATE calls SET prompted=1,state='connected' WHERE id=? AND prompted=0").run(s.id).changes) {
          try {
            await line.transport.prompt(p.uuid, deskCode({ ...s, desk: p.uuid }), s.lang)
          } catch {
            db.prepare('UPDATE calls SET prompted=0 WHERE id=?').run(s.id)
            return c.body(null, 503)
          }
        }
      }
      return c.body(null, 204)
    }
    if (
      !['answer', 'consent', 'event'].includes(kind) ||
      (s.leg && s.leg !== p.uuid) ||
      (p.direction && p.direction !== 'outbound') ||
      (p.endpoint_type && p.endpoint_type !== 'whatsapp') ||
      (p.from && digits(p.from) !== cfg.number) ||
      (p.to && digits(p.to) !== s.target)
    )
      return c.body(null, 404)
    if (!s.leg && (digits(p.from) !== cfg.number || digits(p.to) !== s.target || p.endpoint_type !== 'whatsapp'))
      return c.body(null, 503)
    db.prepare('UPDATE calls SET leg=?,convo=?,updated=? WHERE id=?').run(p.uuid, p.conversation_uuid, now, s.id)
    if (kind === 'event') {
      if (ended.has(p.status ?? '')) {
        db.prepare("UPDATE calls SET ended=1,state='processing' WHERE id=?").run(s.id)
        if (s.consent === null || (p.status !== 'completed' && !s.joined)) store.finish(s.id, 'missed', now)
        else if (s.consent === 0 || !s.capture) store.finish(s.id, 'no_audio', now)
        else await evaluate(s.id)
      } else if (p.status === 'ringing' && s.state === 'dialing')
        db.prepare("UPDATE calls SET state='ringing' WHERE id=?").run(s.id)
      return c.body(null, 204)
    }
    if (s.ended) return c.json([])
    if (kind === 'answer') {
      return c.json([
        talk(
          de
            ? 'Hier ist der Arbio Service Desk. Dürfen wir dieses Gespräch für das Ticket aufzeichnen und auswerten? Drücken Sie eins für ja oder zwei für ein Gespräch ohne Mitschrift.'
            : 'This is the Arbio Service Desk. May we record and analyze this call to suggest a next step for the ticket? Press one to agree or two to speak without transcription.',
        ),
        {
          action: 'input',
          type: ['dtmf'],
          dtmf: { maxDigits: 1, timeOut: 8 },
          eventUrl: callback('consent'),
          eventMethod: 'POST',
        },
      ])
    }
    const allowed = p.dtmf?.digits === '1'
    if (s.consent !== null && Boolean(s.consent) !== allowed) return c.json([])
    db.prepare("UPDATE calls SET consent=?,state=CASE WHEN joined=0 THEN 'connected' ELSE state END WHERE id=?").run(
      Number(allowed),
      s.id,
    )
    return c.json([
      talk(
        allowed
          ? de
            ? 'Danke. Wir verbinden Sie. Die Mitschrift beginnt, wenn auch das Team am Telefon zustimmt.'
            : 'Thank you. Connecting now. Transcription begins when the team member on the call also agrees.'
          : de
            ? 'Wir verbinden Sie ohne Mitschrift.'
            : 'Connecting you without transcription.',
      ),
      {
        action: 'connect',
        from: cfg.number,
        endpoint: [cfg.endpoint],
        timeout: 45,
        limit: 3600,
        eventUrl: callback('desk'),
        eventMethod: 'POST',
      },
    ])
  })
  return app
}

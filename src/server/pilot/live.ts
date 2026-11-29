import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { NewEvent } from '../../core/contracts/events'
import { asId, isoTime, type CaseId, type MediaId } from '../../core/contracts/ids'
import type { CaseState } from '../../core/contracts/state'
import type { RateLimiter } from '../../core/contracts/security'
import type { PilotStore } from './store'

type Mode = 'tap' | 'visual'
const ttlMs = 10 * 60_000
const finish = z.strictObject({
  sessionId: z.string().max(128),
  observation: z.enum(['present','absent','unsure','cancel']),
  stillIds: z.array(z.string().min(1).max(128)).max(1),
  askTeam: z.boolean(),
}).refine(p => p.observation !== 'cancel' || (!p.askTeam && !p.stillIds.length))

const statements = {
  de: {
    tap: { present:'Ich habe den Hahn ohne Kraft geschlossen. Nach zehn Sekunden tropft er noch.',
      absent:'Ich habe den Hahn ohne Kraft geschlossen. Zehn Sekunden lang kam kein Tropfen.',
      unsure:'Ich konnte das Tropfen nach dem Schließen nicht beurteilen.' },
    visual: { present:'Ich sehe das gemeldete Problem im Moment.', absent:'Ich sehe das gemeldete Problem im Moment nicht.',
      unsure:'Ich kann gerade nicht erkennen, ob das Problem sichtbar ist.' },
    askTeam:'Ich möchte, dass sich jemand aus dem Team meinen Fall ansieht.',
  },
  en: {
    tap: { present:'I gently closed the tap. It is still dripping after ten seconds.',
      absent:'I gently closed the tap and saw no drops for ten seconds.',
      unsure:'I could not tell whether the closed tap was still dripping.' },
    visual: { present:'I can see the reported issue right now.', absent:'I cannot see the reported issue right now.',
      unsure:'I cannot tell whether the issue is currently visible.' },
    askTeam:'I would like someone from the team to review my case.',
  },
}
const modeOf = (id: string): Mode | undefined => id.startsWith('guided-tap-') ? 'tap' : id.startsWith('guided-visual-') ? 'visual' : undefined
const available = (c: CaseState) => c.owner.kind === 'agent' && c.status !== 'handed_over' && c.status !== 'resolved'
class InspectionConflict extends Error {}

export function createPilotInspectionRoutes(deps: { store: PilotStore; origin: string; rateLimiter: RateLimiter; allowCameraStart(request: Request): boolean }) {
  const { store } = deps
  const origin = new URL(deps.origin)
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(origin.hostname)))
    throw new Error('Live camera requires HTTPS or loopback')
  const app = new Hono<{Variables: { caseId: CaseId; reservation: CaseState['reservationId'] }}>()
  const base = '/api/g/:token/cases/:caseId/pilot/inspection'
  app.use(base + '/*', async (ctx,next) => {
    ctx.header('Cache-Control','private, no-store')
    ctx.header('Referrer-Policy','no-referrer')
    if (ctx.req.header('origin') !== origin.origin || ctx.req.header('sec-fetch-site') === 'cross-site') return ctx.body(null,403)
    const grant = store.tokens.verifyGuestToken(ctx.req.param('token') ?? '')
    if (!grant) return ctx.body(null,401)
    const caseId = asId<CaseId>(ctx.req.param('caseId') ?? '')
    if (!store.guestCanAccessCase(store.engine.world().cases[caseId],grant.reservationId)) return ctx.body(null,404)
    if (!deps.rateLimiter.take('pilot-inspection/' + grant.reservationId).ok) return ctx.body(null,429)
    if (ctx.req.header('content-type')?.split(';')[0].trim() !== 'application/json') return ctx.body(null,415)
    ctx.set('caseId',caseId); ctx.set('reservation',grant.reservationId)
    await next()
  })
  app.use(base + '/*', bodyLimit({ maxSize: 2048, onError:c => c.body(null,413) }))
  app.post(base + '/start', async ctx => {
    if (!deps.allowCameraStart(ctx.req.raw)) return ctx.json({error:'whatsapp_video_required'},403)
    if (!z.strictObject({}).safeParse(await ctx.req.json().catch(()=>null)).success) return ctx.body(null,400)
    const caseId = ctx.get('caseId'), reservationId = ctx.get('reservation')
    let reply: {sessionId: string; mode: Mode} | undefined
    await store.transact(w => {
      const c = w.cases[caseId]
      if (!store.guestCanAccessCase(c,reservationId) || !available(c)) throw new InspectionConflict()
      const activeId = c.liveSession?.status === 'started' && c.liveSession.sessionId
      const events: NewEvent[] = []
      const actor = { kind:'guest', reservationId } as const
      if (activeId) {
        const mode = modeOf(activeId)
        if (!mode) throw new InspectionConflict()
        const started = store.engine.eventsOfCase(caseId).findLast(e => e.payload.type === 'live.session_started' && e.payload.sessionId === activeId)
        if (!started) throw new InspectionConflict()
        if (store.clock.now().valueOf() - Date.parse(started.at) < ttlMs) { reply = { sessionId:activeId,mode }; return [] }
        events.push({ actor:{kind:'system',component:'pilot-inspection'}, payload:{type:'live.session_completed',caseId,sessionId:activeId,
          endReason:'timeout',summary:[],stillIds:[],clipIds:[],missingEvidence:['guest_observation']} })
      }
      // Only coach the tap step after the case policy has already selected it and it is still unanswered.
      const step = c.selfHelp.at(-1)
      const mode = c.playbookId === 'tap' && step?.stepId === 'tap_close_once' && step.worked === undefined ? 'tap' : 'visual'
      const sessionId = 'guided-' + mode + '-' + store.ids.next('event')
      reply = {sessionId,mode}
      events.push({actor,payload:{type:'live.session_started',caseId,sessionId}})
      return events
    })
    if (!reply) throw new InspectionConflict()
    return ctx.json(reply)
  })
  app.post(base + '/finish', async ctx => {
    const parsed = finish.safeParse(await ctx.req.json().catch(()=>null))
    if (!parsed.success) return ctx.body(null,400)
    const p = parsed.data, caseId = ctx.get('caseId'), reservationId = ctx.get('reservation')
    await store.transact(w => {
      const c = w.cases[caseId], mode = modeOf(p.sessionId)
      if (!mode || !store.guestCanAccessCase(c,reservationId) || c.liveSession?.status !== 'started' || c.liveSession.sessionId !== p.sessionId)
        throw new InspectionConflict()
      if (p.observation !== 'cancel' && !available(c)) throw new InspectionConflict()
      const ledger = store.engine.eventsOfCase(caseId)
      const started = ledger.findLast(e => e.payload.type === 'live.session_started' && e.payload.sessionId === p.sessionId)
      if (!started || (p.observation !== 'cancel' && store.clock.now().valueOf() - Date.parse(started.at) >= ttlMs)) throw new InspectionConflict()
      const actor = {kind:'guest',reservationId} as const
      const stillIds = p.stillIds.map(id => asId<MediaId>(id))
      if (stillIds.some(id => !ledger.some(e => e.seq > started.seq && e.payload.type === 'guest.media_received' &&
        e.payload.caseId === caseId && e.payload.mediaId === id && e.payload.origin === 'guest' && e.payload.kind === 'photo'))) throw new InspectionConflict()
      const words = statements[c.language.toLowerCase().startsWith('de') ? 'de' : 'en']
      const summary = p.observation === 'cancel' ? [] : [words[mode][p.observation], ...(p.askTeam ? [words.askTeam] : [])]
      const events: NewEvent[] = [{actor,payload:{type:'live.session_completed',caseId,sessionId:p.sessionId,
        endReason:p.observation === 'cancel' ? 'guest_ended' : p.askTeam ? 'needs_human' : p.observation === 'unsure' ? 'cannot_see' : 'complete',
        summary, stillIds, clipIds:[], missingEvidence: p.observation === 'unsure' ? ['guest_observation'] : []}}]
      if (p.observation === 'cancel') return events
      events.push({actor,payload:{type:'guest.message_received',caseId,messageId:store.ids.next('message'),
        via:'live_session',text:summary.join(' '),mediaIds:stillIds}})
      if (p.observation !== 'unsure') {
        const present = p.observation === 'present'
        events.push({actor,payload:{type:'facts.asserted',caseId,source:'live_session',assertions:[
          {key:mode === 'tap' ? 'tap.drips_after_closing' : 'inspection.issue_visible_now',value:present,provenance:'guest_confirmed',at:isoTime(store.clock.now())},
        ]}})
        // A later chat answer may already have recorded this attempt during the camera preview.
        const step = c.selfHelp.at(-1)
        if (mode === 'tap' && step?.stepId === 'tap_close_once' && step.worked === undefined)
          events.push({actor,payload:{type:'self_help.result',caseId,stepId:step.stepId,worked:!present,observation:summary[0],via:'guest_report'}})
      }
      if (p.askTeam) events.push({actor,payload:{type:'human.requested',caseId}},
        {actor:{kind:'agent',component:'signals'},payload:{type:'case.handed_over',caseId,reason:'guest_requested',summary}})
      return events
    }, 'pilot-inspection/finish/' + JSON.stringify([caseId,p.sessionId,p.observation,p.stillIds,p.askTeam]))
    return ctx.body(null,204)
  })
  app.onError((reason,ctx) => ctx.body(null,reason instanceof InspectionConflict ? 409 : 503))
  return app
}

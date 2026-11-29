import { discardStagedMedia } from './media-retention'
import { authorizedRepair, repairServicePath } from '../crew/repair-bridge'
import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { asId, type CaseId, type ContractorId, type MediaId, type StaffId, type TicketId } from '../../core/contracts/ids'
import type { MediaStore } from '../../core/contracts/ports'
import type { RateLimiter, Redactor } from '../../core/contracts/security'
import type { CaseState, TicketState, WorldState } from '../../core/contracts/state'
import type { PilotStore } from './store'
import { InvalidMedia, readBody, servePrivateMedia } from './media'
import {
  needsOutcomeReview,
  priorRepairInstructions,
  reviewedRepairDraft,
  reviewedRepairEvents,
  RepairReportConflict,
} from './repair-learning'
import {
  processRepairVideo,
  repairPartLabel,
  RepairVideoError,
  repairWorkIds,
  repairWorkLabels,
  type RepairVideoDraft,
} from './repair-video'
import { RecordingAlreadyUsed, repairGroupKey, type RepairScope, type RepairUpload } from './repair-storage'
import { MediaPreparationError } from './media-sanitize'
import { prepareRepairImport, repairImportMaxBytes, repairImportMime } from './repair-import'
import type { RepairVisualReader } from './repair-visual'
import { mainCaseFor } from './main-ownership'
import { pilotStaffToken } from './staff-cookie'
import { acceptsRepairSourceType } from '../../shared/repair-import'
import type { createFieldJobs } from './field-jobs'
import { approvedShared } from './ticket-bridge'
import { buildPilotJobCard } from './ticket-card'

const field = z.string().trim().max(1200)
const reviewedForm = z.strictObject({
  mediaId: z.string().min(1).max(120),
  workPerformed: field,
  failureReason: field,
  part: field,
  nextAction: field,
  result: z.enum(['fixed', 'partial', 'no_access', 'needs_part', 'not_fixed']),
})
const fieldTeams = new Set(['maintenance', 'cleaning', 'local_ops'])

// A completed range response can already carry the private size or type. Drop all of it on denial.
function unavailableProof(status: 401 | 404 | 503) {
  return new Response(null, { status, headers: {
    'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff',
  } })
}

export function createRepairRoutes(deps: {
  store: PilotStore
  media: MediaStore
  origin: string
  shareOrigin?: string
  crewKey?: string
  limiter: RateLimiter
  visual?: RepairVisualReader
  redactor: Redactor
  refreshOwnership?: (caseId: CaseId) => Promise<void>
  fieldJobs: ReturnType<typeof createFieldJobs>
  mayEnter(cs:CaseState,t:TicketState):boolean|undefined
  activeJob?(job:TicketState):boolean
  assignee(job: TicketState): ContractorId
  fieldAddress?(cs:CaseState):string|undefined
  unitLabel(cs: CaseState): string
}) {
  const { store, media } = deps
  type Job = { scope: RepairScope; cs: CaseState; job: TicketState }
  const router = new Hono<{ Variables: { job: Job; staffId:StaffId } }>()
  const { repairs } = store
  const staffBase = '/api/pilot/cases/:caseId/jobs/:ticketId'
  const techBase = '/api/t/:token'
  function scopeFor(cs: CaseState, job: TicketState, w: WorldState): RepairScope | undefined {
    if (
      deps.activeJob?.(job) === false ||
      !job.caseIds.includes(cs.id) ||
      !cs.ticketIds.includes(job.id) ||
      job.scope.buildingId !== cs.buildingId ||
      !fieldTeams.has(job.team) ||
      !job.externalId ||
      job.mergedInto ||
      job.caseIds.some(id => mainCaseFor(w.cases[id])) ||
      ['closed', 'declined'].includes(job.status)
    )
      return
    const shared = job.caseIds.length > 1
    if (shared && !approvedShared(job, w, store)) return
    if (!shared && (job.scope.level === 'building' || job.scope.unitId !== cs.unitId ||
        (job.scope.level === 'reservation' && job.scope.reservationId !== cs.reservationId))) return
    if (!job.caseIds.some((id) => w.cases[id] && w.cases[id].status !== 'resolved')) return
    return {
      caseId: job.caseIds[0],
      ticketId: job.id,
      contractorId: deps.assignee(job),
      ...(shared ? { groupKey: repairGroupKey(job.caseIds) } : {}),
    }
  }
  async function refreshOwnership(job: TicketState) {
    if (deps.refreshOwnership) for (const caseId of job.caseIds) await deps.refreshOwnership(caseId)
  }
  function access(token: string, world?: WorldState, receiptOnly = false): Job | undefined {
    const issued = repairs.verify(token)
    if (!issued) return
    const w = world ?? store.engine.world(),
      cs = w.cases[issued.caseId],
      job = w.tickets[issued.ticketId]
    if (receiptOnly && cs && job && deps.activeJob?.(job) !== false && !job.mergedInto &&
        cs.ticketIds.includes(job.id) && job.caseIds[0] === issued.caseId && !job.caseIds.some(id => mainCaseFor(w.cases[id])) &&
        (issued.groupKey ? repairGroupKey(job.caseIds) === issued.groupKey && approvedShared(job,w,store) :
          job.caseIds.length === 1 && job.scope.level !== 'building' && job.scope.unitId === cs.unitId && job.scope.buildingId === cs.buildingId &&
          (job.scope.level !== 'reservation' || job.scope.reservationId === cs.reservationId))) return {scope:issued,cs,job}
    const scope = cs && job && scopeFor(cs, job, w)
    if (
      scope &&
      scope.caseId === issued.caseId &&
      scope.contractorId === issued.contractorId &&
      (scope.groupKey ?? '') === (issued.groupKey ?? '')
    )
      return { scope, cs, job }
  }
  function staffProof(
    cs: CaseState,
    job: TicketState,
    contractorId: ContractorId,
    id: MediaId,
    w: WorldState,
  ) {
    const stored = repairs.reviewedScope(job.id, contractorId, id)
    if (!stored || !job.caseIds.includes(cs.id) || !cs.ticketIds.includes(job.id)) return
    if (!stored.groupKey) return stored.caseId === cs.id ? stored : undefined
    if (!approvedShared(job, w, store)) return
    // Extending a building incident cannot disclose proof recorded before a new case joined it.
    const original = z.array(z.string()).safeParse(JSON.parse(stored.groupKey))
    return original.success && original.data.includes(cs.id) ? stored : undefined
  }
  function reports(
    job: TicketState,
    url: (id: MediaId) => string,
    visible: (contractor: ContractorId, id: MediaId) => boolean,
    sharedScope?: RepairScope,
  ) {
    return store.engine
      .eventsOfCase(job.caseIds[0])
      .flatMap((event) => {
        const p = event.payload
        if (
          p.type !== 'ticket.work_reported' ||
          p.ticketId !== job.id ||
          event.actor.kind !== 'contractor' ||
          event.actor.contractorId !== p.contractorId
        )
          return []
        const id = p.details.proofMediaIds?.[0]
        if (!id || p.sourceMessageId !== 'repair-video/' + id || !visible(p.contractorId, id)) return []
        const draft = reviewedRepairDraft(p)
        if (sharedScope) {
          // Shared crew sessions see the confirmed outcome and catalogue fields. Private-flat
          // references in a handwritten correction belong to the staff view of the work report.
          const extracted = repairs.get(sharedScope, id)?.draft
          draft.workPerformed = repairWorkIds(draft.workPerformed)
            .map((key) => repairWorkLabels[key].de)
            .join('\n')
          draft.part = repairPartLabel(draft.part)?.de ?? ''
          for (const key of ['failureReason', 'nextAction'] as const) {
            const allowed = new Set((extracted?.[key] ?? '').split('\n'))
            draft[key] = draft[key]
              .split('\n')
              .filter((line) => allowed.has(line))
              .join('\n')
          }
        }
        const storedScope = repairs.reviewedScope(job.id, p.contractorId, id)
        const visual = storedScope && !repairs.isRetired(id) ? repairs.get(storedScope, id)?.visual : undefined
        return [{ at: event.at, mediaId: id, ...(repairs.isRetired(id) ? {} : { videoUrl: url(id) }), ...draft, ...(visual ? { visual } : {}) }]
      })
      .reverse()
  }
  function jobCard(cs: CaseState, job: TicketState) {
    if (job.caseIds.length > 1) return {title:'Shared building hot-water repair',description:'Inspect the shared hot water equipment. This job covers common equipment only.'}
    const ledger = store.engine.eventsOfCase(cs.id)
    const creation = ledger.find((e) => e.payload.type === 'ticket.created' && e.payload.ticketId === job.id)
    if (creation?.payload.type === 'ticket.created')
      return buildPilotJobCard(
        creation.payload,
        ledger.filter((e) => e.seq < creation.seq),
      )
    return {title:job.team === 'cleaning' ? 'Cleaning' : 'On-site repair',description:''}
  }
  const lessons = (job: TicketState) => priorRepairInstructions(store, job).map(({ de, en }) => ({ de, en }))
  function displayUpload(ticket: TicketState, upload: RepairUpload & { reviewed: boolean }) {
    if (
      !upload.reviewed &&
      upload.narration === 'extracted' &&
      needsOutcomeReview(store, ticket, upload.draft)
    )
      return { ...upload, outcomeCheck: true, draft: { ...upload.draft, result: 'unknown' as const } }
    return upload
  }
  function staffJob(cs: CaseState, job: TicketState) {
    const w = store.engine.world()
    const scoped = cs.status !== 'resolved' && Boolean(scopeFor(cs,job,w))
    const fieldJob = scoped ? deps.fieldJobs.view(job,true) : undefined
    return {
      fieldJob,
      canInviteTechnician: scoped && !fieldJob?.queue,
      lessons: lessons(job),
      reports: reports(
        job,
        (id) => '/api/pilot/cases/' + cs.id + '/jobs/' + job.id + '/proof/' + id,
        (contractor, id) => Boolean(staffProof(cs, job, contractor, id, w)),
      ),
    }
  }
  router.post(repairServicePath, bodyLimit({maxSize:2048}), async c => {
    const parsed=z.strictObject({partner:z.string().min(1).max(150),ticket:z.string().max(150),at:z.number().int()}).safeParse(await c.req.json().catch(()=>null))
    if (!parsed.success) return c.body(null,400)
    const {partner,ticket,at} = parsed.data
    if (!authorizedRepair(deps.crewKey,partner,ticket,at,c.req.header('x-crew-proof') ?? '')) return c.body(null,403)
    if (!deps.limiter.take('crew-repairs:'+partner).ok) return c.body(null,429)
    const candidates = Object.values(store.engine.world().tickets).filter(job =>
      job.contractorId === partner && (!ticket || job.id === ticket))
    for (const job of candidates) await refreshOwnership(job)
    // Recheck the whole inbox after all asynchronous lookups, including previous rows.
    const world = store.engine.world()
    const jobs = []
    for (const candidate of candidates) {
      const job = world.tickets[candidate.id]
      if (!job || job.contractorId !== partner || repairGroupKey(job.caseIds) !== repairGroupKey(candidate.caseIds)) continue
      const cs = job.caseIds.map(id => world.cases[id]).find(c => c && c.status !== 'resolved')
      const scope = cs && scopeFor(cs,job,world)
      if (!scope || scope.contractorId !== partner) continue
      if (ticket) return c.json({path:'/t/'+store.repairs.issue(scope,'crew').token})
      jobs.push({id:job.id,status:job.status,priority:job.priority,title:String(deps.redactor.forReservation(cs.reservationId)(jobCard(cs,job).title)),unit:scope.groupKey ? '' : deps.unitLabel(cs)})
    }
    return ticket ? c.body(null,404) : c.json({jobs})
  })
  // These two routes are mounted AFTER the shared back-office session and write protections.
  router.post(`${staffBase}/technician-link`, async (c) => {
    const w = store.engine.world(),
      cs = w.cases[asId<CaseId>(c.req.param('caseId'))]
    const job = w.tickets[asId<TicketId>(c.req.param('ticketId'))]
    const scope = cs && job && cs.status !== 'resolved' && scopeFor(cs, job, w)
    if (!scope || deps.fieldJobs.view(job)?.queue) return c.body(null, 404)
    if (!deps.limiter.take('issue-repair-link:' + job.id).ok) return c.body(null, 429)
    if (deps.refreshOwnership) {
      await refreshOwnership(job)
      const latest = store.engine.world(), latestCase = latest.cases[cs.id], latestJob = latest.tickets[job.id]
      const current = latestCase && latestJob && latestCase.status !== 'resolved' && scopeFor(latestCase, latestJob, latest)
      if (!current || current.caseId !== scope.caseId || current.groupKey !== scope.groupKey || current.contractorId !== scope.contractorId)
        return c.body(null, 409)
    }
    const grant = repairs.issue(scope)
    return c.json({ technicianUrl: (deps.shareOrigin ?? deps.origin) + '/t/' + grant.token, expiresAt: grant.expiresAt }, 201)
  })
  router.get(`${staffBase}/proof/:id`, async (c) => {
    const session = pilotStaffToken(c) ?? ''
    const caseId = asId<CaseId>(c.req.param('caseId')), ticketId = asId<TicketId>(c.req.param('ticketId'))
    const id = asId<MediaId>(c.req.param('id'))
    function currentProof() {
      const w = store.engine.world(), cs = w.cases[caseId], job = w.tickets[ticketId]
      const report = job?.reports.find(r => r.details.proofMediaIds?.includes(id))
      return cs && job && report && !repairs.isRetired(id) ? staffProof(cs, job, report.contractorId, id, w) : undefined
    }
    if (!store.tokens.verifyStaffSession(session)) return unavailableProof(401)
    const stored = currentProof()
    if (!stored || !deps.limiter.take('repair-proof:' + caseId).ok) return unavailableProof(404)
    try {
      const meta = await media.getMeta(id)
      if (meta?.origin !== 'contractor' || meta.caseId !== stored.caseId || meta.kind !== 'video') return unavailableProof(404)
      const response = await servePrivateMedia(c, media, meta, repairs.isPrepared(id), repairs.rememberLegacyDigest)
      if (!store.tokens.verifyStaffSession(session)) return unavailableProof(401)
      return currentProof()?.caseId === meta.caseId ? response : unavailableProof(404)
    } catch { return unavailableProof(503) }
  })
  router.use(`${techBase}/*`, async (c, next) => {
    const token = c.req.param('token') ?? ''
    const receiptOnly = c.req.method === 'POST' && c.req.path.endsWith('/actions')
    const bound = access(token,undefined,receiptOnly)
    if (!bound) return c.body(null, 401)
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.header('origin') !== deps.origin)
      return c.body(null, 403)
    if (!deps.limiter.take('repair-job:' + bound.scope.ticketId).ok) return c.body(null, 429)
    if (deps.refreshOwnership) {
      await refreshOwnership(bound.job)
      const current = access(token,undefined,receiptOnly)
      if (!current) return c.body(null, 401)
      c.set('job', current)
    } else c.set('job', bound)
    await next()
  })
  const techMedia = (token: string, id: MediaId) => '/api/t/' + token + '/media/' + id
  function httpCode(result:Awaited<ReturnType<typeof deps.fieldJobs.apply>>) {
    return result === 'invalid' ? 400 : result === 'unavailable' ? 404 : result === 'conflict' ? 409 : 200
  }
  router.post(staffBase+'/actions', bodyLimit({maxSize:8192}), async c => {
    const caseId = asId<CaseId>(c.req.param('caseId')!), ticketId = asId<TicketId>(c.req.param('ticketId')!)
    const job = store.engine.world().tickets[ticketId]
    if (!job?.caseIds.includes(caseId)) return c.body(null,404)
    await refreshOwnership(job)
    const result = await deps.fieldJobs.apply(ticketId,{kind:'staff',staffId:c.get('staffId')},
      await c.req.json().catch(()=>null),c.req.header('idempotency-key'),caseId,(t,w) => {
        const cs = w.cases[caseId]
        return Boolean(cs && cs.status !== 'resolved' && scopeFor(cs,t,w))
      }, (t,w) => t.caseIds.includes(caseId) && Boolean(w.cases[caseId]?.ticketIds.includes(t.id)))
    return c.json({result},httpCode(result))
  })
  router.post(techBase+'/actions', bodyLimit({maxSize:8192}), async c => {
    const {scope} = c.get('job'), token = c.req.param('token')!
    const result = await deps.fieldJobs.apply(scope.ticketId,{kind:'contractor',contractorId:scope.contractorId},
      await c.req.json().catch(()=>null),c.req.header('idempotency-key'),JSON.stringify([scope.caseId,scope.groupKey ?? '']),
      (_t,w) => Boolean(access(token,w)), (_t,w) => Boolean(access(token,w,true)))
    return c.json({result},httpCode(result))
  })
  router.get(techBase, (c) => {
    const { scope, cs, job } = c.get('job'),
      token = c.req.param('token')
    const pending = repairs.pending(scope)
    const fieldJob = deps.fieldJobs.view(job)
    const card = jobCard(cs,job)
    return c.json({
      title: card.title,
      description: fieldJob ? card.description : undefined,
      address: fieldJob ? deps.fieldAddress?.(cs) : undefined,
      unitLabel: scope.groupKey ? '' : deps.unitLabel(cs),
      language: scope.groupKey ? 'de' : cs.language,
      fieldJob,
      mayEnter: fieldJob && deps.mayEnter(cs,job),
      canReport: !fieldJob?.requireCompletionVideo || fieldJob.canReport,
      lessons: scope.groupKey ? [] : lessons(job),
      reports: reports(
        job,
        (id) => techMedia(token, id),
        (contractor, id) => contractor === scope.contractorId && Boolean(repairs.get(scope, id)?.reviewed),
        scope.groupKey ? scope : undefined,
      ),
      pending: pending && { ...displayUpload(job, pending), videoUrl: techMedia(token, pending.mediaId) },
    })
  })
  router.get(`${techBase}/media/:id`, async (c) => {
    const { scope, job } = c.get('job'), token = c.req.param('token'), id = asId<MediaId>(c.req.param('id'))
    const mayRead = () => !repairs.isRetired(id) && !!repairs.get(scope, id) && !repairs.recordingAlreadyUsed(scope, id)
    if (!mayRead()) return unavailableProof(404)
    try {
      const meta = await media.getMeta(id)
      if (meta?.origin !== 'contractor' || meta.caseId !== scope.caseId || meta.kind !== 'video') return unavailableProof(404)
      const response = await servePrivateMedia(c, media, meta, repairs.isPrepared(id), repairs.rememberLegacyDigest)
      await refreshOwnership(job)
      if (!access(token)) return unavailableProof(401)
      return mayRead() ? response : unavailableProof(404)
    } catch { return unavailableProof(503) }
  })
  let active = 0
  async function prune() {
    for (const id of repairs.expired()) {
      await media.delete(id)
      repairs.forgetExpired(id)
    }
  }
  router.post(`${techBase}/video`, async (c) => {
    if (active >= 2) return c.body(null, 429)
    const mime = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (!acceptsRepairSourceType(mime)) return c.body(null, 415)
    const { scope, cs, job } = c.get('job'),
      token = c.req.param('token')
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(160_000)])
    let staged: MediaId | undefined
    active++
    try {
      const bytes = await readBody(c.req.raw, repairImportMaxBytes, signal)
      repairImportMime(bytes, mime)
      const sha = createHash('sha256').update(bytes).digest('hex')
      await prune()
      const current = access(token)
      if (!current || signal.aborted) return c.body(null, 409)
      const prior = repairs.byHash(current.scope, sha)
      if (prior) {
        await refreshOwnership(job)
        if (!access(token)) return c.body(null,409)
        return repairs.isRetired(prior.mediaId) ? c.json({ error: 'recording_expired' }, 410) : c.json(displayUpload(job, prior))
      }
      if (repairs.count(scope) >= 32) return c.body(null, 429)
      const selectedLanguage = c.req.header('content-language')
      const language =
        selectedLanguage === 'de' || selectedLanguage === 'en'
          ? selectedLanguage
          : scope.groupKey
            ? 'de'
            : cs.language
      const mayAnalyzeFrame = async () => {
        await refreshOwnership(job)
        return !signal.aborted && Boolean(access(token))
      }
      const prepared = await prepareRepairImport(bytes, mime, signal)
      if (!await mayAnalyzeFrame()) return c.body(null, 409)
      const analysis = await processRepairVideo({ ...prepared, language, signal, visual: deps.visual, mayAnalyzeFrame })
      if (!await mayAnalyzeFrame()) return c.body(null, 409)
      const meta = await media.put({
        bytes: prepared.bytes,
        caseId: cs.id,
        origin: 'contractor',
        kind: 'video',
        mime: prepared.mime,
        capturedLive: false,
        durationSeconds: analysis.durationSeconds,
      })
      staged = meta.id
      let saved: ReturnType<typeof repairs.stage>
      // A takeover may have occurred while the phone uploaded or the local media processor was busy.
      await refreshOwnership(job)
      await store.transact((world) => {
        const current = access(token, world)
        if (!current || signal.aborted) throw new RepairReportConflict()
        saved = repairs.stage(current.scope, sha, meta.id, analysis, meta.sha256)
        return []
      })
      if (!saved) return c.body(null, 409)
      if (repairs.isRetired(saved.mediaId)) return c.json({ error: 'recording_expired' }, 410)
      if (saved.mediaId === meta.id) staged = undefined
      return c.json(displayUpload(job, saved), 201)
    } finally {
      try {
        if (staged) await discardStagedMedia(store, media, cs.id, staged)
      } finally {
        active--
      }
    }
  })
  router.post(`${techBase}/report`, bodyLimit({ maxSize: 24 * 1024 }), async (c) => {
    const parsed = reviewedForm.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success || (!parsed.data.workPerformed && parsed.data.result !== 'no_access'))
      return c.body(null, 400)
    const { scope, cs, job } = c.get('job'),
      token = c.req.param('token')
    const { mediaId: raw, ...form } = parsed.data,
      mediaId = asId<MediaId>(raw)
    const upload = repairs.get(scope, mediaId)
    if (!upload) return c.body(null, 404)
    const world = store.engine.world()
    const redactors = job.caseIds.map((id) => deps.redactor.forReservation(world.cases[id].reservationId))
    const clean = (text: string) => redactors.reduce<string>((value, redact) => redact(value), text)
    const draft: RepairVideoDraft = {
      result: form.result,
      workPerformed: clean(form.workPerformed),
      failureReason: clean(form.failureReason),
      part: clean(form.part),
      nextAction: clean(form.nextAction),
    }
    await refreshOwnership(job)
    if (!access(token)) return c.body(null,409)
    const batch = await store.transact(
      (world) => {
        const current = access(token, world)
        if (!current) throw new RepairReportConflict()
        const field = deps.fieldJobs.view(current.job)
        if (field?.requireCompletionVideo && !field.canReport) throw new RepairReportConflict()
        if (!repairs.confirm(current.scope, mediaId)) {
          if (repairs.recordingAlreadyUsed(current.scope, mediaId)) throw new RecordingAlreadyUsed()
          throw new RepairReportConflict()
        }
        return reviewedRepairEvents(store, world, { ...scope, mediaId, draft })
      },
      'reviewed-repair/' + job.id + '/' + mediaId,
    )
    const report = batch.find((e) => e.payload.type === 'ticket.work_reported')?.payload
    if (report?.type !== 'ticket.work_reported') return c.body(null, 409)
    const accepted = reviewedRepairDraft(report)
    if ((Object.keys(draft) as (keyof RepairVideoDraft)[]).some((k) => draft[k] !== accepted[k]))
      return c.body(null, 409)
    return c.json({ saved: true })
  })
  router.onError((error, c) => {
    if (error instanceof RecordingAlreadyUsed) return c.json({ error: 'recording_already_used' }, 409)
    if (error instanceof RepairVideoError || error instanceof MediaPreparationError || error instanceof InvalidMedia) return c.body(null, error.status)
    return c.body(null, error instanceof RepairReportConflict ? 409 : 503)
  })
  return { router, staffJob, prune }
}

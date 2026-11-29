import { randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import type { CaseId, ContractorId, HttpDeps, TicketId } from '@core/contracts'
import { fail } from '../http/respond'
import type { AppEnv } from '../http/types'
import { InvalidMedia, readBody } from '../pilot/media'
import { MediaPreparationError } from '../pilot/media-sanitize'
import { PhotoPreparationBusy } from '../engine/io/photo-capacity'
import { prepareRepairImport, repairImportMaxBytes } from '../pilot/repair-import'
import { RepairVideoError } from '../pilot/repair-video'

export const reportVideoLimit = repairImportMaxBytes
type Prepared = Awaited<ReturnType<typeof prepareRepairImport>>
export type ReportScope = { session: string; contractorId: ContractorId; ticketId: TicketId; caseId: CaseId }

/** Prepared clips are private to this session and job. The submitted original stays on the phone for retries. */
export function createReportPreviews() {
  const drafts = new Map<string, { scope: ReportScope; clip: Prepared; timer: NodeJS.Timeout }>()
  let retainedBytes = 0
  function remove(id: string) {
    const entry = drafts.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    retainedBytes -= entry.clip.bytes.byteLength
    drafts.delete(id)
  }
  return {
    stage(scope: ReportScope, clip: Prepared) {
      for (const [id, entry] of drafts) if (entry.scope.session === scope.session && entry.scope.ticketId === scope.ticketId) remove(id)
      // Short spoken reports can share the same 64 MiB budget. One assignee cannot fill every slot.
      const memberDrafts = [...drafts].filter(([,entry]) => entry.scope.contractorId === scope.contractorId)
      if (memberDrafts.length >= 2) remove(memberDrafts[0][0])
      while (drafts.size && (drafts.size >= 128 || retainedBytes + clip.bytes.byteLength > 64 * 1024 * 1024))
        remove(drafts.keys().next().value!)
      retainedBytes += clip.bytes.byteLength
      const id = randomUUID()
      drafts.set(id, { scope, clip, timer: setTimeout(() => remove(id), 10 * 60_000).unref() })
      return id
    },
    get(scope: ReportScope, id: string) {
      const draft = drafts.get(id)
      if (draft && draft.scope.session === scope.session && draft.scope.contractorId === scope.contractorId &&
          draft.scope.ticketId === scope.ticketId && draft.scope.caseId === scope.caseId) return draft.clip
    },
    remove,
    logout(session: string) {
      for (const [id, entry] of drafts) if (entry.scope.session === session) remove(id)
    },
  }
}

export async function readVideoReport(c: Context<AppEnv>, signal: AbortSignal) {
  const contentType = c.req.header('content-type') ?? ''
  const bytes = await readBody(c.req.raw, reportVideoLimit + 64 * 1024, signal)
  try {
    const form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData()
    const video = form.get('video'), action = form.get('action')
    if (!(video instanceof File) || !video.size || typeof action !== 'string') return fail(c, 'invalid_request')
    if (video.size > reportVideoLimit) return fail(c, 'too_large')
    return { data: JSON.parse(action) as unknown, video: Buffer.from(await video.arrayBuffer()), mime: video.type }
  } catch { return fail(c, 'invalid_request') }
}

export function saveReportVideo(deps: HttpDeps, caseId: CaseId, clip: Prepared) {
  return deps.media.put({ caseId, kind: 'video', origin: 'contractor', capturedLive: false, ...clip })
}

export function reportMediaError(c: Context<AppEnv>, error: unknown) {
  if (error instanceof PhotoPreparationBusy) return fail(c, 'rate_limited', 429)
  if (error instanceof MediaPreparationError || error instanceof RepairVideoError || error instanceof InvalidMedia) {
    if (error.status === 429) return fail(c, 'rate_limited', 429)
    return fail(c, error.status === 413 ? 'too_large' : error.status === 503 ? 'unavailable' : 'invalid_request', error.status)
  }
  throw error
}

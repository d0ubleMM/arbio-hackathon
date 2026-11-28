import type { Context } from 'hono'
import type { HttpDeps, TicketState } from '@core/contracts'
import { readLimited } from '../http/body'
import { fail } from '../http/respond'
import type { AppEnv } from '../http/types'
import { MediaPreparationError, sanitizePilotMedia } from '../pilot/media-sanitize'

export const reportVideoLimit = 16 * 1024 * 1024

/** Read the form through a bounded stream before invoking the multipart parser. */
export async function readVideoReport(c:Context<AppEnv>) {
  const contentType = c.req.header('content-type') ?? ''
  const body = await readLimited(c.req.raw,reportVideoLimit + 64 * 1024)
  if (!body.ok) return fail(c,body.reason==='too_large'?'too_large':'invalid_request')
  try {
    const form = await new Response(Buffer.from(body.bytes),{headers:{'content-type':contentType}}).formData()
    const video = form.get('video'), action = form.get('action')
    if (!(video instanceof File) || !video.size || video.size > reportVideoLimit || typeof action !== 'string') return fail(c,'invalid_request')
    return {data:JSON.parse(action) as unknown, video:Buffer.from(await video.arrayBuffer()), mime:video.type}
  } catch {return fail(c,'invalid_request')}
}

export async function saveReportVideo(c:Context<AppEnv>,deps:HttpDeps,ticket:TicketState,bytes:Buffer,mime:string) {
  const checked = deps.uploadValidator.validate({kind:'video',bytes,declaredMime:mime})
  if (!checked.ok || !['video/webm','video/mp4'].includes(checked.mime) || ticket.caseIds.length !== 1) return fail(c,'invalid_request')
  try {
    const clean = await sanitizePilotMedia(bytes,checked.mime,c.req.raw.signal)
    return await deps.media.put({caseId:ticket.caseIds[0],kind:'video',origin:'contractor',capturedLive:false,bytes:clean,mime:checked.mime})
  } catch(e) {return fail(c,e instanceof MediaPreparationError && e.status===415 ? 'invalid_request' : 'unavailable')}
}

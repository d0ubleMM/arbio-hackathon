import type { CrewAction, HttpDeps, TicketState } from '@core/contracts'
import { requiresCompletionVideo } from '../../core/ticket-desk'
import { submitCrewAction } from '../crew/submit-action'
import { reportVideoLimit, saveReportVideo } from '../crew/report-video'
import { prepareRepairImport } from '../pilot/repair-import'
import { MediaPreparationError } from '../pilot/media-sanitize'
import type { CrewScope } from './crew-state'
import { mediaUrl, type createWhatsAppMediaReader, type WhatsAppMediaMessage } from './media'
import type { WhatsAppStore } from './store'

type Report = Extract<CrewAction, { kind: 'report' }>
export type CrewMediaReader = ReturnType<typeof createWhatsAppMediaReader>
export async function crewVideoReport(
  deps: HttpDeps,
  db: WhatsAppStore,
  read: CrewMediaReader | undefined,
  ticket: TicketState,
  scope: CrewScope,
  phone: string,
  at: number,
  source: WhatsAppMediaMessage,
  action: Report | undefined,
  receipt: (action: CrewAction) => string,
  current: () => boolean,
) {
  if (
    !current() ||
    !['accepted', 'scheduled', 'awaiting_follow_up'].includes(ticket.status) ||
    ticket.caseIds.length !== 1
  )
    return source.message_type === 'video'
      ? 'Das Video lässt sich gerade keinem einzelnen angenommenen Auftrag zuordnen.'
      : undefined
  const previous = db.crew.reportPart(phone, scope, +deps.clock.now())
  if (previous && previous.at > at)
    return 'Es liegt bereits eine neuere Rückmeldung vor. Bitte antworte auf den aktuellen Auftrag.'
  let clip = source.message_type === 'video' ? source : undefined
  if (clip) {
    const url = clip.video?.url && mediaUrl(clip.video.url)
    if (!url) return 'Das Video konnte ich nicht öffnen. Bitte sende es als WhatsApp-Video erneut.'
    const caption=clip.video?.caption?.trim() ?? ''
    const cover=/^(?:(?:hier(?: ist| kommt)? |anbei )?(?:(?:das|mein|unser|the) )?(?:reparatur|einsatz)?video|here(?:'s| is) the video)[.! ]*$/iu
    if (!action && (!caption || cover.test(caption)) && previous?.part.kind==='report') action=previous.part
    if (!action) {
      db.crew.stageReportPart(phone, scope, { kind: 'video', messageId: clip.message_uuid, url: url.href }, at)
      return 'Dein Video ist für diesen Auftrag vorgemerkt. Wie ist die Arbeit ausgegangen? Beschreibe kurz, was erledigt ist oder noch fehlt.'
    }
  } else if (previous?.part.kind === 'video') {
    clip = { message_type: 'video', message_uuid: previous.part.messageId, video: { url: previous.part.url } }
  }
  if (!action) return
  if (!clip) {
    if (action.outcome !== 'done' || !requiresCompletionVideo(ticket)) return
    db.crew.stageReportPart(phone, scope, action, at)
    return 'Dein Bericht ist vorgemerkt. Für den Abschluss fehlt ein geprüftes Video. Schick das Reparaturvideo hier in den Chat.'
  }
  if (!read) return 'Der Videoempfang ist gerade nicht verfügbar. Bitte versuche es später erneut.'
  const allowed = () => current() && deps.engine.world().tickets[ticket.id]?.caseIds[0] === ticket.caseIds[0]
  const file = await read(clip, allowed, reportVideoLimit)
  if (!allowed()) return 'Der Auftrag hat sich inzwischen geändert. Bitte prüfe die aktuelle Zuweisung.'
  if (file.status === 'retry') throw Error('Crew video download unavailable')
  const invalid = 'Das Video konnte nicht geprüft werden. Bitte sende einen kurzen Clip als WhatsApp-Video erneut.'
  if (file.status !== 'ready') return invalid
  let prepared
  try {
    prepared = await prepareRepairImport(file.bytes, file.mime, AbortSignal.timeout(90_000))
  } catch (error) {
    if (error instanceof MediaPreparationError && [400, 413, 415, 422].includes(error.status)) return invalid
    throw error
  }
  if (!allowed()) return 'Der Auftrag hat sich inzwischen geändert. Bitte prüfe die aktuelle Zuweisung.'
  const stored = await saveReportVideo(deps, ticket.caseIds[0]!, prepared)
  try {
    await submitCrewAction(deps, scope.member, ticket.id, action, receipt(action), allowed, stored.id)
    if (!deps.engine.world().tickets[ticket.id]?.reports.some((r) => r.details.proofMediaIds?.includes(stored.id)))
      return 'Die Rückmeldung wurde nicht übernommen. Bitte prüfe den aktuellen Stand des Auftrags.'
    db.crew.clearReportPart(phone, scope, at)
    return action.outcome === 'done'
      ? 'Bericht und Video sind im Auftrag. Die Bestätigung des Gasts steht aus.'
      : 'Bericht und Video sind im Auftrag gespeichert.'
  } finally {
    if (!deps.engine.world().tickets[ticket.id]?.reports.some((r) => r.details.proofMediaIds?.includes(stored.id)))
      await deps.media.delete(stored.id)
  }
}

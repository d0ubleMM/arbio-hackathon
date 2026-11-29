import type { HttpDeps, TicketState } from '@core/contracts'
import { currentCrewVisit, listCrewVisitEvidence } from '../crew/visit-evidence'
import { submitCrewVisitUpload } from '../crew/visit-upload'
import { InvalidMedia } from '../pilot/media'
import { PhotoPreparationBusy } from '../engine/io/photo-capacity'
import { MediaPreparationError } from '../pilot/media-sanitize'
import { RepairVideoError } from '../pilot/repair-video'
import type { CrewMessage } from './crew'
import type { CrewScope, PendingVisitPhoto } from './crew-state'
import type { CrewMediaReader } from './crew-video'
import { crewText } from './crew-language'
import { mediaUrl, type WhatsAppMediaMessage } from './media'
import type { WhatsAppStore } from './store'

export const visitMediaHelp =
  'Einsatzfoto oder Video: Sende es mit „Vorher: Waschbecken“, „Verlauf: Waschbecken“ oder „Nachher: Waschbecken“. Ergänze eine Beschreibung nach | oder beim Foto „| Sprachnotiz“.'
const noVisit =
  'Schreibe „Aufträge“ und antworte auf den angenommenen Auftrag. Geh bei einem Auftrag mit mehreren Fällen ins Crew-Portal und wähle den Fall.'
const phases = {
  vorher: 'before',
  before: 'before',
  verlauf: 'progress',
  progress: 'progress',
  nachher: 'after',
  after: 'after',
} as const
type Reply = { text: string; scope?: CrewScope }
const normal = (s: string) => s.trim().normalize('NFC').toLocaleLowerCase('de')

export async function crewVisitEvidenceTurn(
  deps: HttpDeps,
  db: WhatsAppStore,
  read: CrewMediaReader | undefined,
  message: CrewMessage,
  captured: CrewScope,
  ticket: TicketState,
  selected: () => boolean,
): Promise<Reply | undefined> {
  const kind = message.message_type
  const answering = !!captured.voicePhoto && !!message.context?.message_uuid && (kind === 'audio' || kind === 'text')
  const caption = kind === 'image' || kind === 'video' ? (message[kind]?.caption?.trim() ?? '') : ''
  const match = /^(vorher|before|verlauf|progress|nachher|after)\s*:\s*([^|\n]{1,120}?)(?:\s*\|\s*([\s\S]*))?$/iu.exec(
    caption,
  )
  if (!answering && !match) return kind === 'image' ? { text: visitMediaHelp } : undefined
  const caseId = ticket.caseIds.length === 1 ? ticket.caseIds[0] : undefined
  const scope = caseId && currentCrewVisit(deps, captured.member, ticket.id, caseId)
  if (!selected() || !scope || scope.visitId !== captured.evidenceVisitId) return { text: noVisit }
  const authorized = () =>
    selected() && currentCrewVisit(deps, captured.member, ticket.id, scope.caseId)?.visitId === scope.visitId
  const now = +deps.clock.now()
  let source: WhatsAppMediaMessage = message
  let photo: PendingVisitPhoto
  let description: string | undefined
  if (answering) {
    const saved = db.crew.visitPhoto(message.from, captured.voicePhoto!, captured, now)
    if (!saved) return { text: 'Das Foto ist abgelaufen oder der Einsatz hat sich geändert. Sende das Foto erneut.' }
    photo = saved
    source = { message_uuid: captured.voicePhoto!, message_type: 'image', image: { url: saved.url } }
    if (kind === 'text') description = message.text?.trim()
  } else {
    const subject = String(crewText(deps, ticket, match![2]!.trim())).trim()
    if (!subject || (kind !== 'image' && kind !== 'video')) return { text: visitMediaHelp }
    const url = mediaUrl(message[kind]?.url ?? '')
    if (!url) return { text: 'Bitte sende das Foto oder Video erneut als WhatsApp-Medium.' }
    const phase = phases[normal(match![1]!) as keyof typeof phases]
    photo = { url: url.href, phase, subject }
    if (phase === 'after') {
      if (kind !== 'image') return { text: 'Sende für den Vorher-Nachher-Vergleich ein Foto derselben Stelle.' }
      const candidates = listCrewVisitEvidence(deps, scope).filter(
        (e) =>
          e.kind === 'photo' &&
          e.phase === 'before' &&
          normal(e.subject) === normal(subject) &&
          (!captured.beforePhotoId || e.mediaId === captured.beforePhotoId),
      )
      if (candidates.length !== 1)
        return {
          text: 'Antworte mit dem Nachher-Foto auf die Bestätigung des passenden Vorher-Fotos und verwende dasselbe Motiv.',
        }
      photo.subject = candidates[0]!.subject
      photo.beforeMediaId = candidates[0]!.mediaId
    }
    description = match![3]?.trim()
    if (kind === 'image' && /^(sprachnotiz|sprachnachricht|voice note)$/iu.test(description ?? '')) {
      db.crew.rememberVisitPhoto(message.from, message.message_uuid, captured, photo, now)
      return {
        text: 'Antworte direkt auf diese Nachricht mit deiner gesprochenen oder geschriebenen Bildbeschreibung.',
        scope: { ...captured, beforePhotoId: undefined, voicePhoto: message.message_uuid },
      }
    }
  }
  if (!read) return { text: 'Der Medienempfang ist gerade nicht verfügbar.' }
  const file = await read(source, authorized, 16 * 1024 * 1024)
  if (!authorized()) return { text: noVisit }
  if (file.status === 'retry') throw Error('Crew visit media download unavailable')
  if (file.status !== 'ready') return { text: 'Die Datei konnte nicht gelesen werden. Bitte sende sie erneut.' }
  const audio = answering && kind === 'audio' ? await read(message, authorized, 3 * 1024 * 1024) : undefined
  if (!authorized()) return { text: noVisit }
  if (audio?.status === 'retry') throw Error('Crew visit voice download unavailable')
  if (audio && audio.status !== 'ready')
    return { text: 'Die Sprachnotiz konnte nicht gelesen werden. Antworte erneut auf die Bildanfrage.' }
  try {
    const result = await submitCrewVisitUpload(
      deps,
      {
        scope,
        requestId: source.message_uuid,
        phase: photo.phase,
        subject: photo.subject,
        beforeMediaId: photo.beforeMediaId,
        text: description,
        media: { kind: source.message_type === 'image' ? 'photo' : 'video', bytes: file.bytes, mime: file.mime },
        ...(audio?.status === 'ready' ? { voice: { bytes: audio.bytes, mime: audio.mime } } : {}),
        language: 'de',
      },
      authorized,
    )
    if (!authorized() || (!result.ok && result.reason === 'forbidden')) return { text: noVisit }
    if (!result.ok)
      return { text: 'Der Beleg wurde nicht übernommen. Prüfe Motiv, Vorher-Foto und den aktuellen Einsatz.' }
    const confirmation: CrewScope = { ...captured, voicePhoto: undefined, beforePhotoId: undefined }
    if (photo.phase === 'before' && result.evidence.kind === 'photo')
      confirmation.beforePhotoId = result.evidence.mediaId
    return {
      text:
        'Der Beleg ist im Auftrag gespeichert.' +
        (confirmation.beforePhotoId ? ' Antworte für das Nachher-Foto direkt auf diese Nachricht.' : ''),
      scope: confirmation,
    }
  } catch (error) {
    if (error instanceof PhotoPreparationBusy || (error instanceof MediaPreparationError && error.status === 429))
      return {text:'Die Medienverarbeitung ist gerade ausgelastet. Bitte warte kurz und sende den Beleg erneut.'}
    if (
      (error instanceof MediaPreparationError || error instanceof RepairVideoError || error instanceof InvalidMedia) &&
      [400, 413, 415, 422].includes(error.status)
    )
      return { text: 'Die Datei konnte nicht verarbeitet werden. Bitte sende sie erneut.' }
    throw error
  }
}

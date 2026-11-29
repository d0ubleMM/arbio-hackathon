import { isCrewReviewRoom, type CrewReviewRoom } from '../../core/contracts/crew-evidence'
import { createHash } from 'node:crypto'
import { asId, type CrewEvidencePhase, type CrewVisitScope, type HttpDeps, type MediaId } from '@core/contracts'
import type { CrewVisitProcessing } from '../../core/contracts/crew-visit-processing'
import { createFfmpegTools } from '../engine/io/media-tools'
import { prepareStoredPhoto } from '../engine/io/photo-metadata'
import { MediaPreparationError, sanitizePilotMedia } from '../pilot/media-sanitize'
import { prepareRepairImport, repairImportMaxBytes } from '../pilot/repair-import'
import { processRepairVideo } from '../pilot/repair-video'
import { createUploadValidator } from '../security/upload-validator'
import { crewAnalysisBudget } from './analysis-budget'
import { currentCrewVisit, findCrewVisitReceipt, listCrewVisitEvidence, saveCrewVisitEvidence, type CrewVisitEvidenceResult } from './visit-evidence'

const photoMax = 10 * 1024 * 1024
const audioMax = 3 * 1024 * 1024
const validator = createUploadValidator({ maxUploadBytes: photoMax })
const audioTools = createFfmpegTools()
type Attachment = { bytes: Uint8Array; mime: string }

export interface CrewVisitUpload {
  scope: CrewVisitScope
  requestId: string
  phase: CrewEvidencePhase
  subject: string
  guestReviewRoom?: CrewReviewRoom
  beforeMediaId?: MediaId
  text?: string
  media: Attachment & {kind: 'photo' | 'video'}
  voice?: Attachment
  language?: 'de' | 'en'
}

function validated(attachment: Attachment, kind: 'audio' | 'photo') {
  const result = validator.validate({ bytes: attachment.bytes, declaredMime: attachment.mime, kind })
  if (!result.ok) throw new MediaPreparationError(result.reason === 'too_large' ? 413 : 415)
  return result.mime
}

function sha(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function submitCrewVisitUpload(
  deps: HttpDeps, input: CrewVisitUpload, authorized: () => boolean,
  signal = AbortSignal.timeout(180_000), analysis: CrewVisitProcessing = deps.crewVisitAnalysis ?? {},
): Promise<CrewVisitEvidenceResult> {
  const {scope, media, voice, phase, beforeMediaId} = input
  const active = () => !signal.aborted && authorized() &&
    currentCrewVisit(deps, scope.contractorId, scope.ticketId, scope.caseId)?.visitId === scope.visitId
  const forbidden = { ok: false, reason: 'forbidden' } as const
  if (!active()) return forbidden
  if (input.guestReviewRoom !== undefined && (!isCrewReviewRoom(input.guestReviewRoom) || phase !== 'before' || media.kind !== 'photo')) return {ok:false, reason:'invalid'}
  if (!input.subject.trim() || input.subject.length > 120 || !input.requestId || input.requestId.length > 128 ||
    (input.text?.length ?? 0) > 1500 || !['before','progress','after'].includes(phase) ||
    (phase === 'after') !== !!beforeMediaId || (phase === 'after' && media.kind !== 'photo') ||
    (voice && media.kind !== 'photo')) return {ok:false, reason:'invalid'}
  if (media.bytes.length > (media.kind === 'photo' ? photoMax : repairImportMaxBytes) || (voice && voice.bytes.length > audioMax)) throw new MediaPreparationError(413)
  const cs = deps.engine.world().cases[scope.caseId]!
  const redact = deps.redactor?.forReservation(cs.reservationId)
  if (!redact) throw new MediaPreparationError(503)
  const clean = (s: string | undefined, limit: number) => s ? String(redact(s)).trim().slice(0,limit) : undefined
  const subject = clean(input.subject, 120)!
  const fingerprint = sha(JSON.stringify([phase,input.subject,input.text ?? '',beforeMediaId ?? '',media.kind,media.mime,sha(media.bytes),voice?.mime,voice && sha(voice.bytes),...(input.guestReviewRoom ? [input.guestReviewRoom] : [])]))
  const receipt = findCrewVisitReceipt(deps,{scope,requestId:input.requestId,fingerprint,phase,subject,beforeMediaId})
  if (receipt) return receipt
  if (beforeMediaId && !listCrewVisitEvidence(deps, scope).some(e => e.mediaId === beforeMediaId && e.kind === 'photo' && e.phase === 'before' && e.subject === subject))
    return {ok:false, reason:'conflict'}
  if (!crewAnalysisBudget(deps.engine).take(scope.contractorId).ok) throw new MediaPreparationError(429)
  const language = input.language ?? (cs.language.startsWith('de') ? 'de' : 'en')
  let transcript: string | undefined
  let visualSummary: string | undefined
  let preparedVoice: Attachment | undefined
  let prepared: Attachment & {kind: 'photo' | 'video'; durationSeconds?: number}
  if (media.kind === 'photo') {
    const detected = validated(media,'photo')
    const source = detected === 'image/heic' || detected === 'image/heif'
      ? await prepareStoredPhoto(media.bytes,detected) : {mime:detected,bytes:media.bytes}
    if (!source || (source.mime !== 'image/jpeg' && source.mime !== 'image/png')) throw new MediaPreparationError(415)
    if (!active()) return forbidden
    const mime = source.mime
    const bytes = await sanitizePilotMedia(Buffer.from(source.bytes),mime,signal)
    if (!active()) return forbidden
    prepared = {kind:'photo',bytes,mime}
    if (voice) {
      const audio = await audioTools.extractAudio({bytes:voice.bytes,mime:validated(voice,'audio'),maxSeconds:61})
      if (!active()) return forbidden
      if (!audio.ok) throw new MediaPreparationError(audio.reason === 'unavailable' ? 503 : 415)
      if (audio.bytes.length > 60 * 32_000 + 4096) throw new MediaPreparationError(413)
      preparedVoice = {bytes:audio.bytes,mime:audio.mime}
      if (analysis.speechToText) {
        const result = await analysis.speechToText.transcribe({audio:audio.bytes,mime:audio.mime,languageHint:language}).catch(() => undefined)
        transcript = clean(result?.text, 8000)
      }
    }
    if (!active()) return forbidden
    if (analysis.photo) {
      const photo = {mediaId:asId<MediaId>(sha(bytes)),bytes,mime}
      const narration = redact([subject, input.text, transcript].filter(Boolean).join('\n'))
      visualSummary = clean(await analysis.photo({photo,phase,narration,language,signal,active}).catch(() => undefined),8000)
    }
  } else {
    const clip = await prepareRepairImport(Buffer.from(media.bytes),media.mime,signal)
    if (!active()) return forbidden
    prepared = {kind:'video',...clip}
    const result = await processRepairVideo({...clip,language,workPhase:phase,signal,visual:analysis.video,mayAnalyzeFrame:active,
      onTranscript: text => { transcript = clean(text,8000) }})
    visualSummary = clean(result.visual?.observations.map(o => Math.round(o.atSeconds) + 's · ' + o.label).join('\n'),8000)
  }
  if (!active()) return forbidden
  const compare = analysis.compareCleaningPair
  return saveCrewVisitEvidence(deps,{scope,requestId:input.requestId,fingerprint,phase,subject,beforeMediaId,guestReviewRoom:input.guestReviewRoom,
    description:clean(input.text,1500),transcript,visualSummary,media:prepared,voice:preparedVoice},active,
    compare && deps.engine.world().tickets[scope.ticketId]?.team === 'cleaning' ? async (before,current,stillCurrent) => {
      const result = await compare({reference:{bytes:before.bytes,mime:before.mime,mediaId:before.evidence.mediaId},
        current,referencePurpose:'before_work',language,signal,active:stillCurrent}).catch(() => undefined)
      if (!result || !stillCurrent()) return
      return {...result,observation:clean(result.observation,2000) ?? '',nextView:clean(result.nextView,2000)}
    } : undefined)
}

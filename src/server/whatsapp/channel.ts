import { detectGuestEmergency, guestEmergencyGuidance } from '@core/guest-emergency'
import { completionReply, requestsWorkCheckRenewal, WORK_CHECK_UNAVAILABLE } from '@core/guest-turns'
import { guestAnswers, isGuestDecision } from './guest-answers'
import { guestAnswerTurns, mayContainGuestCode, publicPartOfCodeMessage } from './guest-answer-turn'
import { guestCodeSpool } from './guest-code-spool'
import { compensationOffer } from './guest-compensation'
import type { CallbackNotice } from '../phone-handoff'
import {
  asId,
  type CaseId,
  type CaseState,
  type EventEnvelope,
  type EventPayload,
  type EventStore,
  type GuestCaseView,
  type HttpDeps,
  type MessageId,
  type NewEvent,
  type Reservation,
  type ReservationId,
  type ServiceReplyContext,
  type TicketId,
} from '@core/contracts'
import { guestOwnsCase } from '@core/guest-access'
import { firstVisualReport, visualCallStep } from '@core/decision/visual-intake'
import { pick } from '@shared/i18n'
import { liveCaseAccessible } from '@core/live-access'
import { hasWithdrawnServiceContact, interpretServiceReply, isServiceFaultReply, serviceBookingAllows, serviceContactPreference, serviceReplyContext, serviceReplyTo } from '@core/service-recovery/state'
import { hasServiceCallback } from '@core/service-recovery/service'
import { DESK_PLAYBOOK, fieldWorkComplete } from '@core/ticket-desk'
import { compensationRequestTurn, currentCompensationEntry, currentServiceVoucher, requestReference } from '@core/compensation-request'
import { arrivalReply, currentArrivalNotice, reviewVisitDelivery, looksLikeVisitReply } from '../crew/arrival'
import { viewDeps } from '../http/guards'
import { callbackNotice, fingerprint, type Peer, type WhatsAppStore } from './store'
import { SendError, type WhatsAppConfig } from './provider'
import { guestMediaReceipt } from '../engine/media-budget'
import { whatsAppMediaMessageId } from './media'

import { videoRequestRef, type guestVideo } from './guest-video'
import { classifyGuestTurn } from '../voice-handover/interpret'
import { verificationCommand } from './guest-verification'
import { whatsAppCallLink } from '../phone-handoff/agent-room'
import { callbackCode, guestContact, repeatsCameraLink } from './contact'
import {createCrewChat,type CrewTools} from './crew'
import type {CrewScope} from './crew-state'

type Hooks = {
  browserAssistant?: boolean
  directVoice?: boolean
  video?: ReturnType<typeof guestVideo>
  crewTools?:CrewTools
  phone?: (id: CaseId, sender: string, callback?: {requestId:string}) => Promise<string | undefined>
  phoneControls?: Pick<ReturnType<typeof import('../phone-handoff').createCasePhoneHandoff>, 'callbackControl' | 'currentCallbackNotice'> & Partial<Pick<ReturnType<typeof import('../phone-handoff').createCasePhoneHandoff>, 'pendingCallback'>>
  agentRooms?: import('../phone-handoff/agent-room').WhatsAppAgentCalls
  attach?: (
    id: CaseId,
    message: Inbound,
    stillPaired: () => boolean,
    serviceReply?: ServiceReplyContext,
  ) => Promise<{ status: 'attached' | 'retry' | 'rejected' }>
}
// Keep private call credentials out of incident reports, captions and message spools.
function hideCallLinks(text: string) {
  return text.replace(/(?:https?:\/\/)?call\.whatsapp\.com\/(?:voice|video)\/[A-Za-z0-9_-]+(?:[?/#][^\s<>]*)?/gi, '[WhatsApp]')
}
type Attachment = { url: string; caption?: string }
type Inbound = {
  from: string
  context?: { message_uuid?: string }
  message_uuid: string
  text?: string
  message_type: string
  timestamp: string
  image?: Attachment
  audio?: Attachment
  video?: Attachment
}
function protectCaption<T extends Inbound>(message: T, guest: boolean, awaitingCode = false): T {
  const kind = message.message_type
  if (kind !== 'image' && kind !== 'audio' && kind !== 'video') return message
  const attachment = message[kind]
  if (!attachment?.caption) return message
  const withoutLink = hideCallLinks(attachment.caption)
  const caption = guest && mayContainGuestCode(withoutLink, awaitingCode) ? publicPartOfCodeMessage(withoutLink) : withoutLink
  return caption === attachment.caption ? message : { ...message, [kind]: { ...attachment, caption } }
}
const day = 86_400_000
const cameraLabel = (language: string) => language.startsWith('de') ? 'Live-Kamera öffnen: ' : 'Open the live camera: '
// Before invitations were tagged, the outbox contained the complete generated link.
const legacyCameraLink = /^(?:Live-Kamera öffnen: |Open the live camera: )https?:\/\/[^\s/]+\/c\/[\w-]+\/case\/([\w-]+)\?live=1$/u
const yes = /^(?:ja|yes|passt|behoben|fixed|gelöst|geloest|bestätigen|confirm|works)[.! ]*$/iu
const no = /^(?:nein|no|noch nicht|not fixed|nope)[.! ]*$/iu
const servicePrefix = 'service/'
const serviceKey = (phase: string, at: string) => servicePrefix + phase + '/' + at
function preferredCallbackChoice(reply: ReturnType<typeof interpretServiceReply>): boolean {
  return reply === 'asap' || reply === 'decline'
}
function currentServiceKey(c: CaseState): string | undefined {
  const follow = serviceReplyContext(c)
  if (follow) return serviceKey(follow.phase, follow.at)
}
export function createGuestWhatsApp(
  deps: HttpDeps,
  store: EventStore,
  db: WhatsAppStore,
  cfg: Pick<WhatsAppConfig, 'sandbox'|'testPhone'|'testStay'|'testLanguage'|'joinPhrase'|'crewPhones'|'nativeCalling'>,
  send: (phone: string, body: string, reference: string) => Promise<string>,
  hooks: Hooks = {},
) {
  const { directory, engine } = deps
  const crew=createCrewChat(deps,db,cfg.crewPhones ?? new Map(),hooks.crewTools)
  const now = () => +deps.clock.now()
  const decisions = guestAnswers(deps)
  const answerTurn = guestAnswerTurns(deps, db, valid)
  const codeSpool = guestCodeSpool(deps.config.secrets.app)
  function valid(id: ReservationId, guest: string, at = now()) {
    const r = directory.getReservation(id)
    return (
      !!r &&
      r.guestId === guest &&
      r.status !== 'cancelled' &&
      Number.isFinite(Date.parse(r.checkOut)) &&
      Date.parse(r.checkOut) + day > at
    )
  }
  function pendingCallback(id: ReservationId): boolean {
    const pending = hooks.phoneControls?.pendingCallback
    const stay = directory.getReservation(id)
    if (!pending || !stay) return false
    return Object.values(engine.world().cases).some(c => {
      if (c.channel !== 'whatsapp' || c.unitId !== stay.unitId || !guestOwnsCase(c, stay)) return false
      const linked = db.destination(c.id, Number.MAX_SAFE_INTEGER)
      return !!linked && linked.stay === id && linked.guest === stay.guestId &&
        pending(c.id, linked.phone)
    })
  }

  function web(id: ReservationId, caseId: CaseId) {
    const token = deps.tokens.issueGuestToken(id).token
    return new URL(
      '/c/' + encodeURIComponent(token) + '/case/' + encodeURIComponent(caseId),
      deps.config.publicBaseUrl,
    ).href
  }
  function offerCamera(cs: CaseState, phone: string, turnId: string, introduction = '') {
    if (!hooks.video || !deps.config.features.liveInspection || !liveCaseAccessible(cs, directory, deps.clock.now())) return false
    // The same signed turn and its decision share an outbox row. Only the sender mints the private call link.
    db.enqueue('live-link:' + cs.id + ':' + turnId, phone, cs.reservationId, introduction, cs.id, null, undefined, 'live')
    return true
  }
  function cameraCases(stay: Reservation, at: number) {
    return Object.values(engine.world().cases).filter(cs => cs.guestId === stay.guestId && cs.reservationId === stay.id &&
      Date.parse(cs.openedAt) <= at && liveCaseAccessible(cs, directory, deps.clock.now()))
  }

  // The previous offer may belong to an ordinary web case with no row in the WhatsApp chats table.
  function cameraRequestCase(cases: CaseState[], peer: Peer, at: number, repeat: boolean, quote?: string, promptCase?: CaseId) {
    if (!quote && !repeat && cases.length > 1) return null
    const offers = db.cameraOffers(peer.phone, peer.stay, at, quote)
    if (quote) return cases.find(cs => cs.id === (offers[0] ?? promptCase)) ?? null
    if (repeat && offers.length) {
      const active = cases.filter(cs => offers.includes(cs.id))
      // Never substitute a different older case for a closed latest offer.
      return active.length === 1 && active[0]!.id === offers[0] ? active[0] : null
    }
    if (cases.length > 1) return null
    const only = cases[0]
    if (only && db.destination(only.id, Number.MAX_SAFE_INTEGER)?.phone !== peer.phone) return only
    // First contact with a WhatsApp case uses the regular intake and ticket workflow.
    return undefined
  }

  function cameraChoiceMessage(stay: Reservation, ids: CaseId[], offset: number) {
    const preferred = cfg.sandbox && cfg.testStay === stay.id ? cfg.testLanguage : undefined
    const de = (preferred ?? directory.getGuest(stay.guestId)?.language ?? 'de').startsWith('de')
    const available = new Map(cameraCases(stay, now()).map(cs => [cs.id, cs]))
    const options: string[] = []
    for (const [index,id] of ids.entries()) {
      const cs = available.get(id)
      if (!cs || !hooks.video || !deps.config.features.liveInspection) continue
      const view = deps.core.visibility.guestCase(engine.world(), cs.id, viewDeps(deps))
      const first = view.messages.find(m => m.from === 'guest' && m.text.trim())?.text ?? ''
      const title = first && !mayContainGuestCode(first) && !/https?:\/\//i.test(first) ? first : view.headline
      const label = deps.redactor!.forReservation(stay.id)(title).replace(/\s+/g, ' ').slice(0, 80)
      options.push((offset + index + 1) + '. ' + label)
    }
    if (!options.length) return de ? 'Für dieses Anliegen ist die Kamera nicht mehr verfügbar. Schreib uns hier, wobei du Hilfe brauchst.' :
      'The camera is no longer available for that issue. Tell us here what you need help with.'
    const example = options[0]!.split('.')[0]
    return (de ? 'Für welches Anliegen brauchst du die Kamera? Antworte mit „Video“ und der Nummer, zum Beispiel „Video ' + example + '“.' :
      'Which issue do you need the camera for? Reply with “Video” and its number, for example “Video ' + example + '”.') + '\n\n' + options.join('\n')
  }

  function askKey(ask:GuestCaseView['pendingAsk'],cs:CaseState) {
    if (ask?.kind === 'resolution') return 'resolution/'+(ask.checkId ?? cs.resolution.checkSentAt)
    if (ask?.kind === 'plan') return 'plan/'+ask.planId+'/'+ask.version
    if (ask?.kind === 'self_help_result') return 'self-help/'+ask.stepId+'/'+cs.selfHelp.at(-1)?.attempt+'/'+cs.selfHelp.at(-1)?.at
    return undefined
  }
  function matchesAsk(key: string, ask: GuestCaseView['pendingAsk'], cs: CaseState): boolean {
    if (key === askKey(ask, cs)) return true
    // Outbox rows written by earlier versions used the clock. Honour an unambiguous earlier delivery.
    if (ask?.kind !== 'resolution' || !ask.checkId || key !== 'resolution/'+cs.resolution.checkSentAt) return false
    const checks = engine.eventsOfCase(cs.id).filter(e => e.payload.type === 'resolution.check_sent' && e.at === cs.resolution.checkSentAt)
    return checks.length === 1 && checks[0]?.id === ask.checkId
  }
  function prompt(view: GuestCaseView, cs: CaseState) {
    const ask = view.pendingAsk
    const de = cs.language.startsWith('de')
    if (!ask) return
    const decision = decisions.question(cs,view)
    if (decision) return decision.text
    if (ask.kind === 'self_help_result' || ask.kind === 'resolution')
      return ask.question + (de ? ' (Ja/Nein)' : ' (Yes/No)')
    return undefined
  }
  function incidentText(m: Inbound): string {
    if (m.message_type === 'text') return m.text ?? ''
    if (m.message_type === 'image' || m.message_type === 'audio' || m.message_type === 'video') return m[m.message_type]?.caption ?? ''
    return ''
  }

  function emergencyReply(m: Inbound, paired: Peer | undefined, at: number, ref: string) {
    if (crew.member(m.from)) return
    const text = incidentText(m)
    const danger = detectGuestEmergency(text)
    if (!danger) return
    const stayId = paired?.stay ?? (cfg.sandbox && cfg.testPhone === m.from ? cfg.testStay : undefined)
    const stay = stayId && directory.getReservation(asId<ReservationId>(stayId))
    const booking = stay && valid(stay.id, paired?.guest ?? stay.guestId, at) ? stay : undefined
    const unit = booking && directory.getUnit(booking.unitId)
    const country = unit && directory.getBuilding(unit.buildingId)?.address.country
    return { key: 'emergency:wa-' + ref.slice(0, 40), phone: m.from,
      text: guestEmergencyGuidance(danger.kind, danger.language, country), until: Math.min(now(), at) + day }
  }

  function receive(m: Inbound) {
    const at = Date.parse(m.timestamp)
    if (cfg.sandbox && cfg.testPhone && m.from !== cfg.testPhone && !crew.member(m.from)) return
    if (!Number.isFinite(at) || at > now() + 300_000 || at < now() - day) return
    const crewScope=crew.capture(m)
    const paired = db.peer(m.from)
    const ref = fingerprint(m.from + '|' + m.message_uuid)
    const received = now()
    const seen = paired && db.prompt(m.from,paired.stay,Math.min(at,received),m.context?.message_uuid)
    const awaitingCode = seen?.askKey?.startsWith('verification/') || (!!m.context?.message_uuid && !seen)
    const callLink = !crewScope && m.text && whatsAppCallLink(m.text)
    const safeText = callLink ? m.text : m.text && hideCallLinks(m.text)
    const privateText = !crewScope && m.message_type === 'text' && safeText && (callLink || mayContainGuestCode(safeText,awaitingCode))
    db.accept(
      ref,
      JSON.stringify({ ...protectCaption(m, !crewScope, awaitingCode), text:safeText, ...(privateText ? {text: undefined, sealedCode: codeSpool.seal(safeText!,ref)} : {}),
        decisionPrompt: seen?.delivered ? seen.ref : null, ...(crewScope ? {crewScope} : {}), ...(paired ? { acceptedStay: paired.stay, acceptedGuest: paired.guest } : {}) }),
      received, emergencyReply(m, paired, at, ref),
    )
  }
  async function ingest(m: Inbound & { crewScope?:CrewScope; acceptedStay?: string; acceptedGuest?: string; decisionPrompt?: string | null; sealedCode?: string }, acceptedAt: number) {
    const from = m.from,
      ts = Date.parse(m.timestamp)
    if(m.crewScope) return crew.ingest(m,m.crewScope)
    // An enrollment change cannot reinterpret an already accepted guest message as a crew command.
    if(crew.member(from))return
    m = protectCaption(m, true)
    const acceptedFor = (stay: ReservationId, guest: string) => valid(stay, guest, acceptedAt)
    const reception = fingerprint(from + '|' + m.message_uuid)
    const messageId = asId<MessageId>('wa-' + reception.slice(0, 40))
    const reply = (s: string, p?: Peer, cs?: CaseId, key?:string, notice?:CallbackNotice) =>
      db.enqueue('reply:' + reception, from, p?.stay ?? '', s, cs ?? null,null,undefined,key,notice)
    const rawText = m.message_type === 'text' ? ((m.sealedCode ? codeSpool.open(m.sealedCode,reception) : m.text)?.trim() ?? '') : ''
    // Pending rows can predate the encrypted inbox. Apply the same disclosure rules on replay.
    const roomLink = whatsAppCallLink(rawText)
    const receivedText = roomLink ? rawText : hideCallLinks(rawText)
    const privateCode = !roomLink && (!!m.sealedCode || mayContainGuestCode(receivedText))
    const publicReport = privateCode ? publicPartOfCodeMessage(receivedText) : undefined
    const original = roomLink ? '' : (publicReport ?? receivedText)
    if (cfg.sandbox && cfg.testPhone && from !== cfg.testPhone) return
    const urgent = detectGuestEmergency(original || incidentText(m))
    if (cfg.sandbox && cfg.joinPhrase && original.toLowerCase() === cfg.joinPhrase.toLowerCase()) return
    const start = /^START[ \t]+([A-Za-z0-9_-]{20,90})(?:\r?\n([^\r\n]+))?$/i.exec(original)
    const videoRef = videoRequestRef(start?.[2] ?? original)
    if (start && (!start[2] || videoRef)) {
      await captureEvents()
      const ok = db.bind(start[1], from, acceptedAt, acceptedFor, db.cursor())
      if (!ok || !videoRef) {
        reply(
          ok
            ? 'Arbio · Deine Buchung ist verbunden. Was ist passiert? / Your stay is connected. How can we help?'
            : 'Bitte nutze den aktuellen WhatsApp-Link deiner Buchung. / Please use the current WhatsApp link for your stay.',
          db.peer(from),
        )
        return
      }
    }
    let p = db.peer(from)
    if (!p && cfg.sandbox && cfg.testPhone === from && cfg.testStay) {
      const r = directory.getReservation(asId<ReservationId>(cfg.testStay))
      if (r && acceptedFor(r.id, r.guestId)) {
        await captureEvents()
        db.bind(db.invite(r.id, r.guestId, acceptedAt), from, Math.min(acceptedAt, ts), acceptedFor, db.cursor())
        p = db.peer(from)
      }
    }
    if (!(start && videoRef) && m.acceptedStay && (m.acceptedStay !== p?.stay || m.acceptedGuest !== p?.guest)) return
    if (!p || !acceptedFor(p.stay, p.guest)) {
      if (urgent) {
        // A durable inbox row can predate the emergency outbox.
        if (!db.hasReply('emergency:' + messageId)) reply(guestEmergencyGuidance(urgent.kind, urgent.language))
        return
      }
      reply(
        'Arbio · Öffne bitte den WhatsApp-Link aus deiner Buchung, um deinen Aufenthalt zuzuordnen. / Please use the WhatsApp link for your booking.',
      )
      return
    }
    db.touch(from, ts)
    const peer = p
    if (m.message_type === 'audio' && deps.localSpeechAvailable === false) {
      const current = directory.getReservation(peer.stay)
      const de = current && directory.getGuest(current.guestId)?.language?.startsWith('de')
      reply(de ? 'Spracherkennung ist gerade nicht verfügbar. Bitte schreibe deine Nachricht hier.'
        : 'Voice transcription is unavailable. Please type your message here.', peer)
      return
    }
    const stay = directory.getReservation(peer.stay)!,
      unit = directory.getUnit(stay.unitId)
    if (!unit) throw Error('Reservation no longer has an apartment')
    if (videoRef) {
      const cs = hooks.video?.requestedCase(stay, videoRef)
      if (!cs || !offerCamera(cs, from, reception)) {
        reply((directory.getGuest(stay.guestId)?.language ?? 'de').startsWith('de')
          ? 'Für dieses Anliegen ist die Kamera nicht mehr verfügbar. Schreib uns hier, wobei du Hilfe brauchst.'
          : 'The camera is no longer available for that issue. Tell us here what you need help with.', peer)
      }
      return
    }
    const at = Math.min(ts, acceptedAt)
    const quoted = !!m.context?.message_uuid
    const choice = /^(?:(video)\s+)?([1-9]\d{0,3})[.!]?$/iu.exec(original)
    if (!urgent && choice && (choice[1] || quoted)) {
      const selected = db.cameraSelection(from, stay.id, at, Number(choice[2]), m.context?.message_uuid)
      if (selected || choice[1]) {
        const target = cameraCases(stay, at).find(cs => cs.id === selected?.caseId)
        if (!target || !offerCamera(target, from, messageId)) {
          const preferred = cfg.sandbox && cfg.testStay === stay.id ? cfg.testLanguage : undefined
          const de = (preferred ?? directory.getGuest(stay.guestId)?.language ?? 'de').startsWith('de')
          reply(de ? 'Diese Auswahl ist nicht mehr verfügbar. Schreib „Video“ für die aktuelle Auswahl.' :
            'That choice is no longer available. Send “Video” for the current options.', peer)
        }
        return
      }
    }
    const newIssue = !quoted && !privateCode && /^(?:(?:ein |mein )?neues (?:anliegen|problem)|ich habe (?:noch )?ein anderes problem|(?:a )?new (?:issue|problem)|i have (?:another|a different) (?:issue|problem))\s*[:,–—-]\s*\S/iu.test(original)
    const lastPrompt = newIssue ? undefined : db.prompt(from, stay.id, at, m.context?.message_uuid)
    const nativeCalling = Boolean(cfg.nativeCalling)
    const whatsAppAssistant = Boolean(hooks.agentRooms || hooks.directVoice)
    let contact = urgent ? undefined : guestContact(original, Boolean(whatsAppAssistant || nativeCalling || hooks.browserAssistant))
    if (contact === 'ai_call' && !whatsAppAssistant) {
      if (nativeCalling) contact = 'call'
      else if (hooks.browserAssistant) contact = 'video'
    }
    const quotedResend = contact === 'resend' && m.context?.message_uuid &&
      db.cameraOffers(from, stay.id, at, m.context.message_uuid).length > 0
    const video = !urgent && (roomLink?.mode === 'video' || contact === 'video' || contact === 'video_link' || !!quotedResend)
    if (video) {
      const cases = cameraCases(stay, at)
      const repeat = contact === 'video_link' && repeatsCameraLink(original)
      const target = cameraRequestCase(cases, peer, at, repeat, m.context?.message_uuid, lastPrompt?.caseId)
      if (target !== undefined) {
        if (!target || !offerCamera(target, from, messageId)) {
          // The outbox stores only the candidate IDs. The number stays bound to its original case across delivery retries.
          const ids = cases.map(c => c.id)
          for (let offset = 0; offset < Math.max(1, ids.length); offset += 8) {
            db.enqueue('camera-choice:' + reception + ':' + offset, from, stay.id,
              JSON.stringify(ids.slice(offset, offset + 8)), null, null, undefined, 'live-choice/'+reception+'/'+offset)
          }
        }
        return
      }
    }
    const histories = Object.values(engine.world().cases).filter(
      (c) =>
        guestOwnsCase(c, stay) &&
        c.channel === 'whatsapp' && (!video || Date.parse(c.openedAt) <= at) &&
        db.destination(c.id, Number.MAX_SAFE_INTEGER)?.phone === peer.phone,
    )
    const previous = histories.find((c) =>
      engine
        .eventsOfCase(c.id)
        .some((e) => e.payload.type === 'guest.message_received' && e.payload.messageId === messageId),
    )
    const promptCase = lastPrompt && histories.find(c => c.id === lastPrompt.caseId)
    const servicePrompt = lastPrompt?.askKey?.startsWith(servicePrefix) ? lastPrompt : undefined
    if (!urgent && servicePrompt && (quoted || servicePrompt.delivered && m.decisionPrompt === servicePrompt.ref) &&
        !privateCode && !verificationCommand(original) && !video) {
      const target = histories.find(c => c.id === servicePrompt.caseId)
      const context = target && serviceReplyContext(target, pendingCallback(stay.id))
      const intended = context && interpretServiceReply(context.phase, { text: original })
      const audio = quoted && m.message_type === 'audio' && hooks.attach
      // A signed quote binds a callback choice to the service offer. An unquoted decline leaves
      // an existing native invitation answerable through its own callback controls.
      const nativeInvite = !quoted && contact === 'cancel_callback' && histories.some(c =>
        c.status !== 'resolved' && db.callbackInvitation(from, stay.id, c.id, at))
      const preference = serviceContactPreference(original)
      const quotedReply = quoted ? interpretServiceReply('callback_offered', { text: original }) : undefined
      const faultWithPreference = isServiceFaultReply(intended ?? quotedReply) && preference !== undefined
      const standaloneWithdrawal = intended === 'opt_out'
      const serviceContact = preference === 'opt_out' || faultWithPreference || context?.phase === 'callback_offered' &&
        (intended === 'asap' || intended === 'decline' && !nativeInvite)
      const competing = histories.some(c => c.id !== target?.id && c.status !== 'resolved')
      const currentPrompt = target && currentServiceKey(target) === servicePrompt.askKey
      const preserveAsGuestMessage = (preference === 'opt_out' || faultWithPreference) && !currentPrompt
      const eligible = target && context && !preserveAsGuestMessage && (audio || intended !== undefined &&
        (!contact || serviceContact) &&
        (quoted || standaloneWithdrawal || !competing && (intended !== 'reported_fault' || faultWithPreference)) &&
        serviceReplyTo(target, { type: 'guest.message_received', caseId: target.id, messageId,
          text: original, via: 'chat', mediaIds: [], serviceReply: context }) !== undefined)
      if (target && context && eligible) {
        if (previous ||
            audio && guestMediaReceipt(engine.eventsOfCase(target.id), whatsAppMediaMessageId(m.message_uuid))) return
        const stillAuthorized = (current: CaseState | undefined) => {
          const paired = db.peer(from)
          return servicePrompt.delivered && !servicePrompt.ambiguous && m.decisionPrompt === servicePrompt.ref &&
            !!paired && paired.stay === peer.stay && paired.guest === peer.guest &&
            valid(paired.stay, paired.guest) && !!current && serviceBookingAllows(current, directory.getReservation(paired.stay)) &&
            currentServiceKey(current) === servicePrompt.askKey &&
            !!context.nativeCallbackPending === pendingCallback(stay.id)
        }
        const tryCase = () => {
          const instruction = target.language.startsWith('de') ? 'Bitte antworte auf die aktuelle Frage in deinem Fall: ' :
            'Please reply to the current question in your case: '
          reply(instruction + web(peer.stay, target.id), peer, target.id)
        }
        if (!stillAuthorized(target)) { tryCase(); return }
        if (audio) {
          const result = await audio(target.id, m, () => stillAuthorized(engine.world().cases[target.id]), context)
          if (result.status === 'retry') throw Error('Retry service audio attachment')
          if (result.status === 'rejected') tryCase()
        } else {
          const submitted = await engine.submit([{ actor: { kind: 'guest', reservationId: peer.stay },
            payload: { type: 'guest.message_received', caseId: target.id, messageId, text: original.slice(0, 4000),
              via: 'chat', mediaIds: [], serviceReply: context } }], current => stillAuthorized(current.cases[target.id]), { atomic: true })
          if (!submitted.length) throw Error('Service question changed during WhatsApp intake')
        }
        return
      }
      if (!quoted && competing && !preserveAsGuestMessage && !standaloneWithdrawal &&
          intended !== undefined && !isServiceFaultReply(intended) && (!contact || serviceContact)) {
        reply(target?.language.startsWith('de') ? 'Bitte antworte direkt auf die passende Frage.' :
          'Please use WhatsApp Reply on the question you are answering.', peer)
        return
      }
      const quotedCallback = quoted && servicePrompt.askKey?.startsWith(servicePrefix + 'callback_offered/') &&
        preferredCallbackChoice(quotedReply)
      if (!preserveAsGuestMessage && (quotedCallback || quoted && !contact && (audio || yes.test(original) || no.test(original) ||
          typeof interpretServiceReply('awaiting_rating', { text: original }) === 'object'))) {
        reply(target?.language.startsWith('de') ? 'Bitte antworte direkt auf unsere aktuelle Frage.' :
          'Please reply directly to our current question.', peer, target?.id)
        return
      }
    }
    // A substantive message written in reply to a delivered checkout prompt still belongs
    // to that conversation, even when it was not a rating or callback choice.
    const serviceThread = !urgent && servicePrompt?.delivered && !servicePrompt.ambiguous && m.decisionPrompt === servicePrompt.ref &&
      original && !privateCode && !contact && !yes.test(original) && !no.test(original) ? histories.find(c =>
        c.id === servicePrompt.caseId && serviceBookingAllows(c, stay) &&
        (quoted || c.status !== 'resolved' && currentServiceKey(c) === servicePrompt.askKey)) : undefined
    const prompted = serviceThread ?? (lastPrompt && !servicePrompt
      ? histories.find(c => c.id === lastPrompt.caseId && (c.status !== 'resolved' || !contact &&
          isGuestDecision(lastPrompt.askKey) && (currentServiceVoucher(c, 'offered') || currentServiceVoucher(c, 'accepted')) &&
          decisions.question(c)?.key === lastPrompt.askKey)) : undefined)
    const openCases = histories.filter(c => c.status !== 'resolved').sort((a, b) => b.lastSeq - a.lastSeq)
    const nativeCode = urgent ? undefined : callbackCode(receivedText)
    // A later service prompt does not erase the case binding of an in-flight phone invitation.
    const invited = !quoted && servicePrompt && (nativeCode || contact === 'cancel_callback')
      ? openCases.filter(c => db.callbackInvitation(from, stay.id, c.id, at)) : []
    // An explicit offer choice can still need clarification when a later checkout message arrived.
    const voucherCases = !quoted && !prompted && /^(?:accept|decline|annehmen|ablehnen)[.! ]*$/iu.test(original)
      ? histories.filter(c => currentServiceVoucher(c, 'offered') && decisions.question(c)?.key.startsWith('compensation/')) : []
    if (!previous && voucherCases.length > 1) {
      reply(voucherCases[0].language.startsWith('de') ? 'Bitte antworte direkt auf das passende Gutscheinangebot.' :
        'Please use WhatsApp Reply on the voucher offer you are answering.', peer)
      return
    }
    const active = previous ?? (newIssue ? undefined : prompted ?? (invited.length === 1 ? invited[0] : undefined) ??
      (voucherCases.length === 1 ? voucherCases[0] : openCases[0]))
    const caseId = active?.id ?? asId<CaseId>('case-wa-' + reception.slice(0, 30))
    const mediaKind =
      m.message_type === 'image' || m.message_type === 'audio' || m.message_type === 'video'
        ? m.message_type
        : undefined
    const caption = mediaKind ? m[mediaKind]?.caption?.trim() : undefined
    const preference = cfg.sandbox && from === cfg.testPhone && stay.id === cfg.testStay ? cfg.testLanguage : undefined
    const language =
      active?.language ??
      preference ??
      (/\b(?:ich|die|das|mein|hallo|anruf|rückruf|zurückrufen|anrufen|hilfe|kaputt|wasser|heizung)\b/i.test(original || caption || '')
        ? 'de'
        : (directory.getGuest(stay.guestId)?.language ?? 'en'))
    const de = language.startsWith('de')
    const roomRef = !urgent && lastPrompt?.askKey?.startsWith('agent-room/') && m.context?.message_uuid && lastPrompt.delivered
      ? lastPrompt.askKey.slice(11) : undefined
    if (roomRef && contact === 'resend' && prompted) {
      const ref = roomRef
      if (hooks.agentRooms?.invitation(prompted.id,from,ref))
        db.enqueue('agent-invite:'+ref+':'+reception,from,peer.stay,'',prompted.id,null,undefined,'agent-room/'+ref)
      else reply(de ? 'Diese Anrufeinladung ist abgelaufen. Frag hier nach einem neuen Anruf.' : 'That call invitation has expired. Ask for a new call here.',peer)
      return
    }
    if (roomRef && /^(ja|nein|yes|no)[.! ]*$/iu.test(receivedText)) {
      const accepted = !!prompted && hooks.agentRooms?.consent(prompted.id,from,roomRef,/^(ja|yes)/iu.test(receivedText), ts, acceptedAt)
      reply(accepted ? (de ? 'Deine Auswahl zur Mitschrift ist gespeichert.' : 'Your transcription choice has been saved.') :
        (de ? 'Diese Anrufeinladung ist abgelaufen.' : 'This call invitation has expired.'),peer)
      return
    }
    if (!urgent && hooks.directVoice && (contact === 'ai_call' || contact === 'call')) {
      reply(de ? 'Tippe oben in diesem WhatsApp-Chat auf den Hörer. Am Telefon kannst du zustimmen, mit Google Gemini zu sprechen.' : 'Tap the call icon in this WhatsApp chat. You can agree to speak to Google Gemini on the call.', peer)
      return
    }
    if (!urgent && (roomLink?.mode === 'voice' || contact === 'ai_call')) {
      if (!hooks.agentRooms) {
        reply(de ? 'Der KI-Anruf ist gerade nicht verfügbar. Schreib uns hier, wobei du Hilfe brauchst.' :
          'The AI call is currently unavailable. Tell us here how we can help.', peer)
        return
      }
      const open = histories.filter(c=>c.status!=='resolved' && Date.parse(c.openedAt)<=at)
      const target = quoted ? prompted : open.length===1 ? open[0] : undefined
      if (target) {
        const ref=hooks.agentRooms?.offer(target.id,from,roomLink?.mode??'voice',roomLink?.url)
        if (ref) {
          if (hooks.agentRooms.isWaiting?.(target.id,roomLink?.mode ?? 'voice')) return
          db.enqueue('agent-invite:'+ref+':'+reception,from,peer.stay,'',target.id,null,undefined,'agent-room/'+ref); return }
        if (!roomLink && hooks.agentRooms?.waitForLink(target.id,from,'voice')){
          reply(de ? 'Ich bereite den KI-Anruf vor. Du bekommst den WhatsApp-Anruflink hier.' : 'We’re setting up your AI call. Your WhatsApp call link will appear here.',peer,target.id)
          return
        }
      }
      reply(!target ? (de ? 'Beschreibe zuerst dein Anliegen oder antworte direkt auf die WhatsApp-Nachricht zum passenden Fall.' : 'Describe the issue first, or reply directly to the message about the correct case.') :
        (de ? 'Der KI-Anruf ist für diesen Fall gerade nicht verfügbar. Schreib uns hier weiter oder frag nach einem Mitarbeiter.' : 'The AI call is currently unavailable for this case. Continue in chat or ask to speak to the team.'),peer)
      return
    }
    const code = nativeCode
    const notice = prompted?.id === caseId ? lastPrompt?.callbackNotice : undefined
    // Other service messages may follow an invitation. A bare code still belongs to its own
    // delivered invitation. An explicit quote or a current booking verification always takes priority.
    const unquotedVerification = !quoted && active && code && !code.legacy &&
      decisions.question(active)?.key.startsWith('verification/')
    const standalonePin = !!code && !code.legacy && !lastPrompt?.askKey?.startsWith('verification/') && !unquotedVerification
    const invitation = !quoted && standalonePin && active ? db.callbackInvitation(from,stay.id,caseId,at) : undefined
    const target = quoted ? notice : invitation
    if (standalonePin && !target) {
      reply(de ? 'Wofür steht die Zahl? Antworte bei einem Bestätigungscode bitte direkt auf die zugehörige Frage.' :
        'What is the number for? If it is a confirmation code, please reply directly to the corresponding question.',peer,active?.id)
      return
    }
    const confirmCode = code?.legacy || standalonePin ? code?.digits : undefined
    const existingServiceCallback = () => {
      reply(de ? 'Dein Rückruf ist bereits beim Kundenservice.' : 'Customer service already has your callback request.', peer, active?.id)
    }
    if (confirmCode && target && hasServiceCallback(engine.world(), stay)) {
      existingServiceCallback()
      return
    }
    if (confirmCode || contact === 'cancel_callback') {
      if (db.hasReply('reply:' + reception)) return
      const matched = confirmCode && standalonePin ? target?.kind === 'invitation' : !quoted || !!target
      const result = active && matched
        ? hooks.phoneControls?.callbackControl(active.id, from, {pin:confirmCode,requestId:messageId,at,target}) ?? 'unavailable'
        : 'unavailable'
      const answers = {
        confirmed: de
          ? 'Bestätigung angekommen. Das Team kann dich jetzt anrufen. Wenn du es dir anders überlegst, kannst du den Rückruf hier absagen.'
          : 'Confirmation received. The team can now call you. You can cancel the callback here until dialling starts.',
        cancelled: de
          ? 'Dein Rückruf ist abgesagt. Du kannst hier im Chat weiterschreiben.'
          : 'Your callback is cancelled. You can continue here in this chat.',
        started: de
          ? 'Das Team hat den Rückruf bereits gestartet. Du kannst hier im Chat weiterschreiben.'
          : 'The team has already started the call. You can continue here in the chat.',
        unavailable: de
          ? 'Für diese Antwort gibt es keinen passenden offenen Rückruf. Prüfe den Code oder bitte uns hier um einen neuen Rückruf.'
          : 'We could not match this reply to an open callback. Check the code or ask us here for another callback.',
      }
      const response = result === 'unavailable' && contact === 'cancel_callback'
        ? (de ? 'Ich konnte diese Absage keinem offenen Rückruf zuordnen. Falls du eine Rückrufbestätigung hast, antworte direkt darauf.' :
          'I could not match this cancellation to an open callback. If you have a callback confirmation, reply directly to it.')
        : answers[result]
      reply(response, peer, active?.id, undefined, result === 'confirmed' ? {kind:'confirmation',requestId:messageId} : undefined)
      return
    }
    if (!mediaKind && requestsWorkCheckRenewal(original)) {
      if (previous) return
      const target = quoted ? promptCase : active
      const unavailable = () => reply(de ? WORK_CHECK_UNAVAILABLE.de : WORK_CHECK_UNAVAILABLE.en, peer, target?.id)
      if (!target?.resolution.workCheck || target.status === 'resolved') { unavailable(); return }
      const view = deps.core.visibility.guestCase(engine.world(), target.id, viewDeps(deps))
      if (view.handledBy === 'team') { unavailable(); return }
      if (view.pendingAsk?.kind === 'resolution') {
        reply(view.pendingAsk.question + (de ? ' (Ja/Nein)' : ' (Yes/No)'), peer, target.id, askKey(view.pendingAsk, target))
        return
      }
      if (!view.renewWorkCheckText) { unavailable(); return }
      const written = await engine.submit([{ actor: { kind: 'guest', reservationId: stay.id }, payload: {
        type: 'guest.message_received', caseId: target.id, messageId, text: original, via: 'chat', mediaIds: [],
      } }], world => world.cases[target.id]?.lastSeq === target.lastSeq)
      if (!written.length) throw Error('Case changed during completion renewal')
      if (deps.core.visibility.guestCase(engine.world(), target.id, viewDeps(deps)).pendingAsk?.kind !== 'resolution') unavailable()
      return
    }
    const completionAnswer = lastPrompt?.askKey?.startsWith('resolution/')
      ? completionReply(original) ?? (yes.test(original) ? true : no.test(original) ? false : undefined) : undefined
    const savedFeedback = previous?.transcript.find(turn => turn.id === messageId)?.relatesTo?.workCheckKey
    if (!urgent && (!previous || savedFeedback) && promptCase && lastPrompt?.askKey && completionAnswer !== undefined) {
      const view = deps.core.visibility.guestCase(engine.world(), promptCase.id, viewDeps(deps))
      if (savedFeedback || !matchesAsk(lastPrompt.askKey, view.pendingAsk, promptCase)) {
        const current = view.pendingAsk?.kind === 'resolution' ? view.pendingAsk : undefined
        const negativeFeedback = !current && completionAnswer === false
        if (negativeFeedback && !savedFeedback) {
          // Keep the guest's own words and the question they answered, without applying them to a later decision.
          const stored = await engine.submit([{ actor: { kind: 'guest', reservationId: stay.id }, payload: {
            type: 'guest.message_received', caseId: promptCase.id, messageId, text: original, via: 'chat', mediaIds: [],
            supersededWorkCheck: lastPrompt.askKey,
          } }], world => world.cases[promptCase.id]?.lastSeq === promptCase.lastSeq)
          if (!stored.length) throw Error('Case changed during completion feedback')
        }
        const stale = negativeFeedback
          ? (de ? 'Deine Rückmeldung zur früheren Abschlussfrage ist beim Team vermerkt.' : 'Your feedback on the earlier completion question has been recorded for the team.')
          : (de ? 'Diese Abschlussfrage ist nicht mehr aktuell.' : 'That completion question is no longer current.')
        let body = stale
        if (current) body += ' ' + current.question + (de ? ' (Ja/Nein)' : ' (Yes/No)')
        else if (view.renewWorkCheckText) body += de
          ? ' Wenn du den Abschluss erneut prüfen möchtest, schreibe „' + view.renewWorkCheckText + '“.'
          : ' To review completion again, reply “' + view.renewWorkCheckText + '”.'
        reply(body, peer, promptCase.id, askKey(current, promptCase))
        return
      }
    }
    const labels = { image: de ? 'Foto' : 'Photo', audio: de ? 'Sprachnachricht' : 'Voice note', video: 'Video' }
    const attachmentLabel = mediaKind ? labels[mediaKind] : de ? 'Nachricht' : 'Message'
    const text = original || (urgent && caption ? caption : video ? (de ? 'Videoanruf angefragt' : 'Video call requested') : [attachmentLabel + ' · WhatsApp', caption].filter(Boolean).join(' — '))
    const human = !!original && classifyGuestTurn(deps.redactor!.forReservation(stay.id)(original)) === 'human_requested'
    const callback = contact === 'callback'
    const call = callback || contact === 'call'
    if (callback && hasServiceCallback(engine.world(), stay)) {
      existingServiceCallback()
      return
    }
    if (previous && engine.eventsOfCase(previous.id).some(e => e.payload.type === 'guest.message_received' &&
      e.payload.messageId === messageId && e.payload.arrivalReply)) return
    if (!urgent && !newIssue && !previous && !publicReport && (original || privateCode) && !human && !call && !video) {
      const quoted = !!m.context?.message_uuid
      if ((!lastPrompt?.tag || privateCode) && await answerTurn({peer,active,prompt:lastPrompt,capturedRef:m.decisionPrompt,quoted,
        text:original,statedAt:new Date(Math.min(ts,acceptedAt)),messageId,receipt:reception,language,codeProtected:privateCode,link:id=>web(stay.id,id),histories})) return
    }
    if (!urgent && !previous && active && original && !human && !call && !video) {
      if(lastPrompt?.ambiguous && !m.context?.message_uuid && looksLikeVisitReply(original)) {
        reply(de ? 'Damit wir den richtigen Einsatz aktualisieren: Bitte antworte über die WhatsApp-Antwortfunktion direkt auf die Nachricht mit der Zeitangabe.' :
          'To update the right visit, please use WhatsApp Reply on the message that contains the arrival time.',peer)
        return
      }
      const tag = prompted && lastPrompt?.tag
      if (tag && await arrivalReply(deps,active,tag,original.slice(0,4000),messageId)) return
      // A quote which cannot be tied to this booking must never answer a different case's question.
      if (!prompted && !m.context?.message_uuid && (yes.test(original) || no.test(original))) {
        const view=deps.core.visibility.guestCase(engine.world(),caseId,viewDeps(deps))
        const decision=decisions.question(active,view)
        const again=decision?.text ?? prompt(view,active)
        reply(again ?? (de ? 'Worauf bezieht sich deine Antwort? Bitte schreib uns kurz, was du bestätigen möchtest.' :
          'What are you replying to? Please tell us what you would like to confirm.'),peer,caseId,askKey(view.pendingAsk,active))
        return
      }
      if (m.context?.message_uuid && !prompted && (yes.test(original) || no.test(original))) {
        reply(de ? 'Auf welche Frage beziehst du dich? Bitte beschreibe kurz dein Anliegen.' : 'Which question are you answering? Please add a few words.',peer,caseId)
        return
      }
    }
    if (!previous) {
      const guest = { kind: 'guest', reservationId: stay.id } as const,
        staff = { kind: 'system', component: 'whatsapp-intake' } as const
      const events: NewEvent[] = []
      if (!active) {
        const ticketId = asId<TicketId>('wa-' + reception.slice(0, 30))
        const subject = video
          ? de
            ? 'Live-Kamera angefragt'
            : 'Live camera requested'
          : call
            ? de
              ? 'Gespräch mit dem Serviceteam angefragt'
              : 'Call with the service team requested'
            : text
        const clean = deps.redactor!.forReservation(stay.id)(subject)
        events.push(
          {
            actor: guest,
            payload: {
              type: 'case.opened',
              caseId,
              reservationId: stay.id,
              guestId: stay.guestId,
              unitId: unit.id,
              buildingId: unit.buildingId,
              channel: 'whatsapp',
              language,
              source: 'guest',
            },
          },
          {
            actor: staff,
            payload: {
              type: 'ticket.created',
              ticketId,
              caseIds: [caseId],
              scope: { level: 'reservation', reservationId: stay.id, unitId: unit.id, buildingId: unit.buildingId },
              team: 'guest_comms',
              category: 'other',
              priority: urgent ? 'emergency' : 'normal',
              title: clean.slice(0, 120),
              guestLabel: de ? 'Anliegen beim Service' : 'Service request',
              needsAccess: false,
              brief: {
                problem: [clean],
                tried: [],
                equipment: [],
                missingEquipment: [],
                evidence: [],
                access: { mode: 'unknown' },
                likelyParts: [],
              },
              derivedFrom: { playbookId: DESK_PLAYBOOK, playbookVersion: 1, workRuleId: 'whatsapp_intake' },
              dedupeKey: ticketId,
            },
          },
        )
      }
      events.push({
        actor: guest,
        payload: {
          type: 'guest.message_received',
          caseId,
          messageId,
          text: text.slice(0, 4000),
          via: 'chat',
          mediaIds: [],
        },
      })
      const ask = active && deps.core.visibility.guestCase(engine.world(), caseId, viewDeps(deps)).pendingAsk
      if (!urgent && ask && active && lastPrompt?.askKey && matchesAsk(lastPrompt.askKey, ask, active) && prompted?.id === caseId && (completionAnswer !== undefined || yes.test(text) || no.test(text))) {
        let effect: EventPayload | undefined
        if (ask.kind === 'self_help_result')
          effect = { type: 'self_help.result', caseId, stepId: ask.stepId, worked: yes.test(text), via: 'guest_report' }
        if (ask.kind === 'resolution' && completionAnswer !== undefined) effect = { type: 'resolution.reported', caseId, worked: completionAnswer }
        if (effect) events.push({ actor: guest, payload: effect })
        if (
          effect?.type === 'resolution.reported' &&
          effect.worked &&
          active &&
          (active.owner.kind === 'staff' || active.status === 'handed_over') &&
          fieldWorkComplete(engine.world(), active)
        ) {
          events.push(
            {
              actor: staff,
              payload: {
                type: 'agent.message_sent',
                kind: 'closing',
                caseId,
                messageId: deps.ids.next('message'),
                text: de
                  ? 'Danke für die Bestätigung. Dein Fall ist abgeschlossen.'
                  : 'Thank you for confirming. Your case is now closed.',
              },
            },
            { actor: staff, payload: { type: 'case.resolved', caseId, confirmedBy: 'guest' } },
          )
        }
      }
      db.chat(caseId, peer, engine.world().seq)
      const written = await engine.submit(
        events,
        (w) => (!active ? !w.cases[caseId] : w.cases[caseId]?.lastSeq === active.lastSeq) &&
          (!serviceThread || serviceBookingAllows(w.cases[serviceThread.id], directory.getReservation(stay.id))),
        { atomic: true },
      )
      if (!written.length) throw Error('Case changed during WhatsApp intake')
    }
    if (urgent) {
      db.associateEmergency('emergency:' + messageId, caseId)
      if (original) return
    }
    if (db.hasReply('reply:' + reception)) return
    if (call || human) {
      // The normal perception/decision turn may already have handed off. Explicit requests also work if
      // perception was unavailable. A retried inbox row must never request a second takeover.
      const requests = engine.eventsOfCase(caseId)
      const turn = requests.find(e => e.payload.type === 'guest.message_received' && e.payload.messageId === messageId)
      if (turn) {
        await engine.submit([{ actor: {kind: 'guest', reservationId: stay.id}, payload: {type:'human.requested',caseId} }], world => {
          const c = world.cases[caseId]
          // The guest may send more details during a retry. A handoff or closure fulfils the original request.
          return !!c && c.owner.kind === 'agent' && c.status !== 'handed_over' && c.status !== 'resolved' &&
            !engine.eventsOfCase(caseId).some(e => e.seq >= turn.seq && (
              e.payload.type === 'human.requested' || e.payload.type === 'case.handed_over' ||
              e.payload.type === 'case.taken_over' || e.payload.type === 'case.resolved'))
        }, {atomic:true})
      }
    }
    if (!original && !video) {
      const result =
        mediaKind && hooks.attach
          ? await hooks.attach(caseId, m, () => {
              const current = db.peer(from)
              return (
                !!current &&
                current.stay === peer.stay &&
                current.guest === peer.guest &&
                valid(current.stay, current.guest) &&
                guestOwnsCase(engine.world().cases[caseId], directory.getReservation(current.stay))
              )
            })
          : { status: 'rejected' }
      if (urgent) {
        if (result.status === 'retry') throw Error('Retry emergency attachment')
        return
      }
      if (result.status === 'retry') {
        const help = de
          ? 'Dein Fall ist erfasst. Der Anhang wird noch übertragen. Du kannst ihn auch direkt im Fall hochladen: '
          : 'Your case is open. The attachment is still transferring. You can also upload it in your case: '
        db.enqueue('media-pending:' + reception, from, peer.stay, help + web(peer.stay, caseId), caseId)
        throw Error('Retry incoming WhatsApp attachment')
      }
      if (result.status === 'attached')
        reply(
          de
            ? 'Dein Anhang ist beim Team angekommen. Du kannst hier weiterschreiben.'
            : 'The team has received your attachment. You can keep writing here.',
          peer,
          caseId,
        )
      else
        reply(
          (de
            ? 'Dein Anliegen ist erfasst. Bitte beschreibe es hier oder lade den Anhang direkt im Fall hoch: '
            : 'Your request is with the team. Please describe it here or upload the attachment in your case: ') +
            web(peer.stay, caseId),
          peer,
          caseId,
        )
    } else if (call) {
      if (callback && now() - Math.min(acceptedAt,ts) >= 30*60_000) {
        reply(de ? 'Deine Rückrufanfrage ist abgelaufen. Wenn du noch einen Rückruf möchtest, sag uns hier Bescheid.' :
          'Your callback request has expired. Let us know here if you would still like us to call.',peer,caseId)
        return
      }
      const msg = callback ? await hooks.phone?.(caseId, '+' + from, {requestId:messageId})
        : nativeCalling ? (de ? 'Für einen Anruf tippe oben im WhatsApp-Chat auf den Hörer.' : 'To call, tap the phone at the top of this WhatsApp chat.')
        : await hooks.phone?.(caseId, '+' + from)
      const invitation: CallbackNotice = {kind:'invitation',requestId:messageId}
      reply(
        msg ?? (de ? 'Das Team hat deine Nachricht. Telefonieren ist hier gerade nicht verfügbar. Du kannst im Chat weiterschreiben.' :
          'The team has your message. Calling is currently unavailable here. You can continue in the chat.'),
        peer,
        caseId,
        undefined,
        callback && msg && hooks.phoneControls?.currentCallbackNotice(caseId, from, invitation) ? invitation : undefined,
      )
    } else if (video) {
      if (!offerCamera(engine.world().cases[caseId]!, peer.phone, messageId)) {
        reply(de ? 'Die Live-Kamera ist derzeit nicht verfügbar. Dein Anliegen liegt beim Service.'
          : 'The live camera is unavailable. Your request is with the service team.', peer, caseId)
      }
    } else {
      const transcript = engine.world().cases[caseId]!.transcript
      const index = transcript.findIndex(entry => entry.id === messageId)
      if (index < 0 || transcript.slice(index + 1).some(entry => entry.from === 'agent' || entry.from === 'staff')) return
      // A building-service inquiry can already be waiting for staff before the decision engine speaks.
      // Offer visual help alongside that inquiry without changing ownership or its pending work.
      const current = engine.world().cases[caseId]!
      const visual = firstVisualReport(current)
      if (!human && !call && visual && transcript.at(-1)?.id === messageId && hooks.video &&
          deps.config.features.liveInspection && liveCaseAccessible(current, directory, deps.clock.now())) {
        const intro = pick(visual, current.language)
        const added = await engine.submit([{ actor: { kind: 'agent', component: 'decision' }, payload: {
          type: 'agent.message_sent', caseId, messageId: asId<MessageId>('wa-visual-' + reception),
          kind: 'info', text: intro, relatesTo: {stepId: visualCallStep},
        } }], world => world.cases[caseId]?.lastSeq === current.lastSeq, { atomic: true })
        if (!added.length) throw Error('Case changed during visual offer')
        return
      }
      if (!human && transcript.find(entry => entry.from === 'guest')?.id !== messageId) return
      reply(
        de
          ? 'Dein Anliegen ist beim Arbio-Team eingegangen. Du kannst hier im Chat weiterschreiben.'
          : 'The Arbio team has received your request. You can continue here in the chat.',
        peer,
        caseId,
      )
    }
  }
  function currentClaim(cs: CaseState, e: EventEnvelope) {
    const turn = compensationRequestTurn(cs)
    if (!turn || turn.at > e.at) return
    if (
      !turn.historical &&
      !engine
        .eventsOfCase(cs.id)
        .some((v) => v.seq <= e.seq && v.payload.type === 'guest.message_received' && v.payload.messageId === turn.id)
    )
      return
    return requestReference(turn)
  }
  function capture(e: EventEnvelope) {
    crew.captureAnswer(e)
    const p = e.payload
    if (!('caseId' in p) || !p.caseId) return
    const peer = db.destination(p.caseId, e.seq)
    if (!peer || !valid(peer.stay, peer.guest)) return
    const cs = engine.world().cases[p.caseId]
    if (!cs || !guestOwnsCase(cs, directory.getReservation(peer.stay))) return
    if (p.type === 'agent.message_sent' && p.kind === 'safety' && e.causedBy) {
      const turn = engine.eventsOfCase(cs.id).find(event => event.id === e.causedBy)?.payload
      if (turn?.type === 'guest.message_received' && db.hasReply('emergency:' + turn.messageId)) return
    }
    if (p.type === 'agent.message_sent' && p.relatesTo?.stepId === visualCallStep) {
      const turn = engine.eventsOfCase(cs.id).findLast(x => x.seq < e.seq && x.payload.type === 'guest.message_received')
      if (turn?.payload.type === 'guest.message_received' && offerCamera(cs, peer.phone, turn.payload.messageId, p.text)) return
    }
    if (p.type === 'live.session_offered') {
      const turn = engine.eventsOfCase(cs.id).findLast(x => x.seq <= e.seq && x.payload.type === 'guest.message_received')
      offerCamera(cs, peer.phone, turn?.payload.type === 'guest.message_received' ? turn.payload.messageId : e.id)
      return
    }
    const decisionEvent = p.type === 'plan.proposed' || p.type === 'plan.confirmed' || p.type === 'plan.correction_requested' ||
      p.type === 'compensation.offered' || p.type === 'compensation.answered' || p.type === 'verification.requested' || p.type === 'verification.completed'
    if (decisionEvent) {
      const view = decisions.viewOf(cs)
      const q = decisions.question(cs,view)
      if (!q) return
      if (p.type === 'plan.proposed' && q.key !== 'plan/'+p.planId+'/'+p.version) return
      if (p.type === 'verification.requested' && !q.key.endsWith('/'+e.id)) return
      if (p.type === 'compensation.offered' && compensationOffer(view.pendingAsk,cs,engine.eventsOfCase(cs.id))?.sourceId !== e.id) return
      // Core may emit a line introducing the plan or verification immediately after the
      // decision. Deliver that wording and the concrete question together so a normal
      // reply to the last message still refers to the options the guest actually saw.
      const events = engine.eventsOfCase(cs.id)
      const index = events.findLastIndex(({payload:source,id}) =>
        (source.type === 'plan.proposed' && q.key === 'plan/'+source.planId+'/'+source.version) ||
        (source.type === 'verification.requested' && q.key.endsWith('/'+id)))
      const source = index >= 0 ? events[index] : undefined
      const next = index >= 0 ? events[index+1] : undefined
      const line = next?.payload
      const companion = line?.type === 'agent.message_sent' && !line.messageId.startsWith('call-') &&
        ((source?.payload.type === 'plan.proposed' && line.kind === 'info' && line.relatesTo?.planId === source.payload.planId) ||
          (source?.payload.type === 'verification.requested' && (line.kind === 'info' || line.kind === 'question') &&
           next?.causedBy === source.causedBy && !line.relatesTo))
      const ref = companion && next ? 'event:'+next.id : 'guest-question:'+peer.phone+':'+cs.id+':'+q.key
      const body = companion && line && line.text.length + q.text.length < 3990 ? line.text+'\n'+q.text : q.text
      db.enqueue(ref,peer.phone,peer.stay,body,cs.id,q.claim,undefined,q.key,undefined,q.step)
      return
    }
    let text: string | undefined,
      claim: string | null = null
    if (p.type === 'staff.message_sent' || p.type === 'agent.message_sent') {
      // Spoken call turns belong in the case transcript. The other participant already heard them.
      if (p.messageId.startsWith('call-')) return
      if (
        p.type === 'agent.message_sent' &&
        p.kind === 'offer' &&
        (p.relatesTo?.compensationRuleId ||
          /erstatt|entschädig|gutschrift|refund|compensat|voucher|reimburs|discount|rabatt|nachlass|gutschein/i.test(
            p.text,
          ))
      ) {
        claim = currentClaim(cs, e) ?? null
        if (!claim) return
      }
      // The guest already receives the actionable offer as a single amount-specific question.
      if (p.type === 'agent.message_sent' && p.kind === 'offer' && p.relatesTo?.compensationRuleId) return
      text =
        p.type === 'agent.message_sent' && p.kind === 'check'
          ? p.text + (cs.language.startsWith('de') ? ' (Ja/Nein)' : ' (Yes/No)')
          : p.text
    }
    if (text) {
      let key:string|undefined
      if (p.type === 'agent.message_sent' && p.serviceFollowUp &&
          ['awaiting_response', 'awaiting_rating', 'callback_offered'].includes(p.serviceFollowUp.phase)) {
        key = serviceKey(p.serviceFollowUp.phase, e.at)
      } else if (p.type==='agent.message_sent' && (p.kind==='check' || p.kind==='instruction')) {
        const source=engine.eventsOfCase(cs.id).findLast(x=>x.seq<=e.seq &&
          (p.kind==='check' ? x.payload.type==='resolution.check_sent' :
           x.payload.type==='self_help.attempted' && x.payload.stepId===p.relatesTo?.stepId))
        if (source?.payload.type==='resolution.check_sent') key='resolution/'+(source.payload.ticketIds.length ? source.id : source.at)
        if (source?.payload.type==='self_help.attempted') key='self-help/'+source.payload.stepId+'/'+source.payload.attempt+'/'+source.at
      }
      db.enqueue('event:'+e.id,peer.phone,peer.stay,text,cs.id,claim,p.type==='agent.message_sent'?p.arrivalNotice:undefined,key)
    }
  }
  async function captureEvents() {
    for (;;) {
      const rows = await store.readFrom(db.cursor(), 256)
      if (!rows.length) return
      for (const event of rows) {
        capture(event)
        db.advance(event.seq)
      }
    }
  }
  async function deliver(r: { ref: string; phone: string; attempt: number }, body: string) {
    if (!db.sending(r.ref, now())) return
    try {
      db.sent(r.ref, await send(r.phone, body, r.ref), now())
    } catch (e) {
      if (e instanceof SendError && e.certainty === 'retry')
        db.retry(r.ref, now() + Math.min(300_000, 2000 * 2 ** Math.min(r.attempt, 7)))
      else if (e instanceof SendError && e.certainty === 'rejected') {
        db.hold(r.ref, 'provider-' + (e.status ?? 'rejected'))
        deps.logger.warn('whatsapp.provider_rejected', { reference: r.ref, httpStatus: e.status })
      } else {
        db.uncertain(r.ref)
        deps.logger.warn('whatsapp.delivery_unconfirmed', { reference: r.ref })
      }
    }
  }

  let urgentDelivery: Promise<void> | undefined
  function flushEmergencies() {
    if (urgentDelivery) return urgentDelivery
    urgentDelivery = (async () => {
      for (;;) {
        const rows = db.readyEmergencies(now())
        if (!rows.length) return
        await Promise.all(rows.map(async row => {
          if (crew.member(row.phone)) db.cancel(row.ref)
          else if (row.emergencyUntil === null || row.emergencyUntil <= now()) db.hold(row.ref, 'emergency_window_expired')
          else await deliver(row, row.body)
        }))
      }
    })().finally(() => { urgentDelivery = undefined })
    return urgentDelivery
  }

  let pending: Promise<void> | undefined
  async function flushCases() {
    if (pending) return pending
    pending = (async () => {
      // The provider callback acknowledges as soon as SQLite commits. Downstream work can resume after a restart.
      for (;;) {
        const batch = db.inbox(now())
        if (!batch.length) break
        for (const item of batch) {
          try {
            await ingest(JSON.parse(item.body) as Inbound, item.received)
            db.received(item.ref)
          } catch {
            db.defer(item.ref, now() + Math.min(60_000, 2000 * 2 ** Math.min(item.attempt, 5)))
            deps.logger.warn('whatsapp.intake_retry', { reference: item.ref })
          }
        }
      }
      await captureEvents()
      db.reopenWindows(now() - day)
      for (;;) {
        hooks.agentRooms?.deliverReady((id, phone, ref, mode) => {
          const cs = engine.world().cases[id]
          if (!cs) return
          if (mode === 'video') offerCamera(cs, phone, ref)
          else db.enqueue('agent-invite:'+ref, phone, cs.reservationId, '', id, null, undefined, 'agent-room/'+ref)
        })
        const rows = db.ready(now())
        if (!rows.length) break
        for (const r of rows) {
          if (r.crewScope ? (!r.crewExpires || now()>=r.crewExpires || !crew.authorized(r.phone,JSON.parse(r.crewScope))) : crew.member(r.phone)) {
            db.cancel(r.ref)
            continue
          }
          const p = db.peer(r.phone)
          if (
            r.stay &&
            (!p ||
              r.stay !== p.stay ||
              !valid(p.stay, p.guest) ||
              (r.caseId && !guestOwnsCase(engine.world().cases[r.caseId], directory.getReservation(p.stay))))
          ) {
            db.cancel(r.ref)
            continue
          }
          if (r.arrival && (!r.caseId || !currentArrivalNotice(deps,r.caseId,JSON.parse(r.arrival)))) {
            db.cancel(r.ref)
            continue
          }
          if (r.askKey?.startsWith(servicePrefix)) {
            const cs = r.caseId ? engine.world().cases[r.caseId] : undefined
            const stay = p && directory.getReservation(p.stay)
            if (!cs || !stay || !serviceBookingAllows(cs, stay) || hasWithdrawnServiceContact(engine.world(), stay) ||
                currentServiceKey(cs) !== r.askKey) { db.cancel(r.ref); continue }
          }
          if (r.stay && p && p.seen + day <= now()) {
            db.hold(r.ref, 'window')
            continue
          }
          if (r.claim && !isGuestDecision(r.askKey)) {
            const cs = r.caseId && engine.world().cases[r.caseId]
            const turn = cs && compensationRequestTurn(cs)
            if (!turn || requestReference(turn) !== r.claim) {
              db.cancel(r.ref)
              continue
            }
          }
          let body = r.body
          if (isGuestDecision(r.askKey) && r.caseId) {
            const cs = engine.world().cases[r.caseId]
            const q = cs && decisions.question(cs,decisions.viewOf(cs),r.answerStep)
            if (!q || q.key !== r.askKey || q.claim !== (r.claim ?? undefined) || db.latestAnswerStep(r.phone,r.stay,r.caseId,q.key) !== r.answerStep) {
              db.cancel(r.ref)
              continue
            }
            if (q.step !== r.answerStep) {
              // A slot can expire in the outbox. Send the question the guest can answer now.
              db.enqueue('refresh-question:'+r.ref,r.phone,r.stay,q.text,r.caseId,q.claim,undefined,q.key,undefined,q.step)
              db.cancel(r.ref)
              continue
            }
            // On retry regenerate time-sensitive options. Initial sends keep their clarification text.
            if (r.reason === 'window' || r.attempt > 0) body = q.text
          }
          const legacyLiveCase = !r.askKey && !r.crewScope ? legacyCameraLink.exec(body)?.[1] : undefined
          if (r.askKey?.startsWith('agent-room/')) {
            const invitation = r.caseId && hooks.agentRooms?.invitation(r.caseId,r.phone,r.askKey.slice(11))
            if (!invitation) { db.cancel(r.ref); continue }
            // Old outboxes may still contain a pending native camera invitation. Its replies must
            // bind to the browser camera as well, so change the prompt before submitting it.
            if (whatsAppCallLink(invitation.split('\n').at(-1) ?? '')?.mode === 'video') {
              db.useGuestCamera(r.ref, r.askKey)
              continue
            }
            body = invitation
          } else if ((r.askKey === 'live-choice' || r.askKey?.startsWith('live-choice/')) && p) {
            const stay = directory.getReservation(p.stay)
            if (!stay) { db.cancel(r.ref); continue }
            body = cameraChoiceMessage(stay, JSON.parse(r.body), Number(r.askKey.split('/')[2] ?? 0))
          } else if (r.askKey === 'live' || legacyLiveCase) {
            const cs = r.caseId && engine.world().cases[r.caseId]
            if (!cs || (legacyLiveCase && legacyLiveCase !== cs.id) ||
                !deps.config.features.liveInspection || !liveCaseAccessible(cs, directory, deps.clock.now())) {
              db.cancel(r.ref)
              continue
            }
            const link = hooks.video?.invite(cs, r.phone, r.ref)
            if (!link) { db.cancel(r.ref); continue }
            const lead = r.askKey === 'live' && r.body && r.body !== cameraLabel(cs.language) ? r.body + '\n' : ''
            const guidance = cs.language.startsWith('de')
              ? 'Der Link öffnet den Arbio-Videochat im Browser. Dort sagt dir unser KI-Assistent, worauf du die Kamera richten kannst.'
              : 'The link opens the Arbio video chat in your browser. Our AI assistant will talk you through what to show.'
            body = lead + guidance + '\n' + cameraLabel(cs.language) + link
          } else if (r.reason === 'window' && r.caseId) {
            const cs = engine.world().cases[r.caseId]
            if (!cs) { db.cancel(r.ref); continue }
            if (r.askKey && !isGuestDecision(r.askKey) && !r.askKey.startsWith(servicePrefix)) {
              const view = deps.core.visibility.guestCase(engine.world(), cs.id, viewDeps(deps))
              if (cs.status === 'resolved' || !matchesAsk(r.askKey, view.pendingAsk, cs)) {
                db.cancel(r.ref)
                continue
              }
              if (view.pendingAsk?.kind === 'plan') body = prompt(view, cs) ?? body
            } else if (/^(?:Öffne(?:n Sie)? diesen privaten Link für das Audiogespräch|Open this private link for an audio call)/u.test(body)) {
              body = cs.language.startsWith('de')
                ? 'Wenn du jetzt telefonieren möchtest, sag uns hier Bescheid.'
                : 'Let us know here if you would like to call the service team now.'
            } else {
              // Refresh generated case links after an outage or a change of the public origin.
              body = body.replace(/https?:\/\/[^\s/]+\/c\/[\w-]+\/case\/([\w-]+)(\?live=1)?/gu,
                (link, id: string) => id === cs.id ? web(cs.reservationId, cs.id) : link)
            }
          }
          const notice = callbackNotice(r)
          if (notice && (!r.caseId || !hooks.phoneControls?.currentCallbackNotice(r.caseId, r.phone, notice))) {
            db.cancel(r.ref)
            continue
          }
          await deliver(r, body)
        }
      }
      for (const row of db.failedVisits()) {
        if (await reviewVisitDelivery(deps,row.caseId,JSON.parse(row.arrival),row.ref)) db.reviewed(row.ref)
      }
      for(const {ref} of db.recoveredVisits()) {
        const task=Object.values(engine.world().questions).find(q=>q.bundleKey==='visit-delivery/'+ref && q.status==='open')
        if(task) await engine.submit([{actor:{kind:'system',component:'visit-coordination'},payload:{
          type:'question.withdrawn',questionId:task.id,reason:'no_longer_needed'}}],w=>w.questions[task.id]?.status==='open',{atomic:true})
        db.reconciled(ref)
      }
    })().finally(() => {
      pending = undefined
    })
    return pending
  }
  return {
    receive,
    async flush() { await Promise.all([flushEmergencies(), flushCases()]) },
    valid,
    pendingCallback,
    async stop() {
      await Promise.all([urgentDelivery, pending])
    },
  }
}

import type {CaseId, CaseState, EventPayload, HttpDeps, MessageId, NewEvent} from '@core/contracts'
import {guestOwnsCase} from '@core/guest-access'
import {compensationRequest} from '@core/compensation-request'
import {COST} from '../http/costs'
import {guestAnswers, isGuestDecision, type ChatQuestion} from './guest-answers'
import {compensationAnswer, compensationOffer} from './guest-compensation'
import {answerVerification, verificationCommand} from './guest-verification'
import {callbackCode} from './contact'
import type {Peer, WhatsAppStore} from './store'

type Delivered = ReturnType<WhatsAppStore['prompt']>
const codeDigits = /(?<!\d)\d(?:[\p{Zs}\t.\-–—]*\d){3,9}(?!\d)/gu
const codeWords = new Set(('der die das mein meine unser dem den ein ich wir hier habe ist er es sie klar gerne lautet sind danke dank vielen bitte hallo ja okay ' +
  'the my our a i we have here you go this that its sure is it s your was received got just an and und von from für for thanks thank please ok hi hello yes ' +
  'code codes otp pin sms tan türcode einmalcode einmalpasswort bestätigungscode verification passcode number nummer ziffern digits rückruf callback').split(' '))

function onlyCodeAndCourtesy(masked: string) {
  const words = masked.toLowerCase().match(/[\p{L}]+/gu) ?? []
  return words.every(word => codeWords.has(word))
}

export function mayContainGuestCode(text: string, awaitingCode = false): boolean {
  if (callbackCode(text) || verificationCommand(text)?.kind === 'check') return true
  const masked = text.replace(codeDigits, '••••')
  return masked !== text && (awaitingCode || onlyCodeAndCourtesy(masked) ||
    /\b(?:otp|tan|pin|code|sms|türcode|fallcode|einmalcode|bestätigungscode|einmalpasswort|verification|passcode|rückruf|callback)\b/iu.test(text))
}

// Keep complaints useful without placing private keypad digits in any ticket, transcript or model input.
export function publicPartOfCodeMessage(text: string): string | undefined {
  if (callbackCode(text) || verificationCommand(text)) return
  const masked = text.replace(codeDigits, '••••')
  return masked !== text && !onlyCodeAndCourtesy(masked) ? masked : undefined
}

const visitTimeRange = /^(?:(heute|morgen|today|tomorrow|\d{4}-\d\d-\d\d|\d{1,2}\.\d{1,2}\.\d{4})[, ]+)?(?:[01]?\d|2[0-3])(?::[0-5]\d)?\s*(?:uhr\s*)?(?:[-–—]|bis|to)\s*(?:[01]?\d|2[0-3])(?::[0-5]\d)?(?:\s*(?:uhr|bitte|please))?[.! ]*$/iu
const decisive = /^(?:ja|nein|yes|no|confirm|bestätigen|annehmen|ablehnen|accept|decline|ändern|change|link|\d{1,2})[. !]*$/iu

export function guestAnswerTurns(deps: HttpDeps, db: WhatsAppStore, valid: (stay: Peer['stay'], guest: string) => boolean) {
  const answers = guestAnswers(deps)
  return async function handle(input: {
    peer: Peer; active?: CaseState; prompt: Delivered; capturedRef?: string | null; quoted: boolean
    text: string; statedAt: Date; messageId: MessageId; receipt: string; language: string; codeProtected: boolean
    link: (id: CaseId) => string; histories: CaseState[]
  }): Promise<boolean> {
    const {peer, active, prompt, text, quoted, messageId, receipt, codeProtected} = input
    const l = (de: string, en: string) => input.language.startsWith('de') ? de : en
    const command = verificationCommand(text)
    const privateInput = codeProtected || !!command
    const formReply = decisive.test(text) || privateInput
    const current = active && answers.question(active)
    if (!privateInput && !isGuestDecision(prompt?.askKey) && !(formReply && current)) return false
    // Explicit new/withdrawn monetary requests are ordinary guest messages, never an offer choice.
    if (!privateInput && compensationRequest(text) !== undefined) return false
    if (!privateInput && !quoted && !formReply && (!prompt?.askKey || !current || prompt.askKey !== current.key)) return false
    if (db.hasReply('reply:' + receipt)) return true
    const say = (body: string, q?: ChatQuestion) => db.enqueue('reply:' + receipt, peer.phone, peer.stay, body, active?.id ?? null,
      q?.claim, undefined, q?.key, undefined, q?.step)
    const missing = l('Bitte antworte direkt auf die WhatsApp-Nachricht mit der aktuellen Frage.', 'Please reply directly to the WhatsApp message with the current question.')
    const refresh = () => {
      const cs = active && deps.engine.world().cases[active.id]
      const first = cs && answers.question(cs)
      const q = cs && first ? answers.question(cs, answers.viewOf(cs), db.latestAnswerStep(peer.phone,peer.stay,cs.id,first.key)) : undefined
      say(q ? missing + '\n' + q.text : missing, q)
    }
    if (privateInput && !current && !quoted && !isGuestDecision(prompt?.askKey)) {
      say(l('Wofür steht die Zahl? Beschreib uns bitte kurz dein Anliegen. Einen Bestätigungscode kannst du direkt auf unsere zugehörige Frage senden.',
        'What does the number refer to? Please tell us briefly how we can help. For a verification code, reply to the corresponding question.'))
      return true
    }
    if (!active || !current || !prompt || !prompt.delivered || prompt.ambiguous || input.capturedRef !== prompt.ref ||
        prompt.caseId !== active.id || prompt.askKey !== current.key) {
      if (!privateInput && !formReply && !quoted) return false
      refresh()
      return true
    }
    if (!quoted && input.histories.some(c => c.id !== active.id && c.status !== 'resolved' && answers.question(c))) {
      say(missing)
      return true
    }
    const intendedKey = current.key
    const pairedToPrompt = () => {
      const paired = db.peer(peer.phone)
      const cs = deps.engine.world().cases[active.id]
      if (!paired || paired.stay !== peer.stay || paired.guest !== peer.guest || !valid(peer.stay, peer.guest) ||
          db.destination(active.id, Number.MAX_SAFE_INTEGER)?.phone !== peer.phone || !cs || !guestOwnsCase(cs, deps.directory.getReservation(peer.stay))) return false
      return db.isAnswerPrompt(prompt.ref,peer.phone,peer.stay,active.id,intendedKey)
    }
    const authorized = () => {
      const cs = deps.engine.world().cases[active.id]
      if (!cs || !pairedToPrompt()) return false
      const latest = db.latestAnswerStep(peer.phone,peer.stay,active.id,intendedKey)
      const live = answers.question(cs,answers.viewOf(cs),latest)
      return latest === prompt.answerStep && live?.key === intendedKey && live.step === latest
    }
    if (!authorized()) { refresh(); return true }
    const view = answers.viewOf(active)
    if (current.key.startsWith('verification/')) {
      if (!command && !privateInput && !quoted && !formReply) return false
      const verification = answers.verification(active,view)
      if (verification?.purpose === 'reveal_access_secret') {
        say(l('Deine Zugangsdaten kannst du nach persönlicher Bestätigung geschützt hier abrufen: ', 'Verify your identity here to privately view your access details: ') + input.link(active.id))
        return true
      }
      if (!command) { say(current.text,current); return true }
      if (!db.beginVerificationAttempt(receipt)) {
        say(l('Deine vorherige Eingabe wurde bereits bearbeitet. Falls die Bestätigung noch offen ist, antworte erneut auf die aktuelle Frage.',
          'Your previous reply has already been processed. If verification is still open, reply again to the current question.'),current)
        return true
      }
      const result = await answerVerification(deps,{caseId:active.id,stayId:peer.stay,expectedKey:intendedKey,command,stillAuthorized:pairedToPrompt})
      const texts = {
        verified:l('Die Bestätigung war erfolgreich.', 'Verification was successful.'),
        sent:l('Ein neuer Code wurde für die Telefonnummer deiner Buchung angefordert.', 'A new code was requested for the phone number on your booking.'),
        wrong_code:l('Der Code wurde nicht bestätigt. Bitte prüfe die Ziffern.', 'The code was not verified. Please check the digits.'),
        limited:l('Bitte warte einen Moment, bevor du es erneut versuchst.', 'Please wait a moment before trying again.'),
        stale:missing,
        unavailable:l('Dieser Code kann gerade nicht bestätigt werden.', 'This code cannot be verified right now.'),
        private_web:l('Für deine persönlichen Zugangsdaten öffne bitte deinen privaten Fall.', 'Open your private case to view your personal access details.'),
      }
      const cs = deps.engine.world().cases[active.id]
      const q = cs && answers.question(cs)
      // The new challenge or a newly exposed question is sent from its own committed event.
      const same = q?.key === intendedKey ? q : undefined
      say(texts[result] + (same ? '\n'+same.text : ''),same)
      return true
    }
    // A short clock range can resemble a grouped PIN. Interpret it only at the delivered
    // visit-window question; a time without a day must not reserve or confirm a visit.
    const timing = answers.choosingWindow(view,prompt.answerStep) ? visitTimeRange.exec(text) : null
    if (timing && !timing[1]) {
      const q = answers.question(active,view,prompt.answerStep)!
      say(l('Für welchen Tag gilt die Uhrzeit?', 'Which day is this time for?')+'\n'+q.text,q)
      return true
    }
    if (privateInput && !timing) { refresh(); return true }
    let effect: EventPayload | undefined
    if (view.pendingAsk?.kind === 'plan') {
      const result = answers.answerPlan(active, view, prompt.answerStep, text, input.statedAt)
      if (!result) { refresh(); return true }
      if (result.kind === 'prompt') {
        const step = JSON.stringify(result.draft)
        if (!quoted && !formReply && step === prompt.answerStep) return false
        say(result.text,{...current,step})
        return true
      }
      if (result.kind === 'web') { say(result.text); return true }
      const {planId,version} = view.pendingAsk
      effect = result.kind === 'confirm'
        ? {type:'plan.confirmed',caseId:active.id,planId,version,answers:result.answers}
        : {type:'plan.correction_requested',caseId:active.id,planId,version,text:result.text}
    } else {
      const offer = compensationOffer(view.pendingAsk,active,deps.engine.eventsOfCase(active.id))
      effect = compensationAnswer(offer,text,prompt.askKey)
      if (!effect) {
        if (!quoted && !formReply) return false
        say(current.text,current)
        return true
      }
    }
    if (!deps.rateLimiter.take('guest:'+peer.stay,COST.write).ok) {
      say(l('Bitte versuche es gleich noch einmal.', 'Please try again shortly.')+'\n'+(answers.question(active,view,prompt.answerStep)?.text ?? current.text), {...current,step:prompt.answerStep})
      return true
    }
    const actor = {kind:'guest',reservationId:peer.stay} as const
    const batch: NewEvent[] = [{actor,payload:effect}]
    if (active.status !== 'resolved' || effect.type !== 'compensation.answered') {
      batch.unshift({actor,payload:{type:'guest.message_received',caseId:active.id,messageId,text:text.slice(0,4000),via:'chat',mediaIds:[]}})
    }
    const written = await deps.engine.submit(batch, world => world.cases[active.id]?.lastSeq === active.lastSeq && authorized(),{atomic:true})
    if (!written.length) { refresh(); return true }
    say(effect.type === 'plan.correction_requested' ? l('Dein Änderungswunsch ist im Fall vermerkt.', 'Your requested change has been recorded.') :
      l('Deine Antwort ist im Fall erfasst.', 'Your answer has been recorded in your case.'))
    return true
  }
}

import { isoTime, type CaseId, type CaseState, type Engine, type GuestAsk, type HttpDeps, type ReservationId, type VerificationPurpose } from '@core/contracts'
import { canVerifyCompensation, currentServiceVoucher, serviceVoucherAcceptance } from '@core/compensation-request'
import { confirmedEntry } from '@core/decision/reactions/plan'
import { guestOwnsCase } from '@core/guest-access'
import { text } from '@core/visibility/labels'
import { handedToTeam } from '@core/visibility/shared'
import { COST, viewDeps } from '../http/guards'

type VerificationAsk = Extract<GuestAsk, {kind: 'verification'}>
export type VerificationCommand = {kind: 'check'; code: string} | {kind: 'resend'}
export type VerificationAnswer = 'verified' | 'sent' | 'wrong_code' | 'limited' | 'stale' | 'unavailable' | 'private_web'

export function verificationCommand(value: string): VerificationCommand | undefined {
  const input = value.trim().replace(/[\p{Zs}\t]+/gu, ' ')
  if (/^(?:code neu|neuer code|new code|resend code)$/iu.test(input)) return {kind: 'resend'}
  const label = /^(?:(?:mein|der|my|the) )?(?:(?:sms[- ]?)?code|bestätigungscode|einmalcode|verification code)(?: (?:ist|lautet|is))?(?: *: *| )/iu
  const match = /^(\d+(?: \d+)*)[.!]?$/u.exec(input.replace(label, ''))
  if (!match) return
  const groups = match[1]!.split(' ')
  const code = groups.join('')
  if (code.length < 4 || code.length > 10) return
  // Two complete codes separated by whitespace must never become a single code.
  let prefix = 0
  for (const group of groups) {
    prefix += group.length
    if (prefix >= 4 && code.length - prefix >= 4) return
  }
  return {kind: 'check', code}
}

function lastRequest(engine: Engine, cs: CaseState, purpose: VerificationPurpose) {
  return engine.eventsOfCase(cs.id).findLast(e => e.payload.type === 'verification.requested' && e.payload.purpose === purpose)
}

export function currentVerificationAsk(engine: Engine, cs: CaseState, visibleAsk: GuestAsk | undefined): VerificationAsk | undefined {
  if (cs.status === 'resolved') {
    return visibleAsk?.kind === 'verification' && visibleAsk.purpose === 'accept_compensation' &&
      currentServiceVoucher(cs, 'accepted') ? visibleAsk : undefined
  }
  if (visibleAsk?.kind === 'verification') return visibleAsk
  if (handedToTeam(cs) || (visibleAsk && visibleAsk.kind !== 'human_offer') || !cs.verifications.some(v => v.status === 'failed')) return
  // A failed challenge may itself offer a person. Keep any unrelated question or handoff in front.
  const events = engine.eventsOfCase(cs.id)
  const last = events.findLast(e => e.payload.type === 'verification.completed' || e.payload.type === 'verification.requested')
  if (!last || last.payload.type !== 'verification.completed' || last.payload.ok) return
  const p = last.payload
  if (!cs.verifications.some(v => v.purpose === p.purpose && v.status === 'failed')) return
  if (visibleAsk?.kind === 'human_offer') {
    const offer = events.findLast(e => e.payload.type === 'human.offered')
    if (offer?.causedBy !== last.id) return
    const prompt = events.findLast(e => e.payload.type === 'agent.message_sent' && ['question', 'instruction', 'offer', 'check'].includes(e.payload.kind))
    if (prompt && prompt.seq > last.seq && prompt.causedBy !== last.id) return
  }
  if (p.purpose === 'accept_compensation' && !canVerifyCompensation(cs)) return
  return {kind: 'verification', purpose: p.purpose, prompt: text(`ask.verification.${p.purpose}`, cs.language)}
}

export function verificationAskKey(engine: Engine, cs: CaseState, ask: GuestAsk | undefined): string | undefined {
  if (ask?.kind !== 'verification') return
  const state = cs.verifications.find(item => item.purpose === ask.purpose)
  const request = lastRequest(engine, cs, ask.purpose)
  if (!state || !request || state.status === 'passed') return
  if (cs.status === 'resolved') {
    const cause = ask.purpose === 'accept_compensation' && serviceVoucherAcceptance(cs, engine.eventsOfCase(cs.id))
    if (!cause || request.causedBy !== cause) return
  }
  if (state.status === 'requested') return `verification/${ask.purpose}/${request.id}`
  const failed = engine.eventsOfCase(cs.id).findLast(e => e.payload.type === 'verification.completed' && e.payload.purpose === ask.purpose)
  if (failed && failed.seq > request.seq && failed.payload.type === 'verification.completed' && !failed.payload.ok) {
    return `verification/retry/${ask.purpose}/${request.id}/${failed.id}`
  }
}

export async function answerVerification(deps: HttpDeps, input: {
  caseId: CaseId; stayId: ReservationId; expectedKey: string; command: VerificationCommand; stillAuthorized: () => boolean
}): Promise<VerificationAnswer> {
  const {engine, directory} = deps
  const scope = () => {
    if (!input.stillAuthorized()) return
    const world = engine.world(), cs = world.cases[input.caseId], stay = directory.getReservation(input.stayId)
    if (!cs || cs.channel !== 'whatsapp' || !stay || stay.status === 'cancelled' ||
        cs.unitId !== stay.unitId || !guestOwnsCase(cs, stay) ||
        !(Date.parse(stay.checkOut) + 86_400_000 > +deps.clock.now())) return
    const visible = deps.core.visibility.guestCase(world, cs.id, viewDeps(deps)).pendingAsk
    const ask = currentVerificationAsk(engine, cs, visible)
    if (!ask || verificationAskKey(engine, cs, ask) !== input.expectedKey) return
    const request = lastRequest(engine, cs, ask.purpose)
    if (!request || (ask.purpose === 'accept_compensation' && !canVerifyCompensation(cs))) return
    if (ask.purpose === 'entry_consent') {
      const entry = confirmedEntry(cs, isoTime(deps.clock.now()))
      if (!entry || entry.confirmationId !== request.causedBy) return
    }
    return {purpose: ask.purpose, requestEventId: request.id, status: cs.verifications.find(v => v.purpose === ask.purpose)?.status}
  }
  const challenge = scope()
  if (!challenge) return 'stale'
  // Revealing a secret requires a browser-bound release grant created by the authenticated web check.
  if (challenge.purpose === 'reveal_access_secret') return 'private_web'
  if (!deps.rateLimiter.take(`guest:${input.stayId}`, COST.verification).ok) return 'limited'
  const {purpose, requestEventId} = challenge
  const current = () => !!scope()
  if (input.command.kind === 'resend') {
    if (!deps.rateLimiter.take(`verify:${input.caseId}:${purpose}`, COST.verificationStart).ok) return 'limited'
    const result = await engine.startVerification({caseId: input.caseId, purpose}, current)
    return result.ok && input.stillAuthorized() ? 'sent' : 'unavailable'
  }
  if (challenge.status !== 'requested') return 'stale'
  if (!/^\d{4,10}$/.test(input.command.code)) return 'wrong_code'
  const result = await engine.checkVerification({caseId: input.caseId, purpose, code: input.command.code, requestEventId}, current)
  if (!input.stillAuthorized()) return 'stale'
  if (result.ok) return 'verified'
  if (result.reason === 'wrong_code') return 'wrong_code'
  return result.reason === 'stale' || result.reason === 'consent_changed' ? 'stale' : 'unavailable'
}

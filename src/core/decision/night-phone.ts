import type { CaseState, CoreDeps, LanguageTag, LocalizedText, Party } from '@core/contracts'
import { fill, pick } from '@shared/i18n'
import type { CaseView } from './case-view'
import { withinBackOfficeHours } from './time'

/**
 * THE NIGHT PHONE: the number a guest who cannot get in is given at night, in the same message as the way in.
 *
 * Where it comes from, in this order:
 *  1. the guest line the operator configured (CoreDeps.guestHelpPhone, GUEST_HELP_PHONE): the number that is
 *     really answered in this installation;
 *  2. the directory: the colleague of the policy's night-phone team (policyRules.backOffice.nightPhoneTeam)
 *     who holds the night phone. The contract's Party has no contact field, so the reference data carries the
 *     number as the extra property nightPhoneE164 (data/arbio/snapshot.ts).
 * No number is ever written into a text here: without one the sentence is left out.
 */

const E164 = /^\+[1-9]\d{6,14}$/

function numberOf(party: Party): string | undefined {
  if (!Object.hasOwn(party, 'nightPhoneE164')) return undefined
  const value: unknown = (party as Party & { nightPhoneE164?: unknown }).nightPhoneE164
  return typeof value === 'string' && E164.test(value) ? value : undefined
}

export function nightPhone(deps: CoreDeps): string | undefined {
  const configured = deps.guestHelpPhone
  if (typeof configured === 'string' && E164.test(configured)) return configured
  const team = deps.policyRules.backOffice.nightPhoneTeam
  const parties = typeof deps.directory.listParties === 'function' ? deps.directory.listParties({ role: 'staff' }) : []
  for (const party of parties) {
    if (party.team !== team) continue
    const number = numberOf(party)
    if (number !== undefined) return number
  }
  return undefined
}

const KNOWN = (c: CaseState, key: string): boolean => {
  const value = Object.hasOwn(c.facts, key) ? c.facts[key]?.value : undefined
  return value !== undefined && value !== null && value !== ''
}

/** The guest's stay has begun (checkIn <= now). A case without a known stay is treated as begun: never too quiet. */
function stayHasStarted(c: CaseState, deps: CoreDeps): boolean {
  const stay = deps.directory.getReservation(c.reservationId)
  if (stay === undefined) return true
  const checkIn = Date.parse(stay.checkIn)
  return !Number.isFinite(checkIn) || checkIn <= deps.clock.now().getTime()
}

/**
 * The guest of an access case cannot get in right now, and nobody has heard that they are inside: the lock
 * devices saw them standing at the door, they are at the backup key box, the door fell shut behind them, or
 * they said what happens at the door and their stay has begun. A guest who writes days before arrival that no
 * code has come yet stands at no door: that waits for the shift like any other question.
 * A locked-out case never waits for the next shift.
 */
export function guestLockedOut(c: CaseState, deps: CoreDeps): boolean {
  if (c.category !== 'access' && c.playbookId !== 'access') return false
  if (c.status === 'resolved' || c.facts['access.inside']?.value === true) return false
  if (c.facts['access.guest_at_door']?.value === true || c.facts['access.at_backup_key']?.value === true) return true
  if (Object.hasOwn(c.facts, 'access.status') && c.facts['access.status']?.value === 'locked_out') return true
  return KNOWN(c, 'access.status') && stayHasStarted(c, deps)
}

const NIGHT_LINE: LocalizedText = {
  en: 'If you get stuck, you can reach our night service by phone on {{phone}}.',
  de: 'Wenn du nicht weiterkommst, erreichst du unseren Nachtdienst telefonisch unter {{phone}}.',
}

/** By day, for a locked-out guest whose phone is almost empty: the chat may drop at any moment. */
const CHAT_MAY_DROP_LINE: LocalizedText = {
  en: 'If the chat drops, you can reach our guest support by phone on {{phone}}.',
  de: 'Falls der Chat abbricht, erreichst du unseren Gästeservice telefonisch unter {{phone}}.',
}

const SAYS_PHONE_ALMOST_EMPTY = /(?:my phone|mein (?:handy|akku)).{0,24}?(?:[0-9]|10)\s*%/i

/**
 * The guest's phone is almost empty: the fact from their words, or the plain wording of their latest message
 * ("My phone has 8% battery"). Such a guest gets the phone number in every message, because any of them can
 * be the last one they read.
 */
export function phoneAlmostEmpty(c: CaseState): boolean {
  if (Object.hasOwn(c.facts, 'guest.phone_battery_low') && c.facts['guest.phone_battery_low']?.value === true) return true
  const latest = c.transcript.findLast(entry => entry.from === 'guest')
  return latest !== undefined && SAYS_PHONE_ALMOST_EMPTY.test(latest.text)
}

/**
 * The sentence with the phone number for a locked-out guest: the night service outside the back office's
 * hours, and by day only for a guest whose phone is almost empty.
 */
export function nightLineFor(c: CaseState, deps: CoreDeps, language: LanguageTag = c.language): string | undefined {
  if (!guestLockedOut(c, deps)) return undefined
  const night = !withinBackOfficeHours(deps.clock.now(), deps.policyRules)
  if (!night && !phoneAlmostEmpty(c)) return undefined
  const phone = nightPhone(deps)
  return phone === undefined ? undefined : fill(pick(night ? NIGHT_LINE : CHAT_MAY_DROP_LINE, language), { phone })
}

export function nightLine(view: CaseView): string | undefined {
  return nightLineFor(view.case, view.deps)
}

/**
 * The text with the night line added, unless the guest was given the number in this case already. A guest
 * whose phone is almost empty gets it every time.
 */
export function withNightLine(view: CaseView, text: string, options: { repeat?: boolean } = {}): string {
  const line = nightLine(view)
  if (line === undefined) return text
  const phone = nightPhone(view.deps)
  const said = phone !== undefined && view.case.transcript.some(entry => entry.from === 'agent' && entry.historical !== true && entry.text.includes(phone))
  return said && options.repeat !== true && !phoneAlmostEmpty(view.case) ? text : `${text} ${line}`
}

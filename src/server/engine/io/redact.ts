import type { CaseId, Directory, PartyRole, RedactedText, Redactor, ReservationId, WorldState } from '@core/contracts'

/**
 * Text from outside parties, craftsmen and the back office names people the reservation redactor does not
 * know about: colleagues, cleaners, owners. Their names are replaced before the text is sealed by the
 * Redactor, which then also removes phones, e-mails, codes and (with a reservation) the guest's data.
 */

const PERSON_ROLES: Partial<Record<PartyRole, string>> = {
  staff: '[STAFF_NAME]',
  cleaner: '[CLEANER_NAME]',
  owner: '[OWNER_NAME]',
  building_management: '[PERSON_NAME]',
  guest: '[GUEST_NAME]',
  other: '[PERSON_NAME]',
}
const PERSON = '[PERSON_NAME]'
/**
 * A form of address followed by a capitalised word is a person's name even if no directory knows it
 * ("Frau Weiß" in an owner's e-mail). Firms keep their names: looksLikePerson leaves out legal forms.
 */
const ADDRESSED_UNKNOWN = /\b(Frau|Herrn?|Mr\.?|Mrs\.?|Ms\.?|Mme\.?|Signora|Signor|Sig\.(?:ra)?)(\s+(?:Dr\.?\s+)?)\p{Lu}[\p{L}'’-]+/gu
const CONTRACTOR_KINDS: Record<string, string> = { staff: '[STAFF_NAME]', cleaner: '[CLEANER_NAME]' }

const LEGAL_FORM = /\b(gmbh|ag|kg|ohg|gbr|e\.?\s?u\.?|e\.?\s?k\.?|ug|ltd|llc|inc|co|se|mbh|gesmbh|verwaltung|hausverwaltung|haustechnik|service|reinigung)\b|&/iu
const MIN_NAME_LENGTH = 3

interface NameRule {
  name: string
  placeholder: string
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function looksLikePerson(name: string): boolean {
  return name.trim().length >= MIN_NAME_LENGTH && !LEGAL_FORM.test(name)
}

function nameRules(directory: Directory, extraNames: readonly string[]): NameRule[] {
  const rules: NameRule[] = []
  for (const name of extraNames) if (looksLikePerson(name)) rules.push({ name: name.trim(), placeholder: PERSON })
  for (const party of directory.listParties()) {
    const placeholder = PERSON_ROLES[party.role]
    if (placeholder !== undefined && looksLikePerson(party.name)) rules.push({ name: party.name.trim(), placeholder })
  }
  for (const contractor of directory.listContractors()) {
    const placeholder = contractor.kind === undefined ? undefined : CONTRACTOR_KINDS[contractor.kind]
    if (placeholder !== undefined && looksLikePerson(contractor.name)) rules.push({ name: contractor.name.trim(), placeholder })
  }
  // Longer names first, so that "Anna Maria Berg" is replaced before "Anna Maria".
  return rules.sort((a, b) => b.name.length - a.name.length)
}

/**
 * Full names anywhere, last names only after a form of address ("Frau Weiß", "Mr Novak"). extraNames are
 * people the directory may not know, such as the sender of an outside message.
 */
export function replacePeople(text: string, directory: Directory, extraNames: readonly string[] = []): string {
  let result = text.normalize('NFC')
  for (const rule of nameRules(directory, extraNames)) {
    const full = new RegExp(`(?<![\\p{L}\\p{N}])${escape(rule.name.normalize('NFC'))}(?![\\p{L}\\p{N}])`, 'giu')
    result = result.replace(full, rule.placeholder)
    const parts = rule.name.split(/\s+/)
    const last = parts[parts.length - 1]
    if (parts.length > 1 && last !== undefined && last.length >= MIN_NAME_LENGTH) {
      const addressed = new RegExp(`\\b(Frau|Herr|Herrn|Mr\\.?|Mrs\\.?|Ms\\.?)\\s+${escape(last.normalize('NFC'))}(?![\\p{L}\\p{N}])`, 'gu')
      result = result.replace(addressed, `$1 ${rule.placeholder}`)
    }
  }
  return result.replace(ADDRESSED_UNKNOWN, `$1$2${PERSON}`)
}

/**
 * A lone first or last name of a person the directory lists ("Jelena weiss Bescheid"). The reservation
 * redactor does this itself; it is needed here for text that concerns no stay at all.
 */
const PART_PLACEHOLDERS: ReadonlySet<string> = new Set(['[STAFF_NAME]', '[CLEANER_NAME]'])

function replaceNameParts(text: string, directory: Directory): string {
  let result = text
  for (const rule of nameRules(directory, [])) {
    // Colleagues and cleaners only: a party of another role can be a firm or an office ("Stadtwerke Wien").
    if (!PART_PLACEHOLDERS.has(rule.placeholder)) continue
    for (const part of rule.name.normalize('NFC').split(/\s+/)) {
      if (part.length < MIN_NAME_LENGTH || !/^\p{Lu}/u.test(part)) continue
      result = result.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escape(part)}(?![\\p{L}\\p{N}])`, 'gu'), rule.placeholder)
    }
  }
  return result
}

/** One id, a list of ids or none: the stays whose guests a text may name, each once. */
function staysOf(reservations: ReservationId | readonly (ReservationId | undefined)[] | undefined): ReservationId[] {
  const list = reservations === undefined ? [] : typeof reservations === 'string' ? [reservations] : reservations
  return [...new Set(list.filter((id): id is ReservationId => id !== undefined))]
}

/**
 * Seals a text from outside for a model. A text can concern several stays (a building ticket, a bundled
 * back-office question): the redactor of every one of them is applied in turn, so that each guest's name,
 * contact data and codes go, and the generic patterns run with each of them. Without any stay the people of
 * the directory are replaced by name part as well and the patterns alone seal the text.
 */
export function redactOutside(
  text: string,
  deps: { directory: Directory; redactor: Redactor },
  reservations?: ReservationId | readonly (ReservationId | undefined)[],
  extraNames: readonly string[] = [],
): RedactedText {
  const withoutPeople = replacePeople(text, deps.directory, extraNames)
  const stays = staysOf(reservations)
  if (stays.length === 0) return deps.redactor.generic(replaceNameParts(withoutPeople, deps.directory))
  let sealed = deps.redactor.forReservation(stays[0] as ReservationId)(withoutPeople)
  for (const reservationId of stays.slice(1)) sealed = deps.redactor.forReservation(reservationId)(sealed)
  return sealed
}

/** The stays behind a set of cases, in the order of the cases. */
export function staysOfCases(world: WorldState, caseIds: readonly CaseId[]): ReservationId[] {
  return staysOf(caseIds.map(caseId => world.cases[caseId]?.reservationId))
}

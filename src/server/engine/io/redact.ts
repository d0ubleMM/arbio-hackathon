import type { Directory, PartyRole, RedactedText, Redactor, ReservationId } from '@core/contracts'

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

export function redactOutside(
  text: string,
  deps: { directory: Directory; redactor: Redactor },
  reservationId?: ReservationId,
  extraNames: readonly string[] = [],
): RedactedText {
  const withoutPeople = replacePeople(text, deps.directory, extraNames)
  return reservationId === undefined ? deps.redactor.generic(withoutPeople) : deps.redactor.forReservation(reservationId)(withoutPeople)
}

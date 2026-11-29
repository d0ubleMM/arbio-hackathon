/**
 * Protect the case brief, captions and stored text. Guest microphone audio is transcribed locally before provider-bound text is redacted.
 * This is a conservative pattern filter, not a guarantee: it removes e-mail addresses, phone numbers and
 * codes that follow words like "code", "PIN" or "Tür". Names cannot be detected reliably and are not handled.
 */

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
// +49 170 1234567, 0170-1234567, (030) 123 456 78 ... at least 7 digits overall
const PHONE = /(?:\+|00)?\d[\d\s()/.-]{5,}\d/g
const CODE_WORDS =
  /\b(code|pin|passwort|password|kennwort|t[üu]rcode|tuer|t[üu]r|door|schl[üu]ssel|key ?box|schlüsselbox|safe|zugang|access)\b/i
const SHORT_NUMBER = /\b\d{3,8}\b/g

function digitCount(s: string): number {
  return (s.match(/\d/g) ?? []).length
}

export function redactPersonalData(text: string, language = 'de'): string {
  const en = language.startsWith('en')
  let out = text.replace(EMAIL, en ? '[e-mail]' : '[E-Mail]')
  out = out.replace(PHONE, (m) => (digitCount(m) >= 7 ? (en ? '[number]' : '[Nummer]') : m))
  if (CODE_WORDS.test(out)) out = out.replace(SHORT_NUMBER, en ? '[code]' : '[Code]')
  return out
}

/** True if a string looks like it carries personal data (used to refuse briefs that break the contract). */
export function looksPersonal(text: string): boolean {
  if (EMAIL.test(text)) {
    EMAIL.lastIndex = 0
    return true
  }
  EMAIL.lastIndex = 0
  const phones = text.match(PHONE) ?? []
  return phones.some((m) => digitCount(m) >= 7)
}

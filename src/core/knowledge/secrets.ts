import type { FactValue } from '@core/contracts'

/**
 * Door codes, key box codes and wifi passwords travel only as SecretRef (security rule 2). The knowledge store
 * feeds craftsman briefs, the back-office list and later cases, so a secret that slipped into a report or an
 * answer must not be copied into it. Error codes ("F.28", "Fehlercode F28") are not secrets and stay.
 */
const SECRET_KEY_WORDS = new Set([
  'code',
  'codes',
  'pin',
  'pins',
  'password',
  'passwords',
  'passwort',
  'passcode',
  'passwd',
  'pwd',
  'kennwort',
  'secret',
  'combination',
  'kombination',
])

const ERROR_WORDS = new Set(['error', 'errors', 'fault', 'fehler', 'fehlercode', 'errorcode', 'stoerung', 'störung'])

/** "Code 4711", "Türcode: 4711", "PIN 1234", "WLAN-Passwort ist Sommer2026"; not "Fehlercode F28". */
const SECRET_IN_TEXT = new RegExp(
  [
    '(?<!\\p{L})',
    '(?<!(?:error|fault|fehler|störungs|stoerungs)[\\s-]?)',
    '(?:haus|tür|tuer|door|zugangs|access|schlüssel|schluessel|schlüsselkasten|keybox|lockbox|key|safe|tor|gate|wlan|wifi|wi-fi)?[\\s-]?',
    '(?:code|pin|passwor[dt]|kennwort|kombination|combination)',
    '[^\\p{L}\\p{N}]{0,3}(?:(?:ist|is|lautet|=)[^\\p{L}\\p{N}]{0,3})?',
    '[\\p{L}\\p{N}-]*\\p{N}',
  ].join(''),
  'iu',
)

export function keyLooksSecret(key: string): boolean {
  const words = key.toLowerCase().split(/[._-]+/)
  if (words.some((word) => ERROR_WORDS.has(word))) return false
  return words.some((word) => SECRET_KEY_WORDS.has(word) || word.endsWith('code') || word.endsWith('password') || word.endsWith('passwort'))
}

function textLooksSecret(text: string): boolean {
  return SECRET_IN_TEXT.test(text)
}

export function valueLooksSecret(value: FactValue | undefined): boolean {
  if (typeof value === 'string') return textLooksSecret(value)
  if (Array.isArray(value)) return value.some(textLooksSecret)
  return false
}

export function looksSecret(key: string, value: FactValue | undefined): boolean {
  return keyLooksSecret(key) || valueLooksSecret(value)
}

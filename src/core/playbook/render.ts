import type { UnitAttributeValue } from '@core/contracts'
import { secretWordIn } from './secrets'

/**
 * Deliberately wide: whatever stands between "{{unit." and "}}" is taken as the key. A key with unusual
 * characters is then either filled or reported as missing, never passed on to the guest unnoticed.
 */
const UNIT_PLACEHOLDER = /\{\{\s*unit\.([^{}]+)\}\}/g

/** What a placeholder is replaced with, or undefined when the attribute cannot fill it. */
function attributeText(attributes: Record<string, UnitAttributeValue>, key: string): string | undefined {
  if (secretWordIn(key) !== undefined) return undefined
  const value: unknown = Object.hasOwn(attributes, key) ? attributes[key] : undefined
  if (typeof value === 'string') return value.trim() === '' ? undefined : value
  if (typeof value === 'boolean') return String(value)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/**
 * Replaces {{unit.<attributeKey>}} placeholders. A placeholder that cannot be filled stays in the text and
 * its attribute key is listed under missing, so the caller must not send the text while missing is
 * non-empty. Other placeholders such as {{value}} are left alone. A key that looks like a secret is never
 * filled, whatever the attributes hold, and is reported as missing.
 */
export function renderInstruction(
  template: string,
  attributes: Record<string, UnitAttributeValue>,
): { text: string; missing: string[] } {
  const missing: string[] = []
  const text = template.replace(UNIT_PLACEHOLDER, (placeholder: string, inner: string) => {
    const key = inner.trim()
    if (key === '') return placeholder
    const filled = attributeText(attributes, key)
    if (filled !== undefined) return filled
    if (!missing.includes(key)) missing.push(key)
    return placeholder
  })
  return { text, missing }
}

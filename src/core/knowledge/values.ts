import type { FactSpec, FactValue, UnitAttributeValue } from '@core/contracts'

function normaliseText(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Equality as people mean it: "Grohe  Eurosmart" and "grohe eurosmart" are the same value. */
export function sameValue(a: FactValue, b: FactValue): boolean {
  if (typeof a === 'string' && typeof b === 'string') return normaliseText(a) === normaliseText(b)
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => {
      const other = b[index]
      return other !== undefined && normaliseText(item) === normaliseText(other)
    })
  }
  return a === b
}

/** null, blank text and empty lists say nothing and are never stored or asserted. */
export function isMeaningful(value: FactValue | undefined): value is Exclude<FactValue, null> {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.some((item) => item.trim() !== '')
  return true
}

/** Stored knowledge as a unit attribute. Lists become one line; nothing meaningful gives undefined. */
export function toAttributeValue(value: FactValue): UnitAttributeValue | undefined {
  if (!isMeaningful(value)) return undefined
  if (Array.isArray(value)) return value.filter((item) => item.trim() !== '').join(', ')
  return value
}

const TRUE_WORDS = new Set(['true', 'yes', 'ja', 'y', 'j'])
const FALSE_WORDS = new Set(['false', 'no', 'nein', 'n'])

function asBoolean(value: FactValue): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return undefined
  const word = normaliseText(value)
  if (TRUE_WORDS.has(word)) return true
  if (FALSE_WORDS.has(word)) return false
  return undefined
}

function asNumber(value: FactValue): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string' || !/^\s*-?\d+([.,]\d+)?\s*$/.test(value)) return undefined
  return Number(value.trim().replace(',', '.'))
}

function asText(value: FactValue): string | undefined {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return value === null ? undefined : value.join(', ')
}

/**
 * The value in the shape the playbook fact expects, or undefined if it does not fit. A staff answer passed
 * through a model, so an enum value outside the options is dropped rather than asserted.
 */
export function valueForSpec(spec: FactSpec, value: FactValue): FactValue | undefined {
  if (!isMeaningful(value)) return undefined
  switch (spec.type) {
    case 'boolean':
      return asBoolean(value)
    case 'number':
      return asNumber(value)
    case 'enum': {
      const text = asText(value)
      if (text === undefined) return undefined
      return (spec.options ?? []).find((option) => normaliseText(option) === normaliseText(text))
    }
    case 'text':
      return asText(value)
  }
}

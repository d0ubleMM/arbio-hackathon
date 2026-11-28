import type { LanguageTag, LocalizedText } from '@core/contracts'

/** Picks the text for a language, falling back to the base language ("de-AT" -> "de") and then to English. */
export function pick(text: LocalizedText, language: LanguageTag): string {
  const exact = text[language]
  if (exact !== undefined) return exact
  const base = language.split('-')[0]
  const byBase = base ? text[base] : undefined
  return byBase !== undefined ? byBase : text.en
}

/** Replaces {{name}} placeholders. Unknown placeholders are left in place so that they are noticed. */
export function fill(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name: string) => {
    const value = params[name]
    return value === undefined ? match : String(value)
  })
}

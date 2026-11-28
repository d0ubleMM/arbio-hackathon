import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ApiError } from '../api/client'
import type { Lang } from './format'
import { de, en, interpolate, type MsgKey } from './strings'

export type Translate = (key: MsgKey, vars?: Record<string, string | number>) => string

interface I18nValue {
  lang: Lang
  setLang: (lang: Lang) => void
  t: Translate
}

const STORAGE_KEY = 'arbio-lang'

function stored(): Lang | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY)
    return value === 'de' || value === 'en' ? value : null
  } catch {
    return null
  }
}

export function makeTranslate(lang: Lang): Translate {
  const table = lang === 'de' ? de : en
  return (key, vars) => interpolate(table[key] ?? de[key] ?? key, vars)
}

const I18nContext = createContext<I18nValue>({ lang: 'de', setLang: () => {}, t: makeTranslate('de') })

/** App-wide language: German by default, remembered on this device. */
export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => stored() ?? 'de')
  const setLang = useCallback((next: Lang) => {
    setLangState(next)
    try {
      localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // private mode
    }
  }, [])
  const value = useMemo(() => ({ lang, setLang, t: makeTranslate(lang) }), [lang, setLang])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

/**
 * A nested language scope. Guest pages use it so that the guest view's language wins over the device
 * preference, while the toggle still works for this page.
 */
export function LanguageScope({ lang, setLang, children }: { lang: Lang; setLang: (lang: Lang) => void; children: ReactNode }) {
  const value = useMemo(() => ({ lang, setLang, t: makeTranslate(lang) }), [lang, setLang])
  useEffect(() => {
    document.documentElement.lang = lang
  }, [lang])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nValue {
  return useContext(I18nContext)
}

export function errorText(t: Translate, error: ApiError): string {
  // The server's message is safe to show, but our own sentence is written for the reader; prefer it.
  return t(`err.${error.code}` as MsgKey)
}

export function LanguageToggle({ className }: { className?: string }) {
  const { lang, setLang, t } = useI18n()
  return (
    <div className={['lang-toggle', className].filter(Boolean).join(' ')} role="group" aria-label={t('common.language')}>
      {(['de', 'en'] as const).map((code) => (
        <button key={code} type="button" lang={code} aria-pressed={lang === code} onClick={() => setLang(code)}>
          {code.toUpperCase()}
        </button>
      ))}
    </div>
  )
}

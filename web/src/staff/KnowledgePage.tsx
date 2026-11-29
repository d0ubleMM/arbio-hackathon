import { useEffect, useMemo, useState, type FormEvent } from 'react'
import type { KnowledgeRow, KnowledgeScope, RuleProposalCard } from '@core/contracts'
import { api, type ApiError } from '../api/client'
import { NowProvider, useNow } from '../app/context'
import { formatDateTime, formatDay } from '../app/format'
import { errorText, useI18n } from '../app/i18n'
import { fixtureFor } from '../fixtures'
import { ScopeChip } from './components/Chips'
import { factValueText, humanKey } from './StaffCasePage'
import { useStaffWorkspace } from './StaffPage'
import { isSessionLost } from '../api/scope'

/** /staff/knowledge: what the team taught the assistant, and rules it proposes. */
export function KnowledgePage() {
  const { demo, inbox, signedOut, mutationVersion } = useStaffWorkspace()
  const fixture = demo ? fixtureFor(demo, 'staffKnowledge') : null
  const [rows, setRows] = useState<KnowledgeRow[] | undefined>(fixture?.rows)
  const [fixtureRules, setFixtureRules] = useState<RuleProposalCard[]>(fixture?.rules ?? [])
  const rules = fixture ? fixtureRules : inbox.view?.ruleProposals ?? []
  const [error, setError] = useState<ApiError | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (fixture) return
    let cancelled = false
    void api.staffKnowledgeList().then((result) => {
      if (cancelled) return
      if (result.ok) {
        setRows(result.data)
        setError(null)
      } else if (isSessionLost(result.error)) signedOut()
      else setError(result.error)
    })
    return () => {
      cancelled = true
    }
  }, [fixture?.name, attempt, signedOut, mutationVersion])

  const reload = () => setAttempt((n) => n + 1)
  const guard = async (call: () => Promise<{ ok: true; data: { ok: boolean; reason?: string } } | { ok: false; error: ApiError }>): Promise<string | null> => {
    if (fixture) return null
    const result = await call()
    if (!result.ok) {
      if (isSessionLost(result.error)) signedOut()
      return result.error.message || result.error.code
    }
    if (!result.data.ok) return result.data.reason ?? 'invalid_request'
    reload()
    inbox.reload()
    return null
  }

  return (
    <NowProvider frozen={fixture?.now}>
      <KnowledgeScreen
        rows={rows}
        rules={rules}
        error={error}
        demo={!!fixture}
        onAdd={(key, value, scope, note) => guard(() => api.staffKnowledgeAdd({ key, value, scope, note }))}
        onRetire={(knowledgeId, reason) => {
          if (fixture) setRows((current) => current?.filter((row) => row.knowledgeId !== knowledgeId))
          return guard(() => api.staffKnowledgeRetire(knowledgeId, { reason }))
        }}
        onDecide={(ruleProposalId, approved) => {
          if (fixture) setFixtureRules((current) => current.filter((rule) => rule.ruleProposalId !== ruleProposalId))
          return guard(() => api.staffRuleDecide(ruleProposalId, { approved }))
        }}
      />
    </NowProvider>
  )
}

interface ScreenProps {
  rows: KnowledgeRow[] | undefined
  rules: RuleProposalCard[]
  error: ApiError | null
  demo: boolean
  onAdd: (key: string, value: string, scope: KnowledgeScope, note?: string) => Promise<string | null>
  onRetire: (knowledgeId: string, reason: string) => Promise<string | null>
  onDecide: (ruleProposalId: string, approved: boolean) => Promise<string | null>
}

function scopeKey(scope: KnowledgeScope): string {
  return scope.level === 'unit' ? `unit:${scope.unitId}` : scope.level === 'building' ? `building:${scope.buildingId}` : 'global'
}

function KnowledgeScreen({ rows, rules, error, onAdd, onRetire, onDecide }: ScreenProps) {
  const { t, lang } = useI18n()
  const now = useNow()
  const [retiring, setRetiring] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [form, setForm] = useState({ key: '', value: '', scope: 'global', note: '' })
  const [problem, setProblem] = useState<string | null>(null)

  const scopes = useMemo(() => {
    const map = new Map<string, { scope: KnowledgeScope; label: string }>([['global', { scope: { level: 'global' }, label: t('scope.global') }]])
    for (const row of rows ?? []) map.set(scopeKey(row.scope), { scope: row.scope, label: row.scopeLabel })
    return map
  }, [rows, t])

  if (!rows) {
    return (
      <main className="staff-center">
        <p className="quiet">{error ? errorText(t, error) : t('common.loading')}</p>
      </main>
    )
  }

  const add = async (event: FormEvent) => {
    event.preventDefault()
    const scope = scopes.get(form.scope)?.scope ?? { level: 'global' }
    const result = await onAdd(form.key.trim(), form.value.trim(), scope, form.note.trim() || undefined)
    setProblem(result)
    if (!result) setForm({ key: '', value: '', scope: 'global', note: '' })
  }

  return (
    <main className="page">
      <header className="page-head">
        <h1 className="page-title">{t('kn.title')}</h1>
        <p className="quiet">{t('kn.intro')}</p>
      </header>

      {rules.length > 0 && (
        <section className="panel" aria-labelledby="rules-title">
          <h2 id="rules-title" className="panel__title">
            {t('kn.rules')}
          </h2>
          <ul className="rules">
            {rules.map((rule) => (
              <li key={rule.ruleProposalId} className="rule" data-rule={rule.ruleProposalId}>
                <p className="rule__text">{rule.text}</p>
                <p className="quiet">
                  {t('kn.basedOn', { n: rule.basedOnCount })} · <span className="num">{formatDay(rule.proposedAt, now, lang)}</span>
                </p>
                <div className="actions">
                  <button type="button" className="btn btn--primary btn--small" onClick={() => void onDecide(rule.ruleProposalId, true).then(setProblem)}>
                    {t('kn.accept')}
                  </button>
                  <button type="button" className="btn btn--secondary btn--small" onClick={() => void onDecide(rule.ruleProposalId, false).then(setProblem)}>
                    {t('kn.decline')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="panel" aria-labelledby="kn-list">
        <h2 id="kn-list" className="visually-hidden">
          {t('kn.title')}
        </h2>
        {rows.length === 0 ? (
          <p className="quiet">{t('kn.empty')}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">{t('kn.key')}</th>
                <th scope="col">{t('kn.value')}</th>
                <th scope="col">{t('kn.scope')}</th>
                <th scope="col">{t('kn.since')}</th>
                <th scope="col">
                  <span className="visually-hidden">{t('kn.retire')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.knowledgeId}>
                  <th scope="row">
                    <span className="tag tag--outline tag--neutral">{t(`kn.kind.${row.kind}`)}</span> {humanKey(row.key)}
                  </th>
                  <td>
                    {factValueText(row.value, t)}
                    {row.note && <p className="quiet table__note">{row.note}</p>}
                  </td>
                  <td>
                    <ScopeChip level={row.scope.level} label={row.scope.level === 'global' ? undefined : row.scopeLabel} />
                  </td>
                  <td className="num quiet">{formatDateTime(row.at, lang)}</td>
                  <td>
                    {retiring === row.knowledgeId ? (
                      <form
                        className="inline-form inline-form--tight"
                        onSubmit={(event) => {
                          event.preventDefault()
                          if (!reason.trim()) return
                          void onRetire(row.knowledgeId, reason.trim()).then((result) => {
                            setProblem(result)
                            setRetiring(null)
                            setReason('')
                          })
                        }}
                      >
                        <label className="visually-hidden" htmlFor={`retire-${row.knowledgeId}`}>
                          {t('kn.retireReason')}
                        </label>
                        <input id={`retire-${row.knowledgeId}`} className="input input--small" placeholder={t('kn.retireReason')} value={reason} onChange={(event) => setReason(event.target.value)} autoFocus />
                        <button type="submit" className="btn btn--secondary btn--small" disabled={!reason.trim()}>
                          {t('kn.retire')}
                        </button>
                      </form>
                    ) : (
                      <button type="button" className="link-button link-button--small" onClick={() => setRetiring(row.knowledgeId)}>
                        {t('kn.retire')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="panel" aria-labelledby="kn-add">
        <h2 id="kn-add" className="panel__title">
          {t('kn.add')}
        </h2>
        <form className="form-grid" onSubmit={(event) => void add(event)}>
          <label className="field">
            <span className="field__label">{t('kn.key')}</span>
            <input className="input" value={form.key} onChange={(event) => setForm({ ...form, key: event.target.value })} required maxLength={120} />
          </label>
          <label className="field">
            <span className="field__label">{t('kn.value')}</span>
            <input className="input" value={form.value} onChange={(event) => setForm({ ...form, value: event.target.value })} required maxLength={500} />
          </label>
          <label className="field">
            <span className="field__label">{t('kn.scope')}</span>
            <select className="input" value={form.scope} onChange={(event) => setForm({ ...form, scope: event.target.value })}>
              {[...scopes.entries()].map(([key, entry]) => (
                <option key={key} value={key}>
                  {entry.scope.level === 'global' ? entry.label : `${t(`scope.${entry.scope.level}`)} · ${entry.label}`}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field__label">{t('kn.note')}</span>
            <input className="input" value={form.note} onChange={(event) => setForm({ ...form, note: event.target.value })} maxLength={500} />
          </label>
          <div className="form-grid__end">
            <button type="submit" className="btn btn--primary" disabled={!form.key.trim() || !form.value.trim()}>
              {t('kn.save')}
            </button>
          </div>
        </form>
        {problem && (
          <p className="field-hint is-urgent" role="alert">
            {problem}
          </p>
        )}
      </section>
    </main>
  )
}

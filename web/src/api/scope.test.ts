import { describe, expect, it } from 'vitest'
import type { ApiError, ApiResult } from './client'
import { applyResult, applyView, emptyScoped, isAccessError, readScoped, scopeOf, type ScopedState } from './scope'

interface View {
  caseId: string
  guest: string
  updatedAt: string
}

const anna: View = { caseId: 'cas-1', guest: 'Anna', updatedAt: '2026-11-28T10:00:00.000Z' }
const ben: View = { caseId: 'cas-2', guest: 'Ben', updatedAt: '2026-11-28T09:00:00.000Z' }
const ok = (data: View): ApiResult<View> => ({ ok: true, data })
const failed = (status: number, code: ApiError['code']): ApiResult<View> => ({ ok: false, error: { status, code, message: '' } })
const newer = (current: View | undefined, next: View) => (current && current.updatedAt > next.updatedAt ? current : next)

const first = scopeOf('token-anna', 'cas-1')
const second = scopeOf('token-ben', 'cas-2')

describe('scope guard', () => {
  it('keys a scope by every part, without ambiguity', () => {
    expect(scopeOf('a', 'b')).toBe(scopeOf('a', 'b'))
    expect(scopeOf('a/b', 'c')).not.toBe(scopeOf('a', 'b/c'))
    expect(scopeOf('ab', '')).not.toBe(scopeOf('a', 'b'))
  })

  it('never shows the view of the previous link after a switch, before anything loaded', () => {
    const loaded = applyResult(emptyScoped<View>(first), first, first, ok(anna), newer)
    expect(readScoped(loaded, first).view).toEqual(anna)
    // The guest opened another link: the same state, read for the new scope, is empty at once.
    expect(readScoped(loaded, second)).toEqual({ view: undefined, error: null })
  })

  it('drops a load that answers for an older scope', () => {
    const state = emptyScoped<View>(second)
    const late = applyResult(state, first, second, ok(anna), newer)
    expect(late).toBe(state)
    expect(readScoped(late, second).view).toBeUndefined()
  })

  it('drops stream events and action responses of an older scope', () => {
    const onBen = applyResult(emptyScoped<View>(second), second, second, ok(ben), newer)
    const stale = applyView(onBen, first, second, anna, newer)
    expect(readScoped(stale, second).view).toEqual(ben)
  })

  it('does not merge the old view into the new scope, even if the old one is newer', () => {
    const onAnna = applyResult(emptyScoped<View>(first), first, first, ok(anna), newer)
    // Anna's view is newer than Ben's, so a scope-blind newerView() would keep showing Anna.
    const switched = applyResult(onAnna, second, second, ok(ben), newer)
    expect(readScoped(switched, second).view).toEqual(ben)
  })

  it('shows a 401 or 404 instead of the old view of a new link', () => {
    const onAnna = applyResult(emptyScoped<View>(first), first, first, ok(anna), newer)
    const denied = applyResult(onAnna, second, second, failed(401, 'unauthorized'), newer)
    expect(readScoped(denied, second)).toEqual({ view: undefined, error: { status: 401, code: 'unauthorized', message: '' } })
  })

  it('forgets the view of the same link when access is gone', () => {
    const onAnna = applyResult(emptyScoped<View>(first), first, first, ok(anna), newer)
    for (const result of [failed(401, 'unauthorized'), failed(403, 'forbidden'), failed(404, 'not_found')]) {
      const next = applyResult(onAnna, first, first, result, newer)
      expect(next.view).toBeUndefined()
      expect(readScoped(next, first).error).not.toBeNull()
    }
  })

  it('keeps the current view on a passing network problem, with the error to show', () => {
    const onAnna = applyResult(emptyScoped<View>(first), first, first, ok(anna), newer)
    const offline = applyResult(onAnna, first, first, failed(0, 'unavailable'), newer)
    expect(readScoped(offline, first).view).toEqual(anna)
    expect(readScoped(offline, first).error?.code).toBe('unavailable')
    const back = applyView(offline, first, first, { ...anna, updatedAt: '2026-11-28T10:01:00.000Z' }, newer)
    expect(readScoped(back, first).error).toBeNull()
  })

  it('treats link, sign-in and not-found failures as access errors', () => {
    expect(isAccessError({ status: 404, code: 'not_found', message: '' })).toBe(true)
    expect(isAccessError({ status: 401, code: 'unauthorized', message: '' })).toBe(true)
    expect(isAccessError({ status: 0, code: 'unavailable', message: '' })).toBe(false)
    expect(isAccessError({ status: 429, code: 'rate_limited', message: '' })).toBe(false)
  })

  it('replaces by default when no merge is given', () => {
    const state: ScopedState<View> = { scope: first, view: anna, error: null }
    expect(applyResult(state, first, first, ok({ ...anna, updatedAt: '2026-11-28T08:00:00.000Z' })).view?.updatedAt).toBe('2026-11-28T08:00:00.000Z')
  })
})

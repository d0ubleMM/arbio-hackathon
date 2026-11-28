import type { ApiError, ApiResult } from './client'

/*
 * Private state is bound to the scope it was loaded for: a guest link plus case id, a guest link alone, a staff
 * case id. A page reads its state only through its current scope, so the moment the scope changes, nothing of
 * the previous guest or case is visible. Loads, stream events and action responses carry the scope they were
 * started for and are dropped when the page has moved on. React-free, so it is tested on its own.
 */

/** An opaque scope key. Built from parts so that ("a/b", "c") and ("a", "b/c") never collide. */
export type Scope = string & { readonly __scope: unique symbol }

export function scopeOf(...parts: readonly (string | null | undefined)[]): Scope {
  return JSON.stringify(parts.map((part) => part ?? null)) as Scope
}

export interface ScopedState<T> {
  scope: Scope
  view: T | undefined
  error: ApiError | null
}

export function emptyScoped<T>(scope: Scope, view?: T): ScopedState<T> {
  return { scope, view, error: null }
}

/** What a page may render for `scope`: nothing that belongs to another one. */
export function readScoped<T>(state: ScopedState<T>, scope: Scope): { view: T | undefined; error: ApiError | null } {
  return state.scope === scope ? { view: state.view, error: state.error } : { view: undefined, error: null }
}

/** The link or sign-in is not valid (any more) or the case does not exist: nothing of it may stay on screen. */
export function isAccessError(error: ApiError): boolean {
  return error.status === 401 || error.status === 403 || error.status === 404 || error.code === 'unauthorized' || error.code === 'forbidden' || error.code === 'not_found'
}

type Merge<T> = (current: T | undefined, next: T) => T
const replace = <T>(_current: T | undefined, next: T): T => next

/**
 * Applies a result requested for `requested` while the page is on `current`. A result of an older scope is
 * dropped; a view never merges with the view of another scope; an access error removes the view.
 */
export function applyResult<T>(state: ScopedState<T>, requested: Scope, current: Scope, result: ApiResult<T>, merge: Merge<T> = replace): ScopedState<T> {
  if (requested !== current) return state
  const base = state.scope === current ? state.view : undefined
  if (result.ok) return { scope: current, view: merge(base, result.data), error: null }
  return { scope: current, view: isAccessError(result.error) ? undefined : base, error: result.error }
}

/** A view pushed by the stream or returned by an action, which was started for `from`. */
export function applyView<T>(state: ScopedState<T>, from: Scope, current: Scope, next: T, merge: Merge<T> = replace): ScopedState<T> {
  return applyResult(state, from, current, { ok: true, data: next }, merge)
}

/**
 * The back-office session is gone (401) or no longer allowed (403). The private inbox, board or case must leave
 * the screen and the sign-in must show; a 404 or a server error is not a sign-in problem.
 */
export function isSessionLost(error: ApiError): boolean {
  return error.status === 401 || error.status === 403 || error.code === 'unauthorized' || error.code === 'forbidden'
}

import { isoTime } from '@core/contracts'
import type { Actor, EngineDeps, EventEnvelope, EventPayload, IsoTime, NewEvent } from '@core/contracts'
import type { MediaTools } from './media-tools'

/**
 * What every part of the engine I/O works with: the engine's dependencies, the local media tools and the
 * current time. Log lines written from here never carry content (bodies, transcripts, addresses, codes).
 */
export interface IoContext {
  readonly deps: EngineDeps
  readonly tools: MediaTools
  now(): IsoTime
}

export const PERCEPTION_ACTOR: Actor = { kind: 'agent', component: 'perception' }
export const EFFECTS_ACTOR: Actor = { kind: 'agent', component: 'effects' }

export function createContext(deps: EngineDeps, tools: MediaTools): IoContext {
  return { deps, tools, now: () => isoTime(deps.clock.now()) }
}

export function newEvent<P extends EventPayload>(actor: Actor, payload: P, cause?: EventEnvelope): NewEvent<P> {
  return cause === undefined ? { actor, payload } : { actor, causedBy: cause.id, payload }
}

const SAFE_KIND = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/

/** A short identifier for an error: its code or class name, never its message (messages can echo content). */
export function errorKind(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code: unknown = Reflect.get(error, 'code')
    if (typeof code === 'string' && SAFE_KIND.test(code)) return code
    const name: unknown = Reflect.get(error, 'name')
    if (typeof name === 'string' && SAFE_KIND.test(name)) return name
  }
  return 'unknown'
}

/** Runs one piece of outside work. A throw becomes the fallback and one log line without content. */
export async function attempt<T>(
  ctx: IoContext,
  what: string,
  fields: Record<string, string | number | boolean | undefined>,
  work: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await work()
  } catch (error) {
    ctx.deps.logger.warn(`engine io: ${what} failed`, { ...fields, error: errorKind(error) })
    return fallback
  }
}

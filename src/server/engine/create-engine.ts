import type { EngineDeps } from '@core/contracts'
import { createEngineWithIo } from './engine'
import type { EngineHandle } from './engine'
import { createEngineIo } from './io'

/** The engine with its real I/O half (src/server/engine/io). */
export function createEngine(deps: EngineDeps): EngineHandle {
  return createEngineWithIo(deps, createEngineIo(deps))
}

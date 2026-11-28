/**
 * The engine: the only place where core logic meets I/O. The names below are the ones the module manifest
 * lists for '@server/engine', plus the parts the composition root and the replayer need.
 *
 * Wiring with a live service (the service needs the sink before the engine exists):
 *   let engine: EngineHandle | undefined
 *   const sink = createLiveSink({ media, uploadValidator, logger, host: () => engine })
 *   const live = createLiveInspection(sink)
 *   engine = createEngine({ ...deps, extensions: { ...deps.extensions, live } })
 */
export { createEngine } from './create-engine'
export { createEngineWithIo, coreDepsOf } from './engine'
export type { EngineHandle } from './engine'
export { createIdGenerator } from './ids'
export { systemClock, createSettableClock } from './clock'
export type { ResettableClock } from './clock'
export { createLiveSink } from './live-sink'
export { createRetentionSweep, mediaDueForDeletion, DEFAULT_RETENTION_DAYS } from './retention'
export type { RetentionSweep } from './retention'
export type { LiveSinkHost, LiveSinkOptions } from './live-sink'
export { MAX_ROUNDS, MAX_STEPS_PER_CASE } from './loop'

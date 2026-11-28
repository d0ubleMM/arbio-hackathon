/**
 * ClickHouse adapter: the event log as system of record (payloads sealed before they leave the server),
 * the analytics sink, and the five reports of the Analytics port.
 *
 * Each factory accepts a third argument with a client override. Passing the same client to all three
 * shares one connection pool (createClickHouseClient builds it from the config); tests pass a fake.
 */
export { createClickHouseSink } from './sink'
export type { ClickHouseEventSink, ClickHouseSinkOptions, ClickHouseSinkStats } from './sink'

export { createClickHouseAnalytics } from './analytics'
export type { ClickHouseAnalytics, ClickHouseAnalyticsOptions } from './analytics'

export { createClickHouseEventStore, EventLogIntegrityError } from './event-store'
export type { ClickHouseEventStore, ClickHouseEventStoreOptions } from './event-store'

export { clickHouseSchema } from './schema'

export { CLOUD_IDLE_HINT, clickHouseStreamKey, createClickHouseClient, isConnectionFailure } from './client'
export type { ClickHouseClientLike } from './client'

export { ANALYTICS_LABEL_KEYS, ANALYTICS_NUMBER_KEYS } from './convention'
export type { AnalyticsLabelKey, AnalyticsNumberKey } from './convention'

export { similarCasesQuery } from './precedents'
export type { PreparedQuery, SimilarCasesInput } from './precedents'

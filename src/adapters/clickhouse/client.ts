import { ClickHouseLogLevel, createClient } from '@clickhouse/client'
import type { ClickHouseSettings } from '@clickhouse/client'
import type { ClickHouseConfig } from '@core/contracts'

/**
 * The slice of the official @clickhouse/client that this adapter uses. The official client satisfies it
 * structurally, so one shared client can be handed to all three factories; tests hand in an in-memory fake
 * and never need a server.
 */
export interface ClickHouseClientLike {
  query(params: {
    query: string
    format: 'JSONEachRow'
    query_params?: Record<string, unknown>
    clickhouse_settings?: ClickHouseSettings
  }): Promise<{ json(): Promise<unknown> }>
  insert(params: {
    table: string
    values: ReadonlyArray<Record<string, unknown>>
    format: 'JSONEachRow'
    clickhouse_settings?: ClickHouseSettings
  }): Promise<unknown>
  command(params: { query: string; clickhouse_settings?: ClickHouseSettings }): Promise<unknown>
  close(): Promise<void>
}

export type ClickHouseTable =
  | 'events'
  | 'analytics_events'
  | 'report_contractor_punctuality'
  | 'report_coverage_gaps'
  | 'report_repeat_reports'
  | 'report_question_rate'
  | 'report_resolution_times'

const REQUEST_TIMEOUT_MS = 30_000
const DATABASE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/**
 * An INSERT that returns once the rows are written. Current servers buffer inserts by default
 * (async_insert = 1) and answer only after their flush timeout; this adapter already sends batches, so it
 * asks for a synchronous insert. wait_for_async_insert stays on for servers whose profile forces
 * asynchronous inserts regardless: the answer then still means "written", never just "queued".
 */
export const ACKNOWLEDGED_INSERT: ClickHouseSettings = { async_insert: 0, wait_for_async_insert: 1 }

/**
 * The database name is the only thing this adapter ever interpolates into SQL (DDL cannot take it as a
 * query parameter), so it has to be a plain identifier. Everything else travels as a bound parameter.
 */
export function assertDatabaseName(database: string): string {
  if (typeof database !== 'string' || !DATABASE_NAME.test(database)) {
    const shown = JSON.stringify(String(database).slice(0, 40))
    throw new Error(`Invalid ClickHouse database name ${shown}: expected a letter or underscore followed by up to 62 letters, digits or underscores`)
  }
  return database
}

/** Fully qualified and quoted, so that statements work whatever the connection's default database is. */
export function qualify(database: string, table: ClickHouseTable): string {
  return `\`${assertDatabaseName(database)}\`.\`${table}\``
}

/**
 * No default database is set on purpose: every statement is fully qualified. The client's own console
 * logger is switched off because all failures pass through this adapter, which logs them through the
 * structured logger without query text or server messages.
 */
export function createClickHouseClient(config: Pick<ClickHouseConfig, 'url' | 'username' | 'password'>): ClickHouseClientLike {
  return createClient({
    url: config.url,
    ...credentialsOutsideUrl(config),
    application: 'arbio-case-engine',
    request_timeout: REQUEST_TIMEOUT_MS,
    log: { level: ClickHouseLogLevel.OFF },
  })
}

/**
 * Credentials inside the URL win in the official client, and it writes a console warning (even with
 * logging off) when the same field is passed separately as well. So a field is passed only if the URL
 * does not carry it.
 */
function credentialsOutsideUrl(config: Pick<ClickHouseConfig, 'url' | 'username' | 'password'>): { username?: string; password?: string } {
  const inUrl = urlCredentials(config.url)
  return {
    ...(inUrl.username || config.username === '' ? {} : { username: config.username }),
    ...(inUrl.password ? {} : { password: config.password }),
  }
}

function urlCredentials(url: string): { username: boolean; password: boolean } {
  try {
    const parsed = new URL(url)
    return { username: parsed.username !== '', password: parsed.password !== '' }
  } catch {
    return { username: false, password: false }
  }
}

export async function selectRows(
  client: ClickHouseClientLike,
  query: string,
  params: Record<string, string | number>,
  settings?: ClickHouseSettings,
): Promise<unknown[]> {
  const result = await client.query({
    query,
    format: 'JSONEachRow',
    query_params: params,
    ...(settings === undefined ? {} : { clickhouse_settings: settings }),
  })
  const rows = await result.json()
  if (!Array.isArray(rows)) throw new Error('ClickHouse returned a result that is not a list of rows')
  return rows
}

const ISO_UTC_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** Parses an ISO time to epoch milliseconds. undefined for anything that is not a real point in time. */
export function parseIsoMillis(at: unknown): number | undefined {
  if (typeof at !== 'string') return undefined
  const millis = Date.parse(at)
  return Number.isFinite(millis) ? millis : undefined
}

/**
 * 'YYYY-MM-DD HH:MM:SS.mmm' for a DateTime64(3, 'UTC') column. A string is used rather than a number
 * because the server reads strings in the column's time zone under every input setting, whereas the meaning
 * of a bare number (seconds or ticks) changed between server versions.
 */
export function toClickHouseDateTime(at: unknown): string | undefined {
  const millis = parseIsoMillis(at)
  if (millis === undefined) return undefined
  const iso = new Date(millis).toISOString()
  return ISO_UTC_MILLIS.test(iso) ? `${iso.slice(0, 10)} ${iso.slice(11, 23)}` : undefined
}

/** 64-bit integers arrive as strings or numbers depending on output_format_json_quote_64bit_integers. */
export function toSafeInteger(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined
  if (typeof value !== 'string' || !/^-?\d{1,16}$/.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

export type LogFields = Record<string, string | number | boolean | undefined>

/**
 * What may be logged about a failure: its class and its code (a ClickHouse error type such as
 * UNKNOWN_TABLE, or a system code such as ECONNREFUSED). The message is left out because server messages
 * can quote fragments of the statement or of the rows.
 */
export function describeError(error: unknown): LogFields {
  if (!(error instanceof Error)) return { errorName: typeof error }
  return { errorName: error.name, errorCode: stringProperty(error, 'type') ?? stringProperty(error, 'code') }
}

function stringProperty(source: object, key: string): string | undefined {
  const value: unknown = Reflect.get(source, key)
  return typeof value === 'string' && value !== '' ? value.slice(0, 80) : undefined
}

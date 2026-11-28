import { asId } from '@core/contracts'
import type { IdGenerator, IdKinds, Logger } from '@core/contracts'
import type { ClickHouseClientLike } from './client'

/**
 * Test support: an in-memory stand-in for the ClickHouse client. Not part of the adapter's API.
 *
 * It stores what is inserted (after a JSON round trip, like the wire), answers the two statements of the
 * event store from those rows, and hands report queries to handlers registered by the test. It does not
 * understand SQL beyond that, so it proves what the adapter sends and how it reads answers, not that the
 * server accepts the statements.
 */

type Row = Record<string, unknown>
type Params = Record<string, unknown>

export interface RecordedQuery {
  query: string
  params: Params
  settings: unknown
  signal?: AbortSignal
}

export interface RecordedInsert {
  table: string
  rows: Row[]
  settings: unknown
}

export interface FakeClickHouse {
  client: ClickHouseClientLike
  /** The stored rows of a table. Tests edit them in place to simulate tampering. */
  rows(table: string): Row[]
  queries: RecordedQuery[]
  inserts: RecordedInsert[]
  commands: string[]
  closeCalls(): number
  /** The next inserts fail. landed: the rows are stored although the caller gets an error. */
  failInserts(times: number, options?: { landed?: boolean; error?: Error }): void
  failQueries(times: number, error?: Error): void
  failCommands(times: number, error?: Error): void
  /** The first handler that returns rows answers a query the fake does not answer itself. */
  respond(handler: (query: string, params: Params) => unknown[] | undefined): void
  /** Inserts wait until the returned function is called. */
  holdInserts(): () => void
}

/** Shaped like an error from the server: a numeric code and a symbolic type. */
export function serverError(type: string, code = '60'): Error {
  return Object.assign(new Error(`server said: ${type} near 'SELECT secret_text'`), { name: 'ClickHouseError', code, type })
}

export function networkError(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8123'), { code: 'ECONNREFUSED' })
}

export function createFakeClickHouse(options: { quote64BitIntegers?: boolean } = {}): FakeClickHouse {
  const quote = options.quote64BitIntegers ?? true
  const tables = new Map<string, Row[]>()
  const handlers: ((query: string, params: Params) => unknown[] | undefined)[] = []
  const queries: RecordedQuery[] = []
  const inserts: RecordedInsert[] = []
  const commands: string[] = []
  const failing = { inserts: 0, insertsLand: false, insertError: networkError(), queries: 0, queryError: networkError(), commands: 0, commandError: networkError() }
  let closeCalls = 0
  let gate: Promise<void> | undefined

  const int64 = (value: number): string | number => (quote ? String(value) : value)

  function rows(table: string): Row[] {
    const existing = tables.get(table)
    if (existing !== undefined) return existing
    const created: Row[] = []
    tables.set(table, created)
    return created
  }

  function tableIn(statement: string): Row[] {
    for (const [name, stored] of tables) if (statement.includes(name)) return stored
    return []
  }

  function logHead(query: string): Row[] {
    const stored = tableIn(query)
    const last = stored.reduce((max, row) => Math.max(max, Number(row.seq)), 0)
    return [{ last_seq: int64(last), row_count: int64(stored.length) }]
  }

  function eventsAfter(query: string, params: Params): Row[] {
    return tableIn(query)
      .filter(row => Number(row.seq) > Number(params.after_seq))
      .sort((a, b) => Number(a.seq) - Number(b.seq))
      .slice(0, Number(params.page_size))
      .map(row => ({
        seq: int64(Number(row.seq)),
        id: row.id,
        at_ms: int64(Date.parse(`${String(row.at).replace(' ', 'T')}Z`)),
        type: row.type,
        actor_kind: row.actor_kind,
        caused_by: row.caused_by,
        payload_enc: row.payload_enc,
      }))
  }

  function answer(query: string, params: Params): unknown[] {
    if (query.includes('max(`seq`)')) return logHead(query)
    if (query.includes('`payload_enc`')) return eventsAfter(query, params)
    for (const handler of handlers) {
      const result = handler(query, params)
      if (result !== undefined) return result
    }
    return []
  }

  const client: ClickHouseClientLike = {
    async query(params) {
      queries.push({
        query: params.query,
        params: params.query_params ?? {},
        settings: params.clickhouse_settings,
        ...(params.abort_signal === undefined ? {} : { signal: params.abort_signal }),
      })
      if (failing.queries > 0) {
        failing.queries -= 1
        throw failing.queryError
      }
      const result = answer(params.query, params.query_params ?? {})
      return { json: async () => structuredClone(result) }
    },
    async insert(params) {
      const wire: unknown = JSON.parse(JSON.stringify(params.values))
      const sent = Array.isArray(wire) ? wire.filter(isRow) : []
      inserts.push({ table: params.table, rows: sent, settings: params.clickhouse_settings })
      await gate
      const fails = failing.inserts > 0
      if (fails) failing.inserts -= 1
      if (!fails || failing.insertsLand) rows(params.table).push(...sent)
      if (fails) throw failing.insertError
      return {}
    },
    async command(params) {
      commands.push(params.query)
      if (failing.commands > 0) {
        failing.commands -= 1
        throw failing.commandError
      }
      if (params.query.startsWith('TRUNCATE TABLE ')) tableIn(params.query).length = 0
      return {}
    },
    async close() {
      closeCalls += 1
    },
  }

  return {
    client,
    rows,
    queries,
    inserts,
    commands,
    closeCalls: () => closeCalls,
    failInserts(times, failure = {}) {
      failing.inserts = times
      failing.insertsLand = failure.landed ?? false
      failing.insertError = failure.error ?? networkError()
    },
    failQueries(times, error = networkError()) {
      failing.queries = times
      failing.queryError = error
    },
    failCommands(times, error = networkError()) {
      failing.commands = times
      failing.commandError = error
    },
    respond(handler) {
      handlers.push(handler)
    },
    holdInserts() {
      let release: () => void = () => undefined
      gate = new Promise<void>(resolve => {
        release = resolve
      })
      return () => {
        gate = undefined
        release()
      }
    },
  }
}

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface LogEntry {
  level: 'info' | 'warn' | 'error'
  message: string
  fields: Record<string, string | number | boolean | undefined>
}

export function createRecordingLogger(): { logger: Logger; entries: LogEntry[]; text(): string } {
  const entries: LogEntry[] = []
  const record = (level: LogEntry['level']): Logger['info'] => (message, fields = {}) => {
    entries.push({ level, message, fields })
  }
  return {
    logger: { info: record('info'), warn: record('warn'), error: record('error') },
    entries,
    text: () => JSON.stringify(entries),
  }
}

export function createSequentialIds(): IdGenerator {
  let counter = 0
  return {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      counter += 1
      return asId<IdKinds[K]>(`${kind}_${counter}`)
    },
  }
}

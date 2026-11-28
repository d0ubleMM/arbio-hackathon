import type { ClickHouseSettings } from '@clickhouse/client'
import type { AdapterDeps, AnalyticsEvent, ClickHouseConfig, EventSink } from '@core/contracts'
import { ACKNOWLEDGED_INSERT, CLOUD_IDLE_HINT, createClickHouseClient, describeError, isConnectionFailure, qualify } from './client'
import type { ClickHouseClientLike, LogFields } from './client'
import { toAnalyticsRow } from './rows'
import type { AnalyticsRow, RowResult } from './rows'

/**
 * Analytics rows on their way to ClickHouse.
 *
 * write() only puts rows into a buffer and returns; the engine never waits for the analytics store and
 * never sees its failures. The buffer is written as one INSERT when it reaches maxBatchRows or, at the
 * latest, flushIntervalMs after the first row arrived (ClickHouse wants few, large inserts).
 *
 * While the server cannot be reached, rows stay in the buffer and the write is retried with a doubling
 * pause. The buffer is bounded: beyond maxBufferedRows the oldest rows are dropped and counted, because
 * analytics may lose rows but must not take the server's memory with it. A failed batch is retried
 * unchanged where possible, so that servers which deduplicate identical blocks do not store it twice.
 * Delivery is at least once; the reports count distinct entities and tolerate that.
 */

export interface ClickHouseSinkOptions {
  /** Use this client instead of creating one. The caller keeps ownership and closes it. */
  client?: ClickHouseClientLike
  /** Rows per INSERT, and the buffer size at which a write starts at once. Default 500. */
  maxBatchRows?: number
  /** Longest time a row waits in the buffer before a write starts. Default 1000. */
  flushIntervalMs?: number
  /** Most rows kept while the server is unreachable. Default 20000. */
  maxBufferedRows?: number
  /** Pause after the first failed write; doubles with every further failure. Default 500. */
  retryInitialDelayMs?: number
  /** Longest pause between two attempts. Default 30000. */
  retryMaxDelayMs?: number
  /** Replaces the settings sent with every INSERT, for a server whose profile does not allow the defaults. */
  insertSettings?: ClickHouseSettings
}

export interface ClickHouseSinkStats {
  /** Rows not yet written, including a batch that is on its way. */
  buffered: number
  written: number
  /** Rows given up: the buffer was full, the sink was already closed, or they were still unwritten at close. */
  dropped: number
  /** Events that could not be stored at all (no id, no type, no valid time). */
  rejected: number
  /** Single values removed from rows before sending (see rows.ts). */
  scrubbed: number
  /** Failed INSERT attempts. */
  failures: number
}

export interface ClickHouseEventSink extends EventSink {
  stats(): ClickHouseSinkStats
  /**
   * For the demo reset: forgets buffered rows and empties analytics_events. Like write, it never throws;
   * false means the table could not be emptied.
   */
  clear(): Promise<boolean>
}

interface Limits {
  maxBatchRows: number
  flushIntervalMs: number
  maxBufferedRows: number
  retryInitialDelayMs: number
  retryMaxDelayMs: number
}

export function createClickHouseSink(config: ClickHouseConfig, deps: AdapterDeps, options: ClickHouseSinkOptions = {}): ClickHouseEventSink {
  const table = qualify(config.database, 'analytics_events')
  const client = options.client ?? createClickHouseClient(config)
  const limits = resolveLimits(options)
  const insertSettings = options.insertSettings ?? ACKNOWLEDGED_INSERT
  const counters = { written: 0, dropped: 0, rejected: 0, scrubbed: 0, failures: 0 }

  let buffer: AnalyticsRow[] = []
  let sending = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let pumping: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let closed = false
  let consecutiveFailures = 0
  /** Size of the batch that failed last, so that the retry sends exactly the same rows. */
  let retrySize: number | undefined
  let overflowReported = false

  /**
   * Writes happen in the background, where nobody awaits them. A logger that throws must not become an
   * unhandled rejection there, nor an exception out of write().
   */
  function report(level: 'info' | 'warn' | 'error', message: string, fields: LogFields): void {
    try {
      deps.logger[level](message, fields)
    } catch {
      // Nothing sensible is left to do with a failure of the logger itself.
    }
  }

  function arm(delayMs: number): void {
    if (closed || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void pump()
    }, delayMs)
    // A pending write must not keep the process alive; close() is what drains the buffer at shutdown.
    timer.unref()
  }

  function disarm(): void {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  function dropOverflow(): void {
    const overflow = buffer.length - limits.maxBufferedRows
    if (overflow <= 0) return
    buffer.splice(0, overflow)
    counters.dropped += overflow
    retrySize = undefined
    if (overflowReported) return
    overflowReported = true
    report('warn', 'clickhouse sink: buffer full, dropping the oldest rows', { maxBufferedRows: limits.maxBufferedRows })
  }

  function schedule(): void {
    if (closed || buffer.length === 0) return
    // While writes fail, only the retry timer (or an explicit flush) tries again.
    if (consecutiveFailures > 0) return
    if (buffer.length >= limits.maxBatchRows && pumping === undefined) void pump()
    else arm(limits.flushIntervalMs)
  }

  function retryDelay(): number {
    return Math.min(limits.retryMaxDelayMs, limits.retryInitialDelayMs * 2 ** (consecutiveFailures - 1))
  }

  function retryLater(): void {
    disarm()
    arm(retryDelay())
  }

  function onBatchFailed(batch: AnalyticsRow[], error: unknown): void {
    buffer = batch.concat(buffer)
    retrySize = batch.length
    consecutiveFailures += 1
    counters.failures += 1
    dropOverflow()
    const unreachable = isConnectionFailure(error)
    const message = unreachable
      ? `clickhouse sink: server unreachable, will retry. ${CLOUD_IDLE_HINT}`
      : 'clickhouse sink: write failed, will retry'
    report('warn', message, {
      rows: batch.length,
      buffered: buffer.length,
      attempt: consecutiveFailures,
      retryInMs: closed ? undefined : retryDelay(),
      ...describeError(error),
      unreachable,
    })
  }

  function onBatchWritten(rows: number): void {
    counters.written += rows
    if (consecutiveFailures > 0) report('info', 'clickhouse sink: writing again', { droppedSoFar: counters.dropped })
    consecutiveFailures = 0
    retrySize = undefined
    overflowReported = false
  }

  async function sendBatch(): Promise<boolean> {
    const batch = buffer.splice(0, Math.min(retrySize ?? limits.maxBatchRows, limits.maxBatchRows))
    sending = batch.length
    try {
      await client.insert({ table, values: batch, format: 'JSONEachRow', clickhouse_settings: insertSettings })
    } catch (error) {
      onBatchFailed(batch, error)
      return false
    } finally {
      sending = 0
    }
    onBatchWritten(batch.length)
    return true
  }

  /** Writes until the buffer is empty or a write fails. */
  async function drain(): Promise<void> {
    disarm()
    while (buffer.length > 0) {
      if (await sendBatch()) continue
      retryLater()
      return
    }
    // Nothing left to retry (the buffer may have been cleared meanwhile): leave the failing state, or
    // schedule() would wait for a retry timer that no longer exists.
    consecutiveFailures = 0
  }

  /** At most one drain at a time; callers share it. Never rejects. */
  function pump(): Promise<void> {
    pumping ??= drain()
      .catch((error: unknown) => {
        // Not an INSERT failure (sendBatch handles those). Treated like one, so that neither flush()
        // nor the timers can spin on it.
        consecutiveFailures += 1
        report('error', 'clickhouse sink: unexpected failure', describeError(error))
        retryLater()
      })
      .finally(() => {
        pumping = undefined
      })
    return pumping
  }

  /** One event that cannot be converted must not cost the others their place in the buffer. */
  function toRow(event: AnalyticsEvent): RowResult | undefined {
    try {
      return toAnalyticsRow(event)
    } catch {
      return undefined
    }
  }

  function accept(events: AnalyticsEvent[]): void {
    for (const event of Array.isArray(events) ? events : []) {
      const result = toRow(event)
      if (result === undefined) {
        counters.rejected += 1
        continue
      }
      counters.scrubbed += result.scrubbed
      buffer.push(result.row)
    }
    dropOverflow()
    schedule()
  }

  async function write(events: AnalyticsEvent[]): Promise<void> {
    try {
      if (closed) counters.dropped += Array.isArray(events) ? events.length : 0
      else accept(events)
    } catch (error) {
      report('error', 'clickhouse sink: rows not accepted', describeError(error))
    }
  }

  /** One attempt right now, even during a retry pause. Rows that arrive meanwhile are written too. */
  async function flush(): Promise<void> {
    do {
      await pump()
    } while (buffer.length > 0 && consecutiveFailures === 0)
  }

  async function closeOwnClient(): Promise<void> {
    if (options.client !== undefined) return
    try {
      await client.close()
    } catch (error) {
      report('warn', 'clickhouse sink: closing the connection failed', describeError(error))
    }
  }

  async function shutDown(): Promise<void> {
    closed = true
    disarm()
    await flush()
    if (buffer.length > 0) {
      report('error', 'clickhouse sink: closed with unwritten rows', { rows: buffer.length })
      counters.dropped += buffer.length
      buffer = []
    }
    await closeOwnClient()
  }

  async function clear(): Promise<boolean> {
    // An INSERT that is on its way would otherwise land after the TRUNCATE.
    disarm()
    await pumping
    disarm()
    buffer = []
    retrySize = undefined
    consecutiveFailures = 0
    overflowReported = false
    try {
      await client.command({ query: `TRUNCATE TABLE ${table}` })
      return true
    } catch (error) {
      report('error', 'clickhouse sink: clearing failed', describeError(error))
      return false
    }
  }

  return {
    write,
    flush,
    close: () => (closing ??= shutDown()),
    stats: () => ({ buffered: buffer.length + sending, ...counters }),
    clear,
  }
}

function resolveLimits(options: ClickHouseSinkOptions): Limits {
  const maxBatchRows = positiveInteger(options.maxBatchRows) ?? 500
  return {
    maxBatchRows,
    flushIntervalMs: positiveInteger(options.flushIntervalMs) ?? 1000,
    // A buffer smaller than one batch could never fill a batch.
    maxBufferedRows: Math.max(maxBatchRows, positiveInteger(options.maxBufferedRows) ?? 20_000),
    retryInitialDelayMs: positiveInteger(options.retryInitialDelayMs) ?? 500,
    retryMaxDelayMs: positiveInteger(options.retryMaxDelayMs) ?? 30_000,
  }
}

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

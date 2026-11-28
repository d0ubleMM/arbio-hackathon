import { z } from 'zod'
import type { ClickHouseSettings } from '@clickhouse/client'
import { asId, EventStoreRecoveryError, isoTime } from '@core/contracts'
import type {
  Actor,
  AdapterDeps,
  ClickHouseConfig,
  EventEnvelope,
  EventId,
  EventPayload,
  EventStore,
  IdGenerator,
  IsoTime,
  Logger,
  NewEvent,
} from '@core/contracts'
import {
  ACKNOWLEDGED_INSERT,
  clickHouseStreamKey,
  createClickHouseClient,
  describeError,
  failureMessage,
  isConnectionFailure,
  parseIsoMillis,
  qualify,
  selectRows,
  toClickHouseDateTime,
  toSafeInteger,
} from './client'
import type { ClickHouseClientLike, LogFields } from './client'
import { openCheckpoint } from './checkpoint'
import { createPayloadSealer, SealError } from './sealing'
import type { PayloadSealer } from './sealing'

/**
 * ClickHouse as the system of record for the event log.
 *
 * What ClickHouse gets to see of an event: seq, id, time, type, actor kind and the id of the causing event.
 * Everything else (the actor's identity and the whole payload, which holds what guests and craftsmen wrote)
 * is sealed on this server first. The sealed body repeats time, type, actor kind and cause, and a read
 * compares them with the clear columns, so the clear columns cannot be edited unnoticed either.
 *
 * Reading never trusts the table: every row has to open with the key for exactly its own id and seq, and
 * the seqs have to continue without a gap from the requested position up to the last seq this process has
 * had acknowledged. Anything else throws EventLogIntegrityError and returns nothing.
 */

export interface ClickHouseEventStoreOptions {
  /** Use this client instead of creating one. The caller keeps ownership and closes it. */
  client?: ClickHouseClientLike
  /** Independent local integrity state for this event database. */
  checkpointPath?: string
  /** Rows fetched per round trip by readFrom. */
  pageSize?: number
  /**
   * Replace the settings sent with every INSERT and every SELECT, for a server whose profile does not
   * allow the defaults. Whatever is used for inserts must still answer only after the rows are written.
   */
  insertSettings?: ClickHouseSettings
  readSettings?: ClickHouseSettings
}

export interface ClickHouseEventStore extends EventStore {
  /** Closes the connection if this store created it. */
  close(): Promise<void>
}

/** The log in ClickHouse is not what this server wrote: a row was changed, moved, removed or added. */
export class EventLogIntegrityError extends EventStoreRecoveryError {
  readonly seq: number

  constructor(seq: number, problem: string) {
    super(`Event log integrity violation at seq ${seq}: ${problem}`)
    this.name = 'EventLogIntegrityError'
    this.seq = seq
  }
}

const DEFAULT_PAGE_SIZE = 2000
/** The check after a failed insert must not double the time the engine waits for an unreachable server. */
const LANDED_CHECK_TIMEOUT_MS = 5000

/**
 * On a replicated or shared (Cloud) table a read can reach a replica that has not fetched the latest
 * insert yet. A stale "last seq" would hand out seqs twice. No effect on a single server.
 */
const CONSISTENT_READ: ClickHouseSettings = { select_sequential_consistency: '1' }

interface StoredBody {
  at: IsoTime
  actor: Actor
  causedBy?: EventId
  payload: EventPayload
}

interface EventTime {
  iso: IsoTime
  clickhouse: string
}

const integer = z.union([z.number(), z.string()]).transform(toSafeInteger).pipe(z.number().int().nonnegative())

const storedRow = z.object({
  seq: integer,
  id: z.string().min(1),
  at_ms: integer,
  type: z.string(),
  actor_kind: z.string(),
  caused_by: z.string(),
  payload_enc: z.string(),
})

const logHead = z.object({ last_seq: integer, row_count: integer })

type StoredRow = z.infer<typeof storedRow>

export function createClickHouseEventStore(
  config: ClickHouseConfig,
  deps: AdapterDeps & { ids: IdGenerator; payloadKey: string },
  options: ClickHouseEventStoreOptions = {},
): ClickHouseEventStore {
  const events = qualify(config.database, 'events')
  const sealer = createPayloadSealer(deps.payloadKey)
  const checkpoint = options.checkpointPath
    ? openCheckpoint(options.checkpointPath, clickHouseStreamKey(config))
    : undefined
  const client = options.client ?? createClickHouseClient(config)
  const pageSize = positiveInteger(options.pageSize) ?? DEFAULT_PAGE_SIZE
  const insertSettings = options.insertSettings ?? ACKNOWLEDGED_INSERT
  const readSettings = options.readSettings ?? CONSISTENT_READ
  const { logger, ids } = deps

  if (sealer.weakSecret) logger.warn('clickhouse event store: payloadKey is shorter than 32 characters')

  /** undefined: not loaded yet, a write is in flight, or a write failed and its outcome is unknown. */
  let knownLastSeq: number | undefined
  /** Counts clears, so that a read which overlapped one does not mistake the reset for lost rows. */
  let generation = 0
  let tail: Promise<void> = Promise.resolve()

  /** One writer, one operation at a time: seq assignment and insert must not interleave. */
  function serialised<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task)
    tail = run.then(noop, noop)
    return run
  }

  async function guarded<T>(operation: string, fields: LogFields, task: () => Promise<T>): Promise<T> {
    try {
      return await task()
    } catch (error) {
      logger.error(`clickhouse event store: ${operation} failed`, { ...fields, ...describeError(error), unreachable: isConnectionFailure(error) })
      throw new EventStoreRecoveryError(failureMessage(`ClickHouse event store: ${operation}`, error), { cause: error })
    }
  }

  async function loadLastSeq(): Promise<number> {
    const query = `SELECT max(\`seq\`) AS last_seq, count() AS row_count FROM ${events}`
    const rows = await guarded('reading the log position', {}, () => selectRows(client, query, {}, readSettings))
    const head = logHead.safeParse(rows[0])
    if (!head.success) throw new Error('ClickHouse event store: the log position is not readable')
    const { last_seq: lastSeq, row_count: rowCount } = head.data
    if (rowCount !== lastSeq) {
      throw integrityViolation(logger, lastSeq, `the log ends at seq ${lastSeq} but holds ${rowCount} rows`)
    }
    return lastSeq
  }

  /** Establish a baseline once, or reconcile the last acknowledged or explicitly staged write. */
  async function reconcile(lastSeq: number) {
    if (!checkpoint) return
    const state = checkpoint.state()
    if (state) {
      const intended = state.op === 'reset' ? 0 : checkpoint.end()
      if (lastSeq !== state.ack && lastSeq !== intended)
        throw integrityViolation(logger, lastSeq, 'the remote log position differs from the independent checkpoint')
    } else {
      // A process that stopped during initial adoption left only uncommitted baseline pages.
      checkpoint.discardBootstrap()
    }
    // Recheck the previous anchor and all staged rows when recovering an ambiguous append.
    let cursor = state ? Math.max(0, Math.min(lastSeq, state.ack) - 1) : 0
    while (cursor < lastSeq) {
      const params = { after_seq: cursor, page_size: Math.min(lastSeq - cursor, pageSize) }
      const page = await guarded('checking log continuity', {}, () => selectRows(client, selectAfter(events), params, readSettings))
      if (page.length !== params.page_size) throw integrityViolation(logger, cursor + 1, 'incomplete checkpoint page')
      const rows = page.map(raw => {
        const parsed = storedRow.safeParse(raw)
        if (!parsed.success) throw integrityViolation(logger, cursor + 1, 'the checkpoint row is malformed')
        const row = parsed.data
        openRow(sealer, logger, row, ++cursor)
        if (state && !checkpoint.matches(row)) throw integrityViolation(logger, cursor, 'row differs from the independent checkpoint')
        return row
      })
      if (!state) checkpoint.bootstrapPage(rows)
    }
    checkpoint.settle(lastSeq)
  }

  async function currentLastSeq(): Promise<number> {
    if (knownLastSeq === undefined) {
      const remote = await loadLastSeq()
      try { await reconcile(remote) }
      catch (error) {
        if (error instanceof EventStoreRecoveryError) throw error
        throw new EventStoreRecoveryError('Could not reconcile the local ClickHouse checkpoint', { cause: error })
      }
      knownLastSeq = remote
      logger.info('clickhouse event store: log position loaded', { lastSeq: knownLastSeq })
    }
    return knownLastSeq
  }

  async function append(newEvents: NewEvent[], at: IsoTime): Promise<EventEnvelope[]> {
    const lastSeq = await currentLastSeq()
    const time = normaliseTime(at)
    const sealed = newEvents.map((event, index) => sealEvent(sealer, event, ids.next('event'), lastSeq + index + 1, time))
    // Unknown until the server has answered: if the insert fails, it may still have reached the table,
    // and the next operation has to ask the server instead of reusing seqs that might be taken.
    try { checkpoint?.stage(lastSeq, sealed.map(entry => entry.row)) }
    catch (error) { throw new EventStoreRecoveryError('Could not stage the ClickHouse checkpoint', { cause: error }) }
    knownLastSeq = undefined
    try {
      await client.insert({
        table: events,
        values: sealed.map(entry => entry.row),
        format: 'JSONEachRow',
        clickhouse_settings: insertSettings,
      })
    } catch (error) {
      logger.error('clickhouse event store: append failed', { events: sealed.length, ...describeError(error), unreachable: isConnectionFailure(error) })
      // A timeout or a dropped connection after the server wrote the rows looks like a failure here.
      // Telling the engine "failed" would leave events in the log that the engine never folded and would
      // probably write again. So the server is asked what it holds after lastSeq.
      if ((await landedRows(lastSeq, sealed.map(entry => entry.row))) !== 'all')
        throw new EventStoreRecoveryError(failureMessage('ClickHouse event store: append', error), { cause: error })
      logger.warn('clickhouse event store: append confirmed by reading it back after a failed answer', { events: sealed.length })
    }
    try { checkpoint?.settle(lastSeq + sealed.length) }
    catch (error) { throw new EventStoreRecoveryError('Could not acknowledge the local ClickHouse checkpoint', { cause: error }) }
    knownLastSeq = lastSeq + sealed.length
    return sealed.map(entry => entry.envelope)
  }

  /**
   * After a failed insert: 'all' only if the rows right after lastSeq are exactly the ones just sent
   * (same seq, id and ciphertext, which nobody else can produce). Anything else, including a check that
   * fails or takes too long, counts as 'not' and the caller sees the original failure.
   */
  async function landedRows(lastSeq: number, sent: Record<string, unknown>[]): Promise<'all' | 'not'> {
    try {
      const params = { after_seq: lastSeq, page_size: sent.length + 1 }
      const rows = await selectRows(client, selectAfter(events), params, readSettings, AbortSignal.timeout(LANDED_CHECK_TIMEOUT_MS))
      if (rows.length !== sent.length) return 'not'
      const same = rows.every((raw, index) => {
        const row = storedRow.safeParse(raw)
        const expected = sent[index]
        return row.success && expected !== undefined && row.data.seq === expected.seq && row.data.id === expected.id && row.data.payload_enc === expected.payload_enc
      })
      return same ? 'all' : 'not'
    } catch {
      return 'not'
    }
  }

  async function readFrom(afterSeq: number, limit?: number): Promise<EventEnvelope[]> {
    assertCount('afterSeq', afterSeq)
    if (limit !== undefined) assertCount('limit', limit)
    // Taken before the first query: everything acknowledged by now has to be visible to this read.
    const acknowledged = checkpoint ? await currentLastSeq() : knownLastSeq
    const startedIn = generation
    const envelopes: EventEnvelope[] = []
    let cursor = afterSeq
    let reachedEnd = false
    while (!reachedEnd) {
      const wanted = limit === undefined ? pageSize : Math.min(pageSize, limit - envelopes.length)
      if (wanted <= 0) break
      const params = { after_seq: cursor, page_size: wanted }
      const rows = await guarded('read', { afterSeq: cursor }, () => selectRows(client, selectAfter(events), params, readSettings))
      for (const raw of rows) {
        const envelope = openRow(sealer, logger, raw, cursor + 1)
        if (checkpoint && !checkpoint.matches(storedRow.parse(raw)))
          throw integrityViolation(logger, envelope.seq, 'row differs from the independent checkpoint')
        envelopes.push(envelope)
        cursor = envelope.seq
      }
      reachedEnd = rows.length < wanted
    }
    // A clear (demo reset) during the read legitimately removes acknowledged rows.
    if (reachedEnd && acknowledged !== undefined && startedIn === generation && cursor < acknowledged) {
      throw integrityViolation(logger, cursor + 1, `the log ends at seq ${cursor} although seq ${acknowledged} was acknowledged`)
    }
    return limit === undefined ? envelopes : envelopes.slice(0, limit)
  }

  async function clear(): Promise<void> {
    if (checkpoint) checkpoint.startReset(await currentLastSeq())
    knownLastSeq = undefined
    generation += 1
    await guarded('clearing the log', {}, () => client.command({ query: `TRUNCATE TABLE ${events}` }))
    checkpoint?.settle(0)
    knownLastSeq = 0
    logger.warn('clickhouse event store: log cleared')
  }

  return {
    append: (newEvents, at) => (newEvents.length === 0 ? Promise.resolve([]) : serialised(() => append(newEvents, at))),
    readFrom: (after, limit) => checkpoint ? serialised(() => readFrom(after, limit)) : readFrom(after, limit),
    lastSeq: () => serialised(currentLastSeq),
    clear: () => serialised(clear),
    close: async () => {
      // An append on its way must get its answer before the connection goes.
      await tail
      checkpoint?.close()
      if (options.client === undefined) await client.close()
    },
  }
}

function selectAfter(events: string): string {
  return `SELECT \`seq\`, \`id\`, toUnixTimestamp64Milli(\`at\`) AS at_ms, \`type\`, \`actor_kind\`, \`caused_by\`, \`payload_enc\`
FROM ${events}
WHERE \`seq\` > {after_seq:UInt64}
ORDER BY \`seq\` ASC
LIMIT {page_size:UInt64}`
}

/**
 * The envelope is rebuilt from the exact JSON that gets sealed, so what append returns is what readFrom
 * returns later, value for value (no undefined members, nothing that JSON cannot carry), and the caller's
 * objects are never shared with the stored event.
 */
function sealEvent(
  sealer: PayloadSealer,
  event: NewEvent,
  id: EventId,
  seq: number,
  time: EventTime,
) {
  const json = JSON.stringify({ at: time.iso, actor: event.actor, causedBy: event.causedBy, payload: event.payload })
  const body: unknown = JSON.parse(json)
  if (!isStoredBody(body)) throw new TypeError('ClickHouse event store: an event needs an actor kind and a payload type')
  const row = {
    seq,
    id,
    at: time.clickhouse,
    type: body.payload.type,
    actor_kind: body.actor.kind,
    caused_by: body.causedBy ?? '',
    payload_enc: sealer.seal(json, { id, seq }),
  }
  return { envelope: toEnvelope(id, seq, body), row }
}

function toEnvelope(id: EventId, seq: number, body: StoredBody): EventEnvelope {
  return {
    id,
    seq,
    at: body.at,
    actor: body.actor,
    ...(body.causedBy === undefined ? {} : { causedBy: body.causedBy }),
    payload: body.payload,
  }
}

function openRow(sealer: PayloadSealer, logger: Logger, raw: unknown, expectedSeq: number): EventEnvelope {
  const parsed = storedRow.safeParse(raw)
  if (!parsed.success) throw integrityViolation(logger, expectedSeq, 'the row is malformed')
  const row = parsed.data
  if (row.seq !== expectedSeq) {
    throw integrityViolation(logger, expectedSeq, `found seq ${row.seq} where seq ${expectedSeq} belongs (a row is missing or duplicated)`)
  }
  const body = openBody(sealer, logger, row)
  if (!matchesClearColumns(body, row)) {
    throw integrityViolation(logger, row.seq, 'the clear columns differ from the authenticated content')
  }
  return toEnvelope(asId<EventId>(row.id), row.seq, body)
}

function openBody(sealer: PayloadSealer, logger: Logger, row: StoredRow): StoredBody {
  let body: unknown
  try {
    body = JSON.parse(sealer.open(row.payload_enc, { id: row.id, seq: row.seq }))
  } catch (error) {
    const problem = error instanceof SealError ? 'the payload failed authentication' : 'the payload is not readable'
    throw integrityViolation(logger, row.seq, problem)
  }
  if (!isStoredBody(body)) throw integrityViolation(logger, row.seq, 'the payload has an unknown shape')
  return body
}

function matchesClearColumns(body: StoredBody, row: StoredRow): boolean {
  return (
    parseIsoMillis(body.at) === row.at_ms &&
    body.payload.type === row.type &&
    body.actor.kind === row.actor_kind &&
    (body.causedBy ?? '') === row.caused_by
  )
}

/**
 * Structural minimum only. The content was written by this server and is authenticated, so it is not
 * validated against the event schema again; the guard catches a foreign or truncated document.
 */
function isStoredBody(value: unknown): value is StoredBody {
  if (!isRecord(value)) return false
  const { at, actor, causedBy, payload } = value
  return (
    parseIsoMillis(at) !== undefined &&
    isRecord(actor) &&
    typeof actor.kind === 'string' &&
    isRecord(payload) &&
    typeof payload.type === 'string' &&
    (causedBy === undefined || typeof causedBy === 'string')
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function integrityViolation(logger: Logger, seq: number, problem: string): EventLogIntegrityError {
  logger.error('clickhouse event store: integrity violation', { seq, problem })
  return new EventLogIntegrityError(seq, problem)
}

function normaliseTime(at: IsoTime): EventTime {
  const millis = parseIsoMillis(at)
  const clickhouse = toClickHouseDateTime(at)
  if (millis === undefined || clickhouse === undefined) throw new RangeError('ClickHouse event store: at is not a valid time')
  return { iso: isoTime(new Date(millis)), clickhouse }
}

function assertCount(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`ClickHouse event store: ${name} must be a non-negative integer`)
}

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function noop(): void {}

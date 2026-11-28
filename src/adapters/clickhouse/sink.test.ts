import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AnalyticsEvent, ClickHouseConfig, IsoTime } from '@core/contracts'
import type { ClickHouseClientLike } from './client'
import { createClickHouseSink } from './sink'
import type { ClickHouseSinkOptions } from './sink'
import { createFakeClickHouse, createRecordingLogger, serverError } from './testing'

const CONFIG: ClickHouseConfig = { url: 'http://clickhouse.invalid:8123', username: 'default', password: '', database: 'arbio' }
const TABLE = '`arbio`.`analytics_events`'

function event(seq: number, overrides: Partial<AnalyticsEvent> = {}): AnalyticsEvent {
  return {
    eventId: `event_${seq}`,
    seq,
    at: '2026-11-28T13:05:00.000Z' as IsoTime,
    type: 'ticket.accepted',
    actorKind: 'contractor',
    labels: {},
    numbers: {},
    ...overrides,
  }
}

const events = (from: number, to: number): AnalyticsEvent[] => Array.from({ length: to - from + 1 }, (_, index) => event(from + index))

function setup(options: ClickHouseSinkOptions = {}) {
  const fake = createFakeClickHouse()
  const log = createRecordingLogger()
  const sink = createClickHouseSink(CONFIG, { logger: log.logger }, { client: fake.client, ...options })
  return { fake, log, sink }
}

/** Lets everything that is not waiting for a timer run to completion. */
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0)

const seqsOf = (rows: Record<string, unknown>[]): unknown[] => rows.map(row => row.seq)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ClickHouse sink: batching', () => {
  it('buffers rows and writes them as one INSERT when the flush interval has passed', async () => {
    const { sink, fake } = setup({ flushIntervalMs: 1000, maxBatchRows: 100 })
    await sink.write([event(1), event(2)])
    await sink.write([event(3)])
    expect(fake.inserts).toHaveLength(0)
    expect(sink.stats()).toMatchObject({ buffered: 3, written: 0 })

    await vi.advanceTimersByTimeAsync(999)
    expect(fake.inserts).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)

    expect(fake.inserts).toHaveLength(1)
    expect(fake.inserts[0]?.table).toBe(TABLE)
    expect(fake.inserts[0]?.settings).toEqual({ async_insert: 0, wait_for_async_insert: 1 })
    expect(seqsOf(fake.rows(TABLE))).toEqual([1, 2, 3])
    expect(sink.stats()).toMatchObject({ buffered: 0, written: 3, dropped: 0, failures: 0 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('counts the interval from the first row that is waiting', async () => {
    const { sink, fake } = setup({ flushIntervalMs: 1000, maxBatchRows: 100 })
    await sink.write([event(1)])
    await vi.advanceTimersByTimeAsync(600)
    await sink.write([event(2)])
    await vi.advanceTimersByTimeAsync(400)
    expect(fake.inserts.map(insert => seqsOf(insert.rows))).toEqual([[1, 2]])

    await sink.write([event(3)])
    await vi.advanceTimersByTimeAsync(999)
    expect(fake.inserts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fake.inserts.map(insert => seqsOf(insert.rows))).toEqual([[1, 2], [3]])
  })

  it('writes at once when a batch is full, without waiting for the interval', async () => {
    const { sink, fake } = setup({ flushIntervalMs: 60_000, maxBatchRows: 3 })
    await sink.write(events(1, 2))
    await settle()
    expect(fake.inserts).toHaveLength(0)
    await sink.write([event(3)])
    await settle()
    expect(fake.inserts.map(insert => seqsOf(insert.rows))).toEqual([[1, 2, 3]])
  })

  it('splits a large write into batches of the configured size, in order', async () => {
    const { sink, fake } = setup({ maxBatchRows: 3 })
    await sink.write(events(1, 8))
    await settle()
    expect(fake.inserts.map(insert => seqsOf(insert.rows))).toEqual([
      [1, 2, 3],
      [4, 5, 6],
      [7, 8],
    ])
    expect(sink.stats()).toMatchObject({ buffered: 0, written: 8 })
  })

  it('also writes rows that arrive while a batch is on its way', async () => {
    const { sink, fake } = setup({ maxBatchRows: 2 })
    const release = fake.holdInserts()
    await sink.write(events(1, 2))
    await settle()
    await sink.write([event(3)])
    expect(sink.stats()).toMatchObject({ buffered: 3, written: 0 })
    release()
    await sink.flush()
    expect(fake.inserts.map(insert => seqsOf(insert.rows))).toEqual([[1, 2], [3]])
    expect(sink.stats()).toMatchObject({ buffered: 0, written: 3 })
  })

  it('sends other insert settings when the server profile needs them', async () => {
    const { sink, fake } = setup({ insertSettings: { async_insert: 1, wait_for_async_insert: 1 } })
    await sink.write([event(1)])
    await sink.flush()
    expect(fake.inserts[0]?.settings).toEqual({ async_insert: 1, wait_for_async_insert: 1 })
  })

  it('maps every field of an event to its column', async () => {
    const { sink, fake } = setup()
    await sink.write([
      event(41, {
        at: '2026-11-28T14:05:00.123+01:00' as IsoTime,
        type: 'ticket.work_reported',
        caseId: 'case_1',
        ticketId: 'ticket_1',
        questionId: 'question_1',
        unitId: 'unit_12',
        buildingId: 'building_3',
        reservationKey: 'r_9f2c',
        contractorKey: 'c_77ab',
        staffKey: 's_01cd',
        category: 'tap',
        team: 'maintenance',
        scopeLevel: 'unit',
        priority: 'high',
        labels: { outcome: 'done', model: 'gemini-3.0-flash' },
        numbers: { on_time: 1, minutes_to_accept: 12.5, amount_minor: 4500 },
      }),
      event(42, { actorKind: 'system', type: 'case.opened' }),
    ])
    await sink.flush()
    expect(fake.rows(TABLE)).toEqual([
      {
        event_id: 'event_41',
        seq: 41,
        at: '2026-11-28 13:05:00.123',
        type: 'ticket.work_reported',
        actor_kind: 'contractor',
        case_id: 'case_1',
        ticket_id: 'ticket_1',
        question_id: 'question_1',
        unit_id: 'unit_12',
        building_id: 'building_3',
        reservation_key: 'r_9f2c',
        contractor_key: 'c_77ab',
        staff_key: 's_01cd',
        category: 'tap',
        team: 'maintenance',
        scope_level: 'unit',
        priority: 'high',
        labels: { outcome: 'done', model: 'gemini-3.0-flash' },
        numbers: { on_time: 1, minutes_to_accept: 12.5, amount_minor: 4500 },
      },
      {
        event_id: 'event_42',
        seq: 42,
        at: '2026-11-28 13:05:00.000',
        type: 'case.opened',
        actor_kind: 'system',
        case_id: '',
        ticket_id: '',
        question_id: '',
        unit_id: '',
        building_id: '',
        reservation_key: '',
        contractor_key: '',
        staff_key: '',
        category: '',
        team: '',
        scope_level: '',
        priority: '',
        labels: {},
        numbers: {},
      },
    ])
  })
})

describe('ClickHouse sink: failure, retry and the bounded buffer', () => {
  it('never throws into the caller, keeps the rows and says what failed without quoting the server', async () => {
    const { sink, fake, log } = setup({ maxBatchRows: 2 })
    fake.failInserts(1, { error: serverError('UNKNOWN_TABLE') })
    await expect(sink.write(events(1, 2))).resolves.toBeUndefined()
    await settle()
    expect(fake.inserts).toHaveLength(1)
    expect(fake.rows(TABLE)).toHaveLength(0)
    expect(sink.stats()).toMatchObject({ buffered: 2, written: 0, failures: 1, dropped: 0 })
    expect(log.entries).toEqual([
      {
        level: 'warn',
        message: 'clickhouse sink: write failed, will retry',
        fields: { rows: 2, buffered: 2, attempt: 1, retryInMs: 500, errorName: 'ClickHouseError', errorCode: 'UNKNOWN_TABLE', unreachable: false },
      },
    ])
    expect(log.text()).not.toContain('secret_text')
  })

  it('survives a client that throws instead of rejecting', async () => {
    const broken: ClickHouseClientLike = {
      query: () => {
        throw new Error('not used')
      },
      insert: () => {
        throw new Error('synchronous failure')
      },
      command: () => {
        throw new Error('not used')
      },
      close: async () => undefined,
    }
    const log = createRecordingLogger()
    const sink = createClickHouseSink(CONFIG, { logger: log.logger }, { client: broken, maxBatchRows: 1 })
    await expect(sink.write([event(1)])).resolves.toBeUndefined()
    await settle()
    await expect(sink.flush()).resolves.toBeUndefined()
    expect(sink.stats()).toMatchObject({ buffered: 1, failures: 2 })
    await expect(sink.close()).resolves.toBeUndefined()
  })

  it('does not throw into the caller even when scheduling the write fails', async () => {
    const { sink, fake, log } = setup({ flushIntervalMs: 1000 })
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => {
      throw new Error('no timers today')
    })
    await expect(sink.write([event(1)])).resolves.toBeUndefined()
    timers.mockRestore()
    expect(log.entries).toEqual([{ level: 'error', message: 'clickhouse sink: rows not accepted', fields: { errorName: 'Error', errorCode: undefined } }])
    await sink.flush()
    expect(seqsOf(fake.rows(TABLE))).toEqual([1])
  })

  it('is not disturbed by a logger that throws, in the foreground or in the background', async () => {
    const fake = createFakeClickHouse()
    const fail = (): never => {
      throw new Error('logger down')
    }
    const sink = createClickHouseSink(
      CONFIG,
      { logger: { info: fail, warn: fail, error: fail } },
      { client: fake.client, maxBatchRows: 2, maxBufferedRows: 2, retryInitialDelayMs: 500 },
    )
    fake.failInserts(1)
    await expect(sink.write(events(1, 2))).resolves.toBeUndefined()
    await settle()
    await expect(sink.write(events(3, 4))).resolves.toBeUndefined()
    expect(sink.stats()).toMatchObject({ buffered: 2, dropped: 2, failures: 1 })
    await vi.advanceTimersByTimeAsync(500)
    expect(seqsOf(fake.rows(TABLE))).toEqual([3, 4])
    fake.failInserts(5)
    await sink.write([event(5)])
    await expect(sink.close()).resolves.toBeUndefined()
    expect(sink.stats()).toMatchObject({ buffered: 0, dropped: 3 })
  })

  it('keeps the other events when one of them cannot even be read', async () => {
    const { sink, fake } = setup()
    const hostile: unknown = {
      get at(): string {
        throw new Error('boom')
      },
    }
    await sink.write([event(1), hostile as AnalyticsEvent, event(2)])
    await sink.flush()
    expect(seqsOf(fake.rows(TABLE))).toEqual([1, 2])
    expect(sink.stats()).toMatchObject({ written: 2, rejected: 1 })
  })

  it('retries the same batch after a pause that doubles up to the maximum', async () => {
    const { sink, fake, log } = setup({ maxBatchRows: 2, retryInitialDelayMs: 500, retryMaxDelayMs: 2000 })
    fake.failInserts(4)
    await sink.write(events(1, 2))
    await settle()
    expect(fake.inserts).toHaveLength(1)

    for (const [pause, attempts] of [
      [500, 2],
      [1000, 3],
      [2000, 4],
      [2000, 5],
    ] as const) {
      await vi.advanceTimersByTimeAsync(pause - 1)
      expect(fake.inserts).toHaveLength(attempts - 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(fake.inserts).toHaveLength(attempts)
    }

    expect(fake.inserts.every(insert => JSON.stringify(insert.rows) === JSON.stringify(fake.inserts[0]?.rows))).toBe(true)
    expect(seqsOf(fake.rows(TABLE))).toEqual([1, 2])
    expect(sink.stats()).toMatchObject({ buffered: 0, written: 2, failures: 4, dropped: 0 })
    expect(log.entries.filter(entry => entry.level === 'warn').map(entry => entry.fields.retryInMs)).toEqual([500, 1000, 2000, 2000])
    expect(log.entries.at(-1)).toMatchObject({ level: 'info', message: 'clickhouse sink: writing again' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not try again with every write while the server is failing', async () => {
    const { sink, fake } = setup({ maxBatchRows: 2, retryInitialDelayMs: 5000 })
    fake.failInserts(1)
    await sink.write(events(1, 2))
    await settle()
    await sink.write(events(3, 9))
    await vi.advanceTimersByTimeAsync(4999)
    expect(fake.inserts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(seqsOf(fake.rows(TABLE))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it('goes back to normal batching once a retry has succeeded', async () => {
    const { sink, fake } = setup({ maxBatchRows: 2, flushIntervalMs: 1000, retryInitialDelayMs: 500 })
    fake.failInserts(1)
    await sink.write(events(1, 2))
    await vi.advanceTimersByTimeAsync(500)
    expect(seqsOf(fake.rows(TABLE))).toEqual([1, 2])

    await sink.write([event(3)])
    await vi.advanceTimersByTimeAsync(1000)
    await sink.write(events(4, 5))
    await settle()
    expect(seqsOf(fake.rows(TABLE))).toEqual([1, 2, 3, 4, 5])
  })

  it('keeps at most maxBufferedRows, drops the oldest and counts them', async () => {
    const { sink, fake, log } = setup({ maxBatchRows: 2, maxBufferedRows: 5, retryInitialDelayMs: 500 })
    fake.failInserts(1)
    await sink.write(events(1, 2))
    await settle()
    await sink.write(events(3, 6))
    expect(sink.stats()).toMatchObject({ buffered: 5, dropped: 1 })
    await sink.write(events(7, 8))
    expect(sink.stats()).toMatchObject({ buffered: 5, dropped: 3 })
    expect(log.entries.filter(entry => entry.message.includes('buffer full'))).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(500)
    expect(seqsOf(fake.rows(TABLE))).toEqual([4, 5, 6, 7, 8])
    expect(sink.stats()).toMatchObject({ buffered: 0, written: 5, dropped: 3 })
    expect(log.entries.at(-1)).toMatchObject({ message: 'clickhouse sink: writing again', fields: { droppedSoFar: 3 } })
  })

  it('applies the bound to a batch that failed, too', async () => {
    const { sink, fake } = setup({ maxBatchRows: 4, maxBufferedRows: 4, retryInitialDelayMs: 500 })
    const release = fake.holdInserts()
    fake.failInserts(1)
    await sink.write(events(1, 4))
    await settle()
    await sink.write(events(5, 7))
    release()
    await settle()
    expect(sink.stats()).toMatchObject({ buffered: 4, dropped: 3, failures: 1 })
    await vi.advanceTimersByTimeAsync(500)
    expect(seqsOf(fake.rows(TABLE))).toEqual([4, 5, 6, 7])
  })
})

describe('ClickHouse sink: flush and close', () => {
  it('flush writes what is waiting without the interval', async () => {
    const { sink, fake } = setup({ flushIntervalMs: 60_000 })
    await sink.write([event(1)])
    await sink.flush()
    expect(seqsOf(fake.rows(TABLE))).toEqual([1])
    expect(vi.getTimerCount()).toBe(0)
    await sink.flush()
    expect(fake.inserts).toHaveLength(1)
  })

  it('flush tries at once during a pause and resolves even if the write fails again', async () => {
    const { sink, fake } = setup({ maxBatchRows: 2, retryInitialDelayMs: 60_000 })
    fake.failInserts(2)
    await sink.write(events(1, 2))
    await settle()
    await expect(sink.flush()).resolves.toBeUndefined()
    expect(fake.inserts).toHaveLength(2)
    expect(sink.stats()).toMatchObject({ buffered: 2, failures: 2 })
    await sink.flush()
    expect(seqsOf(fake.rows(TABLE))).toEqual([1, 2])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('close writes what is waiting and leaves a client it was given open', async () => {
    const { sink, fake } = setup({ flushIntervalMs: 60_000 })
    await sink.write(events(1, 3))
    await sink.close()
    expect(seqsOf(fake.rows(TABLE))).toEqual([1, 2, 3])
    expect(fake.closeCalls()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    await expect(sink.close()).resolves.toBeUndefined()
  })

  it('close gives up rows that cannot be written, counts them and leaves no timer behind', async () => {
    const { sink, fake, log } = setup({ maxBatchRows: 2 })
    fake.failInserts(10)
    await sink.write(events(1, 3))
    await settle()
    await expect(sink.close()).resolves.toBeUndefined()
    expect(fake.inserts).toHaveLength(2)
    expect(sink.stats()).toMatchObject({ buffered: 0, written: 0, dropped: 3 })
    expect(log.entries.at(-1)).toMatchObject({ level: 'error', message: 'clickhouse sink: closed with unwritten rows', fields: { rows: 3 } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('counts rows written after close as dropped', async () => {
    const { sink, fake } = setup()
    await sink.close()
    await expect(sink.write(events(1, 2))).resolves.toBeUndefined()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fake.inserts).toHaveLength(0)
    expect(sink.stats()).toMatchObject({ buffered: 0, dropped: 2 })
  })

  it('creates and closes its own client when none is given, without touching the network', async () => {
    const sink = createClickHouseSink(CONFIG, { logger: createRecordingLogger().logger })
    await expect(sink.close()).resolves.toBeUndefined()
  })

  it('clear forgets waiting rows and empties the table', async () => {
    const { sink, fake } = setup({ flushIntervalMs: 60_000 })
    await sink.write(events(1, 2))
    await sink.flush()
    await sink.write([event(3)])
    expect(await sink.clear()).toBe(true)
    expect(fake.commands).toEqual([`TRUNCATE TABLE ${TABLE}`])
    expect(fake.rows(TABLE)).toEqual([])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fake.inserts).toHaveLength(1)

    await sink.write([event(4)])
    await sink.flush()
    expect(seqsOf(fake.rows(TABLE))).toEqual([4])
  })

  it('clear reports failure instead of throwing', async () => {
    const { sink, fake, log } = setup()
    fake.failCommands(1, serverError('ACCESS_DENIED', '497'))
    expect(await sink.clear()).toBe(false)
    expect(log.entries.at(-1)).toMatchObject({ level: 'error', fields: { errorCode: 'ACCESS_DENIED' } })
  })

  it('keeps writing after a clear that happened during a retry pause', async () => {
    const { sink, fake } = setup({ maxBatchRows: 2, flushIntervalMs: 1000, retryInitialDelayMs: 500 })
    fake.failInserts(1)
    await sink.write(events(1, 2))
    await settle()
    expect(await sink.clear()).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    await sink.write([event(3)])
    await vi.advanceTimersByTimeAsync(1000)
    expect(seqsOf(fake.rows(TABLE))).toEqual([3])
  })
})

describe('ClickHouse sink: what may leave the server', () => {
  it('rejects events that cannot be stored and keeps the rest', async () => {
    const { sink, fake } = setup()
    const noTime: unknown = { ...event(2), at: 'soon' }
    const noSeq: unknown = { ...event(3), seq: -1 }
    const noId: unknown = { ...event(4), eventId: '' }
    const noType: unknown = { ...event(5), type: undefined }
    await sink.write([event(1), noTime as AnalyticsEvent, noSeq as AnalyticsEvent, noId as AnalyticsEvent, noType as AnalyticsEvent, event(6)])
    await sink.flush()
    expect(seqsOf(fake.rows(TABLE))).toEqual([1, 6])
    expect(sink.stats()).toMatchObject({ written: 2, rejected: 4 })
  })

  it('removes values that look like contact data or free text instead of sending them', async () => {
    const { sink, fake } = setup()
    await sink.write([
      event(1, {
        unitId: 'unit_12',
        reservationKey: 'anna.schmidt@example.com',
        contractorKey: '+4915112345678',
        staffKey: 's_01cd',
        category: 'x'.repeat(200),
        labels: {
          outcome: 'done',
          reason: 'Guest says the tap still drips',
          status: '4915112345678',
          model: 'models/gemini-3.0-flash',
          'bad key': 'done',
        },
        numbers: { confidence: 0.9, on_time: Number.NaN, amount_minor: Number.POSITIVE_INFINITY, 'bad key': 1 },
      }),
    ])
    await sink.flush()
    expect(fake.rows(TABLE)[0]).toMatchObject({
      unit_id: 'unit_12',
      reservation_key: '',
      contractor_key: '',
      staff_key: 's_01cd',
      category: '',
      labels: { outcome: 'done', model: 'models/gemini-3.0-flash' },
      numbers: { confidence: 0.9 },
    })
    expect(sink.stats().scrubbed).toBe(9)
    expect(JSON.stringify(fake.inserts)).not.toMatch(/example\.com|4915112345678|still drips/)
  })

  it('rejects an event whose identity itself looks like contact data', async () => {
    const { sink, fake } = setup()
    await sink.write([event(1, { eventId: 'max@example.org' }), event(2, { type: '+4915112345678' })])
    await sink.flush()
    expect(fake.inserts).toHaveLength(0)
    expect(sink.stats()).toMatchObject({ rejected: 2 })
  })

  it('tolerates malformed input without throwing', async () => {
    const { sink } = setup()
    const garbage: unknown = [null, 42, 'text', { labels: null }, event(1, { labels: undefined, numbers: undefined })]
    await expect(sink.write(garbage as AnalyticsEvent[])).resolves.toBeUndefined()
    const notAList: unknown = undefined
    await expect(sink.write(notAList as AnalyticsEvent[])).resolves.toBeUndefined()
    expect(sink.stats()).toMatchObject({ buffered: 1, rejected: 4 })
  })

  it('refuses an invalid database name before anything is written', () => {
    const fake = createFakeClickHouse()
    expect(() => createClickHouseSink({ ...CONFIG, database: 'a`; DROP' }, { logger: createRecordingLogger().logger }, { client: fake.client })).toThrow(/database name/)
  })
})

describe('ClickHouse sink: newer actors, event types and an unreachable server', () => {
  it('passes external and device actors and new event types through unchanged', async () => {
    const { sink, fake } = setup()
    await sink.write([
      event(1, { type: 'external.message_interpreted', actorKind: 'external', category: 'heating', labels: { outcome: 'availability_offer' } }),
      event(2, { type: 'device.event_received', actorKind: 'device', unitId: 'unit_12', labels: { reason: 'battery_low' }, numbers: { confidence: 1 } }),
      event(3, { type: 'issue.detected', actorKind: 'agent', team: 'central_ops', priority: 'high' }),
      event(4, { type: 'case.history_imported', actorKind: 'system', team: 'guest_experience' }),
    ])
    await sink.flush()
    expect(fake.rows(TABLE).map(row => [row.type, row.actor_kind, row.team])).toEqual([
      ['external.message_interpreted', 'external', ''],
      ['device.event_received', 'device', ''],
      ['issue.detected', 'agent', 'central_ops'],
      ['case.history_imported', 'system', 'guest_experience'],
    ])
    expect(fake.rows(TABLE)[1]).toMatchObject({ labels: { reason: 'battery_low' }, numbers: { confidence: 1 } })
    expect(sink.stats()).toMatchObject({ written: 4, rejected: 0, scrubbed: 0 })
  })

  it('names Cloud idling in the log when the server cannot be reached, and keeps the rows', async () => {
    const { sink, fake, log } = setup({ maxBatchRows: 1 })
    fake.failInserts(1)
    await sink.write(events(1, 1))
    await settle()
    expect(log.entries).toHaveLength(1)
    expect(log.entries[0]?.message).toMatch(/server unreachable, will retry.*idling/)
    expect(log.entries[0]?.fields).toMatchObject({ errorCode: 'ECONNREFUSED', unreachable: true })
    expect(sink.stats()).toMatchObject({ buffered: 1, failures: 1 })
    await vi.advanceTimersByTimeAsync(500)
    expect(sink.stats()).toMatchObject({ buffered: 0, written: 1 })
  })
})

describe('ClickHouse sink: second review', () => {
  it('rejects a row whose time a DateTime64 column cannot hold on every server version', async () => {
    const { sink, fake } = setup({ maxBatchRows: 10 })
    await sink.write([event(1, { at: '2300-01-01T00:00:00.000Z' as IsoTime }), event(2, { at: '1850-06-01T00:00:00.000Z' as IsoTime }), event(3)])
    await sink.flush()
    expect(seqsOf(fake.rows(TABLE))).toEqual([3])
    expect(sink.stats().rejected).toBe(2)
  })
})

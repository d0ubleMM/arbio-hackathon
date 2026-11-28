import { randomBytes } from 'node:crypto'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { checkpointPathForStream, openCheckpoint } from './checkpoint'
import { clickHouseStreamKey } from './client'
import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type {
  Actor,
  BuildingId,
  CaseId,
  ClickHouseConfig,
  EventEnvelope,
  EventId,
  IsoTime,
  MessageId,
  NewEvent,
  ReservationId,
  UnitId,
} from '@core/contracts'
import { createClickHouseEventStore, EventLogIntegrityError } from './event-store'
import type { ClickHouseEventStoreOptions } from './event-store'
import { createFakeClickHouse, createRecordingLogger, createSequentialIds, serverError } from './testing'
import type { FakeClickHouse } from './testing'

const CONFIG: ClickHouseConfig = { url: 'http://clickhouse.invalid:8123', username: 'default', password: '', database: 'arbio' }
const KEY = randomBytes(32).toString('hex')
const AT = '2026-11-28T13:05:00.000Z' as IsoTime
const TABLE = '`arbio`.`events`'
const GUEST_TEXT = 'Der Wasserhahn im Bad tropft, bitte rufen Sie mich an'

const guest: Actor = { kind: 'guest', reservationId: asId<ReservationId>('res_4711') }
const agent: Actor = { kind: 'agent', component: 'perception' }

function opened(): NewEvent {
  return {
    actor: guest,
    payload: {
      type: 'case.opened',
      caseId: asId<CaseId>('case_1'),
      reservationId: asId<ReservationId>('res_4711'),
      unitId: asId<UnitId>('unit_12'),
      buildingId: asId<BuildingId>('building_3'),
      channel: 'web',
      language: 'de',
    },
  }
}

function message(text = GUEST_TEXT, causedBy?: EventId): NewEvent {
  return {
    actor: guest,
    ...(causedBy === undefined ? {} : { causedBy }),
    payload: { type: 'guest.message_received', caseId: asId<CaseId>('case_1'), messageId: asId<MessageId>('msg_1'), text, via: 'chat', mediaIds: [] },
  }
}

function classified(causedBy?: EventId): NewEvent {
  return {
    actor: agent,
    ...(causedBy === undefined ? {} : { causedBy }),
    payload: { type: 'case.classified', caseId: asId<CaseId>('case_1'), playbookId: 'tap', category: 'tap', confidence: 0.93, model: { provider: 'mock', model: 'rules' } },
  }
}

function setup(options: { fake?: FakeClickHouse; store?: ClickHouseEventStoreOptions; key?: string; quote64BitIntegers?: boolean } = {}) {
  const fake = options.fake ?? createFakeClickHouse({ quote64BitIntegers: options.quote64BitIntegers })
  const log = createRecordingLogger()
  const store = createClickHouseEventStore(
    CONFIG,
    { logger: log.logger, ids: createSequentialIds(), payloadKey: options.key ?? KEY },
    { client: fake.client, ...options.store },
  )
  return { fake, log, store }
}

async function violation(promise: Promise<unknown>): Promise<EventLogIntegrityError> {
  const outcome: unknown = await promise.then(
    value => ({ resolvedWith: value }),
    (error: unknown) => error,
  )
  expect(outcome).toBeInstanceOf(EventLogIntegrityError)
  if (!(outcome instanceof EventLogIntegrityError)) throw new Error('expected an integrity violation')
  return outcome
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const member of Object.values(value)) deepFreeze(member)
    Object.freeze(value)
  }
  return value
}

describe('ClickHouse event store: append and read', () => {
  it('assigns id, seq and time and returns the stored envelopes', async () => {
    const { store } = setup()
    const envelopes = await store.append([opened(), message()], AT)
    expect(envelopes.map(e => [e.seq, e.id, e.at, e.payload.type])).toEqual([
      [1, 'event_1', AT, 'case.opened'],
      [2, 'event_2', AT, 'guest.message_received'],
    ])
    expect(envelopes[1]).toEqual({ id: 'event_2', seq: 2, at: AT, actor: guest, payload: message().payload })
    expect(envelopes[0]).not.toHaveProperty('causedBy')
  })

  it('writes the batch as one acknowledged INSERT into the qualified table', async () => {
    const { store, fake } = setup()
    await store.append([opened(), message(), classified()], AT)
    expect(fake.inserts).toHaveLength(1)
    expect(fake.inserts[0]?.table).toBe(TABLE)
    expect(fake.inserts[0]?.settings).toEqual({ async_insert: 0, wait_for_async_insert: 1 })
    expect(fake.inserts[0]?.rows).toHaveLength(3)
  })

  it('keeps type, time, actor kind and cause in clear columns and nothing else', async () => {
    const { store, fake } = setup()
    const [first] = await store.append([opened()], AT)
    await store.append([message(GUEST_TEXT, first?.id)], AT)
    const row = fake.rows(TABLE)[1] ?? {}
    expect(Object.keys(row).sort()).toEqual(['actor_kind', 'at', 'caused_by', 'id', 'payload_enc', 'seq', 'type'])
    expect(row).toMatchObject({
      seq: 2,
      id: 'event_2',
      at: '2026-11-28 13:05:00.000',
      type: 'guest.message_received',
      actor_kind: 'guest',
      caused_by: 'event_1',
    })
    expect(fake.rows(TABLE)[0]).toMatchObject({ caused_by: '' })
  })

  it('lets neither the payload nor the identity of the actor leave the server in the clear', async () => {
    const { store, fake, log } = setup()
    await store.append([opened(), message()], AT)
    await store.readFrom(0)
    const wire = JSON.stringify([fake.inserts, fake.queries, fake.commands])
    for (const secret of ['Wasserhahn', 'tropft', 'res_4711', 'case_1', 'msg_1', 'unit_12', 'building_3', KEY]) {
      expect(wire).not.toContain(secret)
      expect(log.text()).not.toContain(secret)
    }
    const sealed = String(fake.rows(TABLE)[1]?.payload_enc)
    expect(Buffer.from(sealed, 'base64').toString('latin1')).not.toContain('Wasserhahn')
  })

  it('reads back exactly what append returned', async () => {
    const { store } = setup()
    const first = await store.append([opened(), message()], AT)
    const second = await store.append([classified(first[1]?.id)], '2026-11-28T13:05:01.250Z' as IsoTime)
    expect(await store.readFrom(0)).toEqual([...first, ...second])
    expect(second[0]).toMatchObject({ seq: 3, causedBy: 'event_2', at: '2026-11-28T13:05:01.250Z', actor: agent })
  })

  it('reads the same whether the server quotes 64-bit integers or not', async () => {
    for (const quote64BitIntegers of [true, false]) {
      const { store } = setup({ quote64BitIntegers })
      const written = await store.append([opened(), message()], AT)
      expect(await store.readFrom(0)).toEqual(written)
      expect(await store.lastSeq()).toBe(2)
    }
  })

  it('returns events after a position, limited, in order', async () => {
    const { store } = setup()
    const all = [
      ...(await store.append([opened(), message('a'), message('b')], AT)),
      ...(await store.append([message('c'), message('d')], AT)),
    ]
    expect((await store.readFrom(2)).map(e => e.seq)).toEqual([3, 4, 5])
    expect(await store.readFrom(1, 2)).toEqual(all.slice(1, 3))
    expect(await store.readFrom(5)).toEqual([])
    expect(await store.readFrom(99)).toEqual([])
    expect(await store.readFrom(0, 0)).toEqual([])
  })

  it('pages through a long log with bound parameters', async () => {
    const { store, fake } = setup({ store: { pageSize: 2 } })
    await store.append([opened(), message('a'), message('b'), message('c'), message('d')], AT)
    fake.queries.length = 0
    expect((await store.readFrom(0)).map(e => e.seq)).toEqual([1, 2, 3, 4, 5])
    expect(fake.queries.map(q => q.params)).toEqual([
      { after_seq: 0, page_size: 2 },
      { after_seq: 2, page_size: 2 },
      { after_seq: 4, page_size: 2 },
    ])
    for (const query of fake.queries) {
      expect(query.query).toContain('WHERE `seq` > {after_seq:UInt64}')
      expect(query.query).toContain('LIMIT {page_size:UInt64}')
      expect(query.query).toContain(`FROM ${TABLE}`)
      expect(query.settings).toEqual({ select_sequential_consistency: '1' })
    }
    fake.queries.length = 0
    expect((await store.readFrom(0, 3)).map(e => e.seq)).toEqual([1, 2, 3])
    expect(fake.queries.map(q => q.params)).toEqual([
      { after_seq: 0, page_size: 2 },
      { after_seq: 2, page_size: 1 },
    ])
  })

  it('neither changes nor shares the events it is given', async () => {
    const { store } = setup()
    const input = deepFreeze([opened(), message()])
    const [, stored] = await store.append(input, AT)
    expect(stored?.payload).toEqual(input[1]?.payload)
    expect(stored?.payload).not.toBe(input[1]?.payload)
    expect(stored?.actor).not.toBe(input[1]?.actor)
  })

  it('stores the time as UTC whatever offset it was given in', async () => {
    const { store, fake } = setup()
    const [envelope] = await store.append([opened()], '2026-11-28T14:05:00+01:00' as IsoTime)
    expect(envelope?.at).toBe(AT)
    expect(fake.rows(TABLE)[0]?.at).toBe('2026-11-28 13:05:00.000')
    expect((await store.readFrom(0))[0]?.at).toBe(AT)
  })

  it('does nothing for an empty batch', async () => {
    const { store, fake } = setup()
    expect(await store.append([], AT)).toEqual([])
    expect(fake.queries).toHaveLength(0)
    expect(fake.inserts).toHaveLength(0)
  })

  it('rejects what cannot be stored before anything is written', async () => {
    const { store, fake } = setup()
    await expect(store.append([opened()], 'yesterday' as IsoTime)).rejects.toThrow(RangeError)
    const broken: unknown = { actor: guest, payload: { caseId: 'case_1' } }
    await expect(store.append([opened(), broken as NewEvent], AT)).rejects.toThrow(TypeError)
    await expect(store.readFrom(-1)).rejects.toThrow(RangeError)
    await expect(store.readFrom(0.5)).rejects.toThrow(RangeError)
    await expect(store.readFrom(0, -1)).rejects.toThrow(RangeError)
    expect(fake.inserts).toHaveLength(0)
    expect(await store.append([opened()], AT)).toMatchObject([{ seq: 1 }])
  })
})

describe('ClickHouse event store: one gapless sequence', () => {
  it('starts at 1 and continues across batches without a gap', async () => {
    const { store } = setup()
    expect(await store.lastSeq()).toBe(0)
    const seqs: number[] = []
    for (const batch of [[opened()], [message('a'), message('b')], [classified()], [message('c'), message('d'), message('e')]]) {
      seqs.push(...(await store.append(batch, AT)).map(e => e.seq))
    }
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(await store.lastSeq()).toBe(7)
  })

  it('loads the position once and then keeps it in memory', async () => {
    const { store, fake } = setup()
    await store.append([opened()], AT)
    await store.append([message()], AT)
    await store.lastSeq()
    const headQueries = fake.queries.filter(q => q.query.includes('max(`seq`)'))
    expect(headQueries).toHaveLength(1)
    expect(headQueries[0]?.query).toBe(`SELECT max(\`seq\`) AS last_seq, count() AS row_count FROM ${TABLE}`)
    expect(headQueries[0]?.settings).toEqual({ select_sequential_consistency: '1' })
  })

  it('continues where an earlier process stopped', async () => {
    const first = setup()
    await first.store.append([opened(), message()], AT)
    const second = setup({ fake: first.fake })
    expect(await second.store.lastSeq()).toBe(2)
    expect((await second.store.append([classified()], AT)).map(e => e.seq)).toEqual([3])
    expect((await second.store.readFrom(0)).map(e => e.seq)).toEqual([1, 2, 3])
  })

  it('serialises appends that are started at the same time', async () => {
    const { store, fake } = setup()
    const results = await Promise.all([
      store.append([opened(), message('a')], AT),
      store.append([message('b')], AT),
      store.lastSeq(),
      store.append([message('c'), message('d')], AT),
    ])
    expect(results[0].map(e => e.seq)).toEqual([1, 2])
    expect(results[1].map(e => e.seq)).toEqual([3])
    expect(results[2]).toBe(3)
    expect(results[3].map(e => e.seq)).toEqual([4, 5])
    expect(fake.rows(TABLE).map(row => row.seq)).toEqual([1, 2, 3, 4, 5])
    expect(new Set(fake.rows(TABLE).map(row => row.id)).size).toBe(5)
  })

  it('reports a failed write and reuses its seqs only after asking the server', async () => {
    const { store, fake, log } = setup()
    await store.append([opened()], AT)
    fake.failInserts(1, { error: serverError('MEMORY_LIMIT_EXCEEDED', '241') })
    await expect(store.append([message()], AT)).rejects.toThrow('ClickHouse event store: append failed')
    expect(fake.rows(TABLE)).toHaveLength(1)
    expect(log.entries.at(-1)).toMatchObject({ level: 'error', fields: { events: 1, errorName: 'ClickHouseError', errorCode: 'MEMORY_LIMIT_EXCEEDED' } })
    expect(log.text()).not.toContain('secret_text')

    expect((await store.append([message()], AT)).map(e => e.seq)).toEqual([2])
    expect(fake.queries.filter(q => q.query.includes('max(`seq`)'))).toHaveLength(2)
  })

  it('does not hand out a seq twice when a write failed for the caller but reached the table', async () => {
    const { store, fake } = setup()
    await store.append([opened()], AT)
    fake.failInserts(1, { landed: true })
    // Read back after the failed answer: the rows are there, so the append counts as written.
    expect((await store.append([message('a'), message('b')], AT)).map(e => e.seq)).toEqual([2, 3])
    expect((await store.append([classified()], AT)).map(e => e.seq)).toEqual([4])
    expect((await store.readFrom(0)).map(e => e.seq)).toEqual([1, 2, 3, 4])
  })

  it('surfaces a failing read without partial data and without the server message in the log', async () => {
    const { store, fake, log } = setup()
    await store.append([opened(), message()], AT)
    fake.failQueries(1, serverError('UNKNOWN_TABLE'))
    await expect(store.readFrom(0)).rejects.toThrow('ClickHouse event store: read failed')
    expect(log.entries.at(-1)).toMatchObject({ level: 'error', fields: { errorCode: 'UNKNOWN_TABLE' } })
    expect(log.text()).not.toContain('secret_text')
    expect(await store.readFrom(0)).toHaveLength(2)
  })

  it('clears the log and starts again at 1', async () => {
    const { store, fake } = setup()
    await store.append([opened(), message()], AT)
    await store.clear()
    expect(fake.commands).toEqual([`TRUNCATE TABLE ${TABLE}`])
    expect(await store.lastSeq()).toBe(0)
    expect(await store.readFrom(0)).toEqual([])
    expect((await store.append([opened()], AT)).map(e => e.seq)).toEqual([1])
  })

  it('asks the server again after a clear that failed', async () => {
    const { store, fake } = setup()
    await store.append([opened(), message()], AT)
    fake.failCommands(1)
    await expect(store.clear()).rejects.toThrow('ClickHouse event store: clearing the log failed')
    expect((await store.append([classified()], AT)).map(e => e.seq)).toEqual([3])
  })
})

describe('ClickHouse event store: tamper detection', () => {
  async function filled(): Promise<ReturnType<typeof setup> & { written: EventEnvelope[] }> {
    const context = setup()
    const first = await context.store.append([opened(), message()], AT)
    const second = await context.store.append([classified(first[1]?.id)], AT)
    return { ...context, written: [...first, ...second] }
  }

  it('detects a changed ciphertext', async () => {
    const { store, fake, log } = await filled()
    const row = fake.rows(TABLE)[1] ?? {}
    const raw = Buffer.from(String(row.payload_enc), 'base64')
    raw[20] = (raw[20] ?? 0) ^ 0xff
    row.payload_enc = raw.toString('base64')
    const error = await violation(store.readFrom(0))
    expect(error.seq).toBe(2)
    expect(error.message).toBe('Event log integrity violation at seq 2: the payload failed authentication')
    expect(log.entries.at(-1)).toMatchObject({ level: 'error', fields: { seq: 2 } })
  })

  it('detects ciphertexts that were swapped between two rows', async () => {
    const { store, fake } = await filled()
    const rows = fake.rows(TABLE)
    const first = rows[0] ?? {}
    const second = rows[1] ?? {}
    ;[first.payload_enc, second.payload_enc] = [second.payload_enc, first.payload_enc]
    expect((await violation(store.readFrom(0))).seq).toBe(1)
  })

  it('detects rows that swapped their places in the sequence', async () => {
    const { store, fake } = await filled()
    const rows = fake.rows(TABLE)
    const first = rows[0] ?? {}
    const second = rows[1] ?? {}
    ;[first.seq, second.seq] = [second.seq, first.seq]
    const error = await violation(store.readFrom(0))
    expect(error.seq).toBe(1)
    expect(error.message).toContain('failed authentication')
  })

  it('detects a payload that was moved under another event id', async () => {
    const { store, fake } = await filled()
    const rows = fake.rows(TABLE)
    const first = rows[0] ?? {}
    const second = rows[1] ?? {}
    ;[first.id, second.id] = [second.id, first.id]
    expect((await violation(store.readFrom(0))).seq).toBe(1)
  })

  it.each([
    ['type', 'case.resolved'],
    ['actor_kind', 'staff'],
    ['caused_by', 'event_1'],
    ['at', '2026-11-28 13:05:00.001'],
  ])('detects an edited clear column: %s', async (column, value) => {
    const { store, fake } = await filled()
    const row = fake.rows(TABLE)[0] ?? {}
    row[column] = value
    const error = await violation(store.readFrom(0))
    expect(error.seq).toBe(1)
    expect(error.message).toContain('clear columns differ from the authenticated content')
  })

  it('detects a removed row and names the missing seq', async () => {
    const { store, fake } = await filled()
    fake.rows(TABLE).splice(1, 1)
    const error = await violation(store.readFrom(0))
    expect(error.seq).toBe(2)
    expect(error.message).toContain('found seq 3 where seq 2 belongs')
    expect((await violation(store.readFrom(1))).seq).toBe(2)
  })

  it('detects a removed first row', async () => {
    const { store, fake } = await filled()
    fake.rows(TABLE).shift()
    expect((await violation(store.readFrom(0))).seq).toBe(1)
  })

  it('detects a duplicated row', async () => {
    const { store, fake } = await filled()
    const rows = fake.rows(TABLE)
    rows.push({ ...rows[0] })
    expect((await violation(store.readFrom(0))).seq).toBe(2)
  })

  it('detects an inserted row that this server never wrote', async () => {
    const { store, fake } = await filled()
    const rows = fake.rows(TABLE)
    rows.push({ ...rows[2], seq: 4, id: 'event_4' })
    const error = await violation(store.readFrom(0))
    expect(error.seq).toBe(4)
    expect(error.message).toContain('failed authentication')
  })

  it('detects a log that ends before the last acknowledged event', async () => {
    const { store, fake } = await filled()
    fake.rows(TABLE).pop()
    const error = await violation(store.readFrom(0))
    expect(error.seq).toBe(3)
    expect(error.message).toContain('although seq 3 was acknowledged')
    expect((await violation(store.readFrom(2))).seq).toBe(3)
  })

  it('detects a row that is not shaped like a row of the log', async () => {
    const { store, fake } = await filled()
    const row = fake.rows(TABLE)[0] ?? {}
    row.payload_enc = 42
    const error = await violation(store.readFrom(0))
    expect(error.seq).toBe(1)
    expect(error.message).toContain('the row is malformed')
  })

  it('cannot be read with another key', async () => {
    const { fake } = await filled()
    const stranger = setup({ fake, key: 'another-secret-of-sufficient-length-000000' })
    expect((await violation(stranger.store.readFrom(0))).seq).toBe(1)
  })

  it('never returns the rows before the damaged one', async () => {
    const { store, fake } = await filled()
    const row = fake.rows(TABLE)[2] ?? {}
    row.payload_enc = String(row.payload_enc).slice(0, -8)
    const outcome = await store.readFrom(0).then(
      events => events,
      () => 'rejected',
    )
    expect(outcome).toBe('rejected')
    expect((await store.readFrom(0, 2)).map(e => e.seq)).toEqual([1, 2])
  })

  it('refuses to continue a log whose length does not match its last seq', async () => {
    const { fake } = await filled()
    fake.rows(TABLE).splice(1, 1)
    const restarted = setup({ fake })
    const error = await violation(restarted.store.lastSeq())
    expect(error.message).toContain('the log ends at seq 3 but holds 2 rows')
    await violation(restarted.store.append([message()], AT))
    expect(fake.inserts).toHaveLength(2)
  })

  it('returns intact data again once the log is intact', async () => {
    const { store, fake, written } = await filled()
    const row = fake.rows(TABLE)[1] ?? {}
    const original = row.type
    row.type = 'ticket.created'
    await violation(store.readFrom(0))
    row.type = original
    expect(await store.readFrom(0)).toEqual(written)
  })
})

describe('ClickHouse event store: set-up', () => {
  it('refuses a missing or short payload key and an invalid database name', () => {
    const deps = { logger: createRecordingLogger().logger, ids: createSequentialIds() }
    const client = createFakeClickHouse().client
    expect(() => createClickHouseEventStore(CONFIG, { ...deps, payloadKey: '' }, { client })).toThrow(/payloadKey/)
    expect(() => createClickHouseEventStore(CONFIG, { ...deps, payloadKey: 'too-short' }, { client })).toThrow(/payloadKey/)
    expect(() => createClickHouseEventStore({ ...CONFIG, database: 'a b' }, { ...deps, payloadKey: KEY }, { client })).toThrow(/database name/)
  })

  it('warns about a weak payload key without printing it', () => {
    const weak = 'weak-key-17-chars'
    const { log } = setup({ key: weak })
    expect(log.entries).toEqual([{ level: 'warn', message: 'clickhouse event store: payloadKey is shorter than 32 characters', fields: {} }])
    expect(log.text()).not.toContain(weak)
  })

  it('sends other settings when the server profile needs them', async () => {
    const { store, fake } = setup({ store: { insertSettings: { async_insert: 1, wait_for_async_insert: 1 }, readSettings: {} } })
    await store.append([opened()], AT)
    expect(await store.readFrom(0)).toHaveLength(1)
    expect(fake.inserts[0]?.settings).toEqual({ async_insert: 1, wait_for_async_insert: 1 })
    expect(fake.queries.map(query => query.settings)).toEqual([{}, {}])
  })

  it('leaves a client it was given open and closes one it created itself', async () => {
    const { store, fake } = setup()
    await store.close()
    expect(fake.closeCalls()).toBe(0)
    const own = createClickHouseEventStore(CONFIG, { logger: createRecordingLogger().logger, ids: createSequentialIds(), payloadKey: KEY })
    await expect(own.close()).resolves.toBeUndefined()
  })
})

describe('ClickHouse event store: newer actors and event types', () => {
  const owner: Actor = { kind: 'external', partyRole: 'owner', partyName: 'Owner of unit 12' }
  const lock: Actor = { kind: 'device', deviceId: 'lock_sml_7' }

  function externalMessage(): NewEvent {
    return {
      actor: owner,
      payload: {
        type: 'external.message_received',
        messageId: asId<MessageId>('msg_ext_1'),
        party: { name: 'Owner of unit 12', role: 'owner' },
        channel: 'email',
        text: 'Please send me the quote before any repair',
        relatesTo: { unitId: asId<UnitId>('unit_12') },
        mediaIds: [],
      },
    }
  }

  function deviceEvent(): NewEvent {
    return {
      actor: lock,
      payload: { type: 'device.event_received', deviceId: 'lock_sml_7', kind: 'battery_low', batteryLevel: 12, unitId: asId<UnitId>('unit_12'), text: 'battery 12%' },
    }
  }

  function issue(causedBy: EventId): NewEvent {
    return {
      actor: { kind: 'agent', component: 'proactive' },
      causedBy,
      payload: {
        type: 'issue.detected',
        issueKey: 'lock_battery_low:lock_sml_7',
        kind: 'lock_battery_low',
        category: 'access',
        unitId: asId<UnitId>('unit_12'),
        reservationIds: [],
        priority: 'high',
        summary: 'Lock battery will not last until the next arrival.',
        evidence: ['lock:lock_sml_7'],
      },
    }
  }

  it('stores external and device actors and new event types without any schema change', async () => {
    const { store, fake } = setup()
    const [, device] = await store.append([externalMessage(), deviceEvent()], AT)
    const [detected] = await store.append([issue(device?.id ?? asId<EventId>('missing'))], AT)
    expect(fake.rows(TABLE).map(row => [row.type, row.actor_kind])).toEqual([
      ['external.message_received', 'external'],
      ['device.event_received', 'device'],
      ['issue.detected', 'agent'],
    ])
    expect(detected?.causedBy).toBe('event_2')
    const read = await store.readFrom(0)
    expect(read.map(e => e.actor)).toEqual([owner, lock, { kind: 'agent', component: 'proactive' }])
    expect(read[0]?.payload).toEqual(externalMessage().payload)
    // The owner's name and words are sealed like a guest's.
    const wire = JSON.stringify(fake.inserts)
    for (const secret of ['Owner of unit 12', 'quote before', 'lock_sml_7']) expect(wire).not.toContain(secret)
  })

  it('detects a device actor whose clear actor kind was edited', async () => {
    const { store, fake } = setup()
    await store.append([deviceEvent()], AT)
    const row = fake.rows(TABLE)[0]
    if (row !== undefined) row.actor_kind = 'staff'
    const error = await violation(store.readFrom(0))
    expect(error.seq).toBe(1)
    expect(error.message).toContain('seq 1')
  })
})

describe('ClickHouse event store: an unreachable server', () => {
  it('says that a Cloud service may be idling when the server cannot be reached', async () => {
    const { store, fake, log } = setup()
    fake.failQueries(1)
    await expect(store.lastSeq()).rejects.toThrow(/could not be reached.*idling/)
    expect(log.entries.at(-1)).toMatchObject({ level: 'error', fields: { errorCode: 'ECONNREFUSED', unreachable: true } })
  })

  it('also for a request that timed out in the client', async () => {
    const { store, fake } = setup()
    await store.append([opened()], AT)
    fake.failInserts(1, { error: new Error('Timeout error.') })
    await expect(store.append([message()], AT)).rejects.toThrow(/append failed: the server could not be reached.*paused/)
  })

  it('does not blame idling for an error the server answered with', async () => {
    const { store, fake } = setup()
    fake.failQueries(1, serverError('UNKNOWN_TABLE'))
    const outcome: unknown = await store.lastSeq().catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(Error)
    expect(outcome instanceof Error ? outcome.message : '').toBe('ClickHouse event store: reading the log position failed')
  })
})

describe('ClickHouse event store: second review', () => {
  it('treats a write that failed for the caller but reached the table as written, so the engine never retries it', async () => {
    const { store, fake, log } = setup()
    await store.append([opened()], AT)
    fake.failInserts(1, { landed: true, error: new Error('Timeout error.') })
    const written = await store.append([message('a'), message('b')], AT)
    expect(written.map(e => e.seq)).toEqual([2, 3])
    expect(await store.readFrom(1)).toEqual(written)
    expect(await store.lastSeq()).toBe(3)
    expect(log.entries.some(entry => entry.level === 'warn' && entry.message.includes('confirmed'))).toBe(true)
  })

  it('still fails a write that did not reach the table, and asks with a short deadline', async () => {
    const { store, fake } = setup()
    await store.append([opened()], AT)
    fake.failInserts(1, { error: new Error('Timeout error.') })
    await expect(store.append([message()], AT)).rejects.toThrow('append failed')
    expect(fake.rows(TABLE)).toHaveLength(1)
    const check = fake.queries.at(-1)
    expect(check?.query).toContain('`payload_enc`')
    expect(check?.params).toEqual({ after_seq: 1, page_size: 2 })
    expect(check?.signal).toBeInstanceOf(AbortSignal)
    expect((await store.append([message()], AT)).map(e => e.seq)).toEqual([2])
  })

  it('does not take rows that someone else put after lastSeq for its own', async () => {
    const { store, fake } = setup()
    await store.append([opened()], AT)
    fake.failInserts(1, { landed: true })
    const stored = fake.rows(TABLE)
    const original = stored.push.bind(stored)
    // The rows that land are not the ones that were sent.
    stored.push = (...rows) => original(...rows.map(row => ({ ...row, payload_enc: 'AAAA' })))
    await expect(store.append([message()], AT)).rejects.toThrow('append failed')
  })

  it('reports the original failure when the check after a failed write fails too', async () => {
    const { store, fake } = setup()
    await store.append([opened()], AT)
    fake.failInserts(1, { landed: true })
    fake.failQueries(1)
    await expect(store.append([message()], AT)).rejects.toThrow(/append failed: the server could not be reached/)
    expect((await store.append([classified()], AT)).map(e => e.seq)).toEqual([3])
  })

  it('refuses a time that a DateTime64 column cannot hold on every server version, before anything is written', async () => {
    const { store, fake } = setup()
    for (const at of ['2300-01-01T00:00:00.000Z', '1899-12-31T23:59:59.999Z']) {
      await expect(store.append([opened()], at as IsoTime)).rejects.toThrow(RangeError)
    }
    expect(fake.inserts).toHaveLength(0)
    const edge = await store.append([opened()], '2299-12-31T23:59:59.999Z' as IsoTime)
    expect(await store.readFrom(0)).toEqual(edge)
  })

  it('does not report a log cleared during a read as damaged', async () => {
    const fake = createFakeClickHouse()
    let release: () => void = () => undefined
    let gate: Promise<void> | undefined
    const client = {
      ...fake.client,
      async query(params: Parameters<FakeClickHouse['client']['query']>[0]) {
        await gate
        return fake.client.query(params)
      },
    }
    const { store } = setup({ fake, store: { client } })
    await store.append([opened(), message()], AT)
    gate = new Promise<void>(resolve => {
      release = resolve
    })
    const reading = store.readFrom(0)
    await store.clear()
    gate = undefined
    release()
    await expect(reading).resolves.toEqual([])
  })

  it('lets an append that is on its way finish before close resolves', async () => {
    const { store, fake } = setup()
    await store.lastSeq()
    const release = fake.holdInserts()
    const order: string[] = []
    const appending = store.append([opened()], AT).then(() => order.push('append'))
    await Promise.resolve()
    const closing = store.close().then(() => order.push('close'))
    await new Promise(resolve => setTimeout(resolve, 5))
    release()
    await Promise.all([appending, closing])
    expect(order).toEqual(['append', 'close'])
  })
})


describe('local checkpoint across restarts', () => {
  function temporary(t: { onTestFinished(fn: () => void): void }) {
    const dir = mkdtempSync(join(tmpdir(), 'arbio-checkpoint-'))
    t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    return { checkpointPath: join(dir, 'checkpoint.sqlite'), pageSize: 1 }
  }

  it('keeps legacy fingerprints with their original stream when demo and primary run concurrently', async t => {
    const dir = dirname(temporary(t).checkpointPath)
    const legacy = join(dir, 'clickhouse-checkpoint.sqlite')
    const primary = clickHouseStreamKey(CONFIG)
    const demo = clickHouseStreamKey({ ...CONFIG, database: 'demo' })
    const prior = setup({ store: { checkpointPath: legacy } })
    const expected = await prior.store.append([opened(), message()], AT)
    await prior.store.close()

    const alternate = checkpointPathForStream(dir, demo)
    expect(alternate).not.toBe(legacy)
    expect(checkpointPathForStream(dir, primary)).toBe(legacy)
    const running = setup({ fake: prior.fake, store: { checkpointPath: legacy } }).store
    try {
      expect(await running.readFrom(0)).toEqual(expected)
      const demoCheckpoint = openCheckpoint(checkpointPathForStream(dir, demo), demo)
      try { demoCheckpoint.settle(0) } finally { demoCheckpoint.close() }
    } finally { await running.close() }
    prior.fake.rows(TABLE).pop()
    const restarted = setup({ fake: prior.fake, store: { checkpointPath: checkpointPathForStream(dir, primary) } }).store
    try { await expect(restarted.lastSeq()).rejects.toBeInstanceOf(EventLogIntegrityError) }
    finally { await restarted.close() }
  })

  it('detects an incomplete restore that loses or empties the registered legacy ledger', t => {
    const dir = dirname(temporary(t).checkpointPath)
    const legacy = join(dir, 'clickhouse-checkpoint.sqlite')
    const primary = clickHouseStreamKey(CONFIG)
    const demo = clickHouseStreamKey({ ...CONFIG, database: 'demo' })
    const prior = openCheckpoint(legacy, primary)
    prior.settle(3)
    prior.close()
    expect(checkpointPathForStream(dir, primary)).toBe(legacy)
    renameSync(legacy, join(dir, 'old.sqlite'))
    expect(() => checkpointPathForStream(dir, primary)).toThrow(/missing/i)
    expect(checkpointPathForStream(dir, demo)).not.toBe(legacy)
    writeFileSync(legacy, '', { mode: 0o600 })
    expect(() => checkpointPathForStream(dir, primary)).toThrow(/legacy checkpoint owner/i)
  })

  it('refuses to establish a fresh baseline if the historical checkpoint identity is malformed', t => {
    const dir = dirname(temporary(t).checkpointPath)
    const legacy = join(dir, 'clickhouse-checkpoint.sqlite')
    const original = openCheckpoint(legacy, clickHouseStreamKey(CONFIG))
    original.settle(4)
    original.close()
    const db = new DatabaseSync(legacy)
    try { db.exec("UPDATE state SET stream = 'damaged'") } finally { db.close() }
    expect(() => checkpointPathForStream(dir, clickHouseStreamKey(CONFIG))).toThrow(/legacy checkpoint owner/i)
  })

  it('authenticates the existing log on first adoption and checks its acknowledged position after restart', async t => {
    const options = temporary(t)
    const legacy = setup()
    const expected = await legacy.store.append([opened(), message()], AT)
    await legacy.store.close()
    const open = () => setup({ fake: legacy.fake, store: options }).store
    let store = open()
    expect(await store.readFrom(0)).toEqual(expected)
    await store.close()
    store = open()
    expect(await store.lastSeq()).toBe(2)
    await store.close()
    // An incomplete restore of the remote database must not establish a new baseline.
    legacy.fake.rows(TABLE).pop()
    store = open()
    await expect(store.readFrom(0, 1)).rejects.toBeInstanceOf(EventLogIntegrityError)
    await expect(store.append([opened()], AT)).rejects.toBeInstanceOf(EventLogIntegrityError)
    await store.close()
  })

  it('accepts a confirmed reset and detects a pre-reset snapshot of the same size', async t => {
    const options = temporary(t)
    const { fake, store } = setup({ store: options })
    await store.append([opened(), message('before')], AT)
    const previous = fake.rows(TABLE).slice()
    await store.clear()
    await store.close()
    const next = setup({ fake, store: options }).store
    expect(await next.readFrom(0)).toEqual([])
    await next.append([opened(), message('after')], AT)
    await next.close()
    fake.rows(TABLE).splice(0, 2, ...previous)
    const restored = setup({ fake, store: options }).store
    await expect(restored.lastSeq()).rejects.toBeInstanceOf(EventLogIntegrityError)
    await restored.close()
  })

  it('recovers the committed head after interrupted writes or a reset that was refused', async t => {
    const options = temporary(t)
    const { fake, store } = setup({ store: options })
    const first = await store.append([opened()], AT)
    fake.failInserts(1)
    await expect(store.append([message()], AT)).rejects.toThrow()
    await store.close()
    let next = setup({ store: options, fake }).store
    expect(await next.readFrom(0)).toEqual(first)
    fake.failInserts(1, { landed: true })
    fake.failQueries(1)
    await expect(next.append([message()], AT)).rejects.toThrow()
    await next.close()
    next = setup({ store: options, fake }).store
    expect(await next.lastSeq()).toBe(2)
    fake.failCommands(1)
    await expect(next.clear()).rejects.toThrow()
    await next.close()
    next = setup({ store: options, fake }).store
    expect(await next.readFrom(0)).toHaveLength(2)
    await next.close()
  })
})

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type {
  Actor,
  BuildingId,
  CaseId,
  ContractorId,
  EventId,
  EventStore,
  IdGenerator,
  IsoTime,
  MediaId,
  MessageId,
  NewEvent,
  PlanId,
  ReservationId,
  StaffId,
  TicketId,
  UnitId,
} from '@core/contracts'
import { createMemoryEventStore, createSqliteEventStore } from './index'
import type { SqliteEventStore } from './index'
import { cleanupStack, makeTempDir, removeTempDir, scriptedIds, sequentialIds } from './test-support'

const T1 = asId<IsoTime>('2026-11-28T12:00:00.000Z')
const T2 = asId<IsoTime>('2026-11-28T12:00:01.500Z')
const T3 = asId<IsoTime>('2026-11-28T12:05:00.000Z')

const caseId = asId<CaseId>('case_1')
const reservationId = asId<ReservationId>('res_1')
const guest: Actor = { kind: 'guest', reservationId }

function message(text: string): NewEvent {
  return {
    actor: guest,
    payload: { type: 'guest.message_received', caseId, messageId: asId<MessageId>(`msg_${text}`), text, via: 'chat', mediaIds: [] },
  }
}

function messages(count: number, prefix = 'm'): NewEvent[] {
  return Array.from({ length: count }, (_, index) => message(`${prefix}${index + 1}`))
}

/** One event per kind of actor, with nesting, optional fields, every kind of fact value and awkward text. */
function variedEvents(): NewEvent[] {
  return [
    {
      actor: guest,
      payload: {
        type: 'case.opened',
        caseId,
        reservationId,
        unitId: asId<UnitId>('unit_1'),
        buildingId: asId<BuildingId>('bld_1'),
        channel: 'web',
        language: 'de',
      },
    },
    {
      actor: { kind: 'agent', component: 'perception' },
      causedBy: asId<EventId>('event_that_led_here'),
      payload: {
        type: 'facts.asserted',
        caseId,
        source: 'perception',
        assertions: [
          { key: 'tap.drips_after_closing', value: true, provenance: 'inferred', confidence: 0.87, at: T1 },
          { key: 'problem.nights_affected', value: 2, provenance: 'guest_confirmed', at: T1 },
          { key: 'rooms', value: ['bath', 'kitchen'], provenance: 'system', at: T1 },
          { key: 'boiler.model', value: null, provenance: 'system', at: T1 },
          { key: 'water.temperature', value: -3.25, provenance: 'inferred', confidence: 0, at: T1 },
          { key: 'case.problem', value: '', provenance: 'inferred', at: T1 },
        ],
        guestSummary: ['Der Wasserhahn im Bad tropft – auch nach dem Zudrehen.', 'Seit gestern 🚿 "laut" \\   \n\t'],
        tone: 'frustrated',
        wantsHuman: false,
        model: { provider: 'mock', model: 'perception-1' },
      },
    },
    {
      actor: { kind: 'agent', component: 'decision' },
      payload: {
        type: 'plan.proposed',
        caseId,
        planId: asId<PlanId>('plan_1'),
        version: 2,
        understanding: ['The tap in the bathroom keeps dripping.'],
        steps: [
          { id: 's1', label: 'A plumber comes', kind: 'dispatch', workRuleId: 'fix_tap', window: { from: T1, to: T3 } },
          { id: 's2', label: 'We keep you posted', kind: 'info' },
        ],
        asks: [{ id: 'a1', kind: 'choice', question: 'When are you at home?', options: [{ id: 'o1', label: 'Morning' }] }],
        basedOnFacts: ['tap.drips_after_closing'],
        findingMediaIds: [asId<MediaId>('media_1')],
      },
    },
    {
      actor: { kind: 'staff', staffId: asId<StaffId>('staff_1') },
      payload: { type: 'case.taken_over', caseId, staffId: asId<StaffId>('staff_1') },
    },
    {
      actor: { kind: 'contractor', contractorId: asId<ContractorId>('con_1') },
      payload: { type: 'ticket.accepted', ticketId: asId<TicketId>('ticket_1'), contractorId: asId<ContractorId>('con_1') },
    },
    {
      actor: { kind: 'system', component: 'http' },
      payload: { type: 'security.flagged', kind: 'rate_limited', detail: 'guest_message' },
    },
  ]
}

/** For batches that a correct caller could not even write down. */
function broken(payload: unknown, actor: unknown = guest): NewEvent {
  return { actor, payload } as unknown as NewEvent
}

const cleanups = cleanupStack()
afterEach(() => cleanups.runAll())

function tempDir(): string {
  const dir = makeTempDir()
  cleanups.push(() => removeTempDir(dir))
  return dir
}

function openSqlite(path: string, ids: IdGenerator): SqliteEventStore {
  const store = createSqliteEventStore({ path, ids })
  cleanups.push(() => void store.close())
  return store
}

const implementations: { name: string; open(ids: IdGenerator): EventStore }[] = [
  { name: 'memory', open: ids => createMemoryEventStore({ ids }) },
  { name: 'sqlite', open: ids => openSqlite(join(tempDir(), 'events.sqlite'), ids) },
]

describe.each(implementations)('$name event store', ({ open }) => {
  it('starts empty', async () => {
    const store = open(sequentialIds())
    expect(await store.lastSeq()).toBe(0)
    expect(await store.readFrom(0)).toEqual([])
  })

  it('numbers events from 1 without gaps across batches and stamps each batch with its time', async () => {
    const store = open(sequentialIds())
    const first = await store.append(messages(2, 'a'), T1)
    const second = await store.append(messages(3, 'b'), T2)
    const third = await store.append(messages(1, 'c'), T3)

    expect(first.map(event => event.seq)).toEqual([1, 2])
    expect(second.map(event => event.seq)).toEqual([3, 4, 5])
    expect(third.map(event => event.seq)).toEqual([6])
    expect([...first, ...second, ...third].map(event => event.at)).toEqual([T1, T1, T2, T2, T2, T3])
    expect(await store.lastSeq()).toBe(6)

    const all = await store.readFrom(0)
    expect(all.map(event => event.seq)).toEqual([1, 2, 3, 4, 5, 6])
    expect(all.map(event => (event.payload.type === 'guest.message_received' ? event.payload.text : ''))).toEqual([
      'a1',
      'a2',
      'b1',
      'b2',
      'b3',
      'c1',
    ])
  })

  it('takes the ids from the IdGenerator, in the order of the batch', async () => {
    const store = open(sequentialIds('x-'))
    const stored = await store.append(messages(3), T1)
    expect(stored.map(event => event.id)).toEqual(['x-event_1', 'x-event_2', 'x-event_3'])
  })

  it('returns the stored envelopes, the same ones a later read returns', async () => {
    const store = open(sequentialIds())
    const stored = await store.append(variedEvents(), T1)
    expect(await store.readFrom(0)).toStrictEqual(stored)
  })

  it('keeps actor, cause and payload unchanged', async () => {
    const store = open(sequentialIds())
    const events = variedEvents()
    await store.append(events, T2)
    const read = await store.readFrom(0)

    expect(read).toHaveLength(events.length)
    read.forEach((envelope, index) => {
      expect(envelope).toStrictEqual({
        id: `event_${index + 1}`,
        seq: index + 1,
        at: T2,
        actor: events[index].actor,
        ...(events[index].causedBy === undefined ? {} : { causedBy: events[index].causedBy }),
        payload: events[index].payload,
      })
    })
    expect(read[0]).not.toHaveProperty('causedBy')
    expect(read[1].causedBy).toBe('event_that_led_here')
  })

  it('stores an optional field that is undefined as absent, as a replay of the log would show it', async () => {
    const store = open(sequentialIds())
    const withUndefined: NewEvent = {
      actor: guest,
      causedBy: undefined,
      payload: { type: 'resolution.reported', caseId, worked: true, note: undefined },
    }
    const [stored] = await store.append([withUndefined], T1)
    const expected = { id: 'event_1', seq: 1, at: T1, actor: guest, payload: { type: 'resolution.reported', caseId, worked: true } }
    expect(stored).toStrictEqual(expected)
    expect(await store.readFrom(0)).toStrictEqual([expected])
  })

  it('returns an empty array for an empty batch and takes no id for it', async () => {
    const ids = sequentialIds()
    const store = open(ids)
    await store.append(messages(1), T1)
    expect(await store.append([], T2)).toEqual([])
    expect(await store.lastSeq()).toBe(1)
    expect(ids.issued()).toBe(1)
  })

  it.each([
    ['a BigInt', () => ({ type: 'resolution.reported', caseId, worked: true, note: 10n })],
    [
      'a circular reference',
      () => {
        const payload: Record<string, unknown> = { type: 'resolution.reported', caseId, worked: true }
        payload.self = payload
        return payload
      },
    ],
  ])('stores nothing of a batch in which one payload holds %s', async (_, unserialisable) => {
    const ids = sequentialIds()
    const store = open(ids)
    await store.append(messages(2, 'before'), T1)

    await expect(store.append([message('ok1'), broken(unserialisable()), message('ok2')], T2)).rejects.toThrow(TypeError)

    expect(await store.lastSeq()).toBe(2)
    expect((await store.readFrom(0)).map(event => event.seq)).toEqual([1, 2])
    expect(ids.issued()).toBe(2)

    const [next] = await store.append([message('after')], T3)
    expect(next.seq).toBe(3)
    expect((await store.readFrom(0)).map(event => event.seq)).toEqual([1, 2, 3])
  })

  it.each([
    ['a payload without a type', broken({ caseId })],
    ['a payload with an empty type', broken({ type: '' })],
    ['a payload that is a list', broken([{ type: 'case.resolved' }])],
    ['a missing payload', broken(undefined)],
    ['an actor without a kind', broken({ type: 'case.resolved', caseId, confirmedBy: 'guest' }, {})],
    ['a missing actor', broken({ type: 'case.resolved', caseId, confirmedBy: 'guest' }, null)],
    ['a cause that is not an id', { ...message('x'), causedBy: 7 } as unknown as NewEvent],
    ['something that is not an event', null as unknown as NewEvent],
  ])('stores nothing of a batch that contains %s', async (_, bad) => {
    const ids = sequentialIds()
    const store = open(ids)
    await expect(store.append([message('ok'), bad], T1)).rejects.toThrow(TypeError)
    expect(await store.lastSeq()).toBe(0)
    expect(await store.readFrom(0)).toEqual([])
    expect(ids.issued()).toBe(0)
  })

  it('rejects a call without a list of events or without a time', async () => {
    const store = open(sequentialIds())
    await expect(store.append(message('x') as unknown as NewEvent[], T1)).rejects.toThrow(TypeError)
    await expect(store.append([message('x')], '' as IsoTime)).rejects.toThrow(TypeError)
    await expect(store.append([message('x')], undefined as unknown as IsoTime)).rejects.toThrow(TypeError)
    expect(await store.lastSeq()).toBe(0)
  })

  it('does not put the content of a rejected event into the error message', async () => {
    const store = open(sequentialIds())
    const secretText = 'guest wrote this private sentence'
    const error: unknown = await store.append([broken({ type: 'x', text: secretText, big: 1n })], T1).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TypeError)
    expect(String(error)).toContain('event 1 of 1')
    expect(String(error)).not.toContain(secretText)
  })

  it('rolls the whole batch back when writing fails half way', async () => {
    const store = open(scriptedIds(['evt_a', 'evt_b', 'evt_b', 'evt_c']))
    await store.append([message('first')], T1)

    // The second event of this batch gets an id that the first one of the same batch already took.
    await expect(store.append([message('second'), message('third')], T2)).rejects.toThrow('event id evt_b already exists')

    expect(await store.lastSeq()).toBe(1)
    expect((await store.readFrom(0)).map(event => event.id)).toEqual(['evt_a'])
    const [next] = await store.append([message('fourth')], T3)
    expect(next).toMatchObject({ seq: 2, id: 'evt_c' })
  })

  it('rejects an id that is already in the log', async () => {
    const store = open(scriptedIds(['evt_a', 'evt_a']))
    await store.append([message('first')], T1)
    await expect(store.append([message('again')], T2)).rejects.toThrow('event id evt_a already exists')
    expect(await store.lastSeq()).toBe(1)
  })

  it('rejects an id that is not a non-empty string', async () => {
    const store = open(scriptedIds(['']))
    await expect(store.append([message('x')], T1)).rejects.toThrow(TypeError)
    expect(await store.lastSeq()).toBe(0)
  })

  it('reads in pages', async () => {
    const store = open(sequentialIds())
    await store.append(messages(7), T1)
    const seqs = async (afterSeq: number, limit?: number) => (await store.readFrom(afterSeq, limit)).map(event => event.seq)

    expect(await seqs(0, 3)).toEqual([1, 2, 3])
    expect(await seqs(3, 3)).toEqual([4, 5, 6])
    expect(await seqs(6, 3)).toEqual([7])
    expect(await seqs(7, 3)).toEqual([])
    expect(await seqs(4)).toEqual([5, 6, 7])
    expect(await seqs(0, 100)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(await seqs(100)).toEqual([])
  })

  it('pages through the whole log without loss or repetition', async () => {
    const store = open(sequentialIds())
    await store.append(messages(4), T1)
    await store.append(messages(5), T2)
    const collected: number[] = []
    for (;;) {
      const page = await store.readFrom(collected.length, 2)
      if (page.length === 0) break
      collected.push(...page.map(event => event.seq))
    }
    expect(collected).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it('gives unusual read arguments their natural meaning and rejects NaN', async () => {
    const store = open(sequentialIds())
    await store.append(messages(4), T1)
    const seqs = async (afterSeq: number, limit?: number) => (await store.readFrom(afterSeq, limit)).map(event => event.seq)

    expect(await seqs(-5, 2)).toEqual([1, 2])
    expect(await seqs(1.5)).toEqual([2, 3, 4])
    expect(await seqs(0, 0)).toEqual([])
    expect(await seqs(0, -1)).toEqual([])
    expect(await seqs(0, 2.9)).toEqual([1, 2])
    expect(await seqs(2, Number.POSITIVE_INFINITY)).toEqual([3, 4])
    expect(await seqs(Number.POSITIVE_INFINITY)).toEqual([])
    await expect(store.readFrom(Number.NaN)).rejects.toThrow(RangeError)
    await expect(store.readFrom(0, Number.NaN)).rejects.toThrow(RangeError)
  })

  it('clears everything and starts again at 1', async () => {
    const store = open(scriptedIds(['evt_a', 'evt_b', 'evt_a']))
    await store.append(messages(2), T1)
    await store.clear()

    expect(await store.lastSeq()).toBe(0)
    expect(await store.readFrom(0)).toEqual([])
    // Ids of removed events are free again: a reset demo may hand out the same ids as before.
    const [again] = await store.append([message('fresh')], T2)
    expect(again).toMatchObject({ seq: 1, id: 'evt_a', at: T2 })
    expect(await store.lastSeq()).toBe(1)
  })

  it('clears an empty log', async () => {
    const store = open(sequentialIds())
    await store.clear()
    expect(await store.lastSeq()).toBe(0)
  })

  it('cannot be changed through the objects it took or handed out', async () => {
    const store = open(sequentialIds())
    const event = message('original')
    const [stored] = await store.append([event], T1)

    if (event.payload.type === 'guest.message_received') event.payload.text = 'changed by the caller'
    if (stored.payload.type === 'guest.message_received') stored.payload.text = 'changed through the result'
    const [read] = await store.readFrom(0)
    if (read.payload.type === 'guest.message_received') read.payload.mediaIds.push(asId<MediaId>('media_injected'))

    expect((await store.readFrom(0))[0].payload).toStrictEqual(message('original').payload)
  })

  it('keeps the order of calls that were made without waiting for each other', async () => {
    const store = open(sequentialIds())
    const results = await Promise.all([
      store.append(messages(2, 'a'), T1),
      store.append(messages(1, 'b'), T2),
      store.append(messages(2, 'c'), T3),
    ])
    expect(results.map(batch => batch.map(event => event.seq))).toEqual([[1, 2], [3], [4, 5]])
    expect((await store.readFrom(0)).map(event => event.at)).toEqual([T1, T1, T2, T3, T3])
  })
})

describe('memory and sqlite event store', () => {
  it('answer the same calls with the same results', async () => {
    const run = async (store: EventStore) => {
      const appended = [
        await store.append(variedEvents(), T1),
        await store.append([], T2),
        await store.append(messages(3), T2),
        await store.append([broken({ type: 'x', n: 1n })], T3).catch((error: unknown) => String(error)),
        await store.append(messages(1, 'z'), T3),
      ]
      return { appended, page: await store.readFrom(4, 3), all: await store.readFrom(0), last: await store.lastSeq() }
    }
    const fromMemory = await run(implementations[0].open(sequentialIds()))
    const fromSqlite = await run(implementations[1].open(sequentialIds()))
    expect(fromSqlite).toStrictEqual(fromMemory)
    expect(fromSqlite.last).toBe(10)
  })
})

describe('sqlite event store', () => {
  const modeOf = (path: string): number => statSync(path).mode & 0o777
  const onPosix = process.platform !== 'win32'

  function rawQuery(path: string, sql: string): Record<string, unknown>[] {
    const db = new DatabaseSync(path)
    try {
      return db.prepare(sql).all().map(row => ({ ...row }))
    } finally {
      db.close()
    }
  }

  it('creates the table, the index on type and switches the file to WAL', async () => {
    const path = join(tempDir(), 'events.sqlite')
    const store = openSqlite(path, sequentialIds())
    await store.append([message('x')], T1)

    const columns = rawQuery(path, 'PRAGMA table_info(events)').map(column => [column.name, column.type, column.notnull, column.pk])
    expect(columns).toEqual([
      ['seq', 'INTEGER', 0, 1],
      ['id', 'TEXT', 1, 0],
      ['at', 'TEXT', 1, 0],
      ['type', 'TEXT', 1, 0],
      ['actor', 'TEXT', 1, 0],
      ['caused_by', 'TEXT', 0, 0],
      ['payload', 'TEXT', 1, 0],
    ])
    const indexes = rawQuery(path, 'PRAGMA index_list(events)')
    const indexedColumns = indexes.map(index => rawQuery(path, `PRAGMA index_info(${String(index.name)})`).map(column => column.name))
    expect(indexedColumns).toContainEqual(['type'])
    expect(indexes.find(index => index.unique === 1 && index.origin === 'u')).toBeDefined()
    expect(rawQuery(path, 'PRAGMA journal_mode')).toEqual([{ journal_mode: 'wal' }])
  })

  it('stores actor and payload as JSON text and the cause as a plain column', async () => {
    const path = join(tempDir(), 'events.sqlite')
    const store = openSqlite(path, sequentialIds())
    const events = variedEvents()
    await store.append(events, T1)

    const rows = rawQuery(path, 'SELECT seq, id, at, type, actor, caused_by, payload, typeof(seq) AS seq_type FROM events ORDER BY seq')
    expect(rows.map(row => row.seq)).toEqual([1, 2, 3, 4, 5, 6])
    expect(rows.map(row => row.seq_type)).toEqual(Array(6).fill('integer'))
    expect(rows.map(row => row.type)).toEqual(events.map(event => event.payload.type))
    expect(rows.map(row => row.caused_by)).toEqual([null, 'event_that_led_here', null, null, null, null])
    expect(rows.map(row => JSON.parse(String(row.payload)) as unknown)).toStrictEqual(events.map(event => event.payload))
    expect(rows.map(row => JSON.parse(String(row.actor)) as unknown)).toStrictEqual(events.map(event => event.actor))
    expect(rows.every(row => row.at === T1)).toBe(true)
  })

  it.runIf(onPosix)('creates missing parent directories with 0700 and the database files with 0600', async () => {
    const dir = tempDir()
    const path = join(dir, 'data', 'log', 'events.sqlite')
    const store = openSqlite(path, sequentialIds())
    await store.append([message('x')], T1)

    expect(modeOf(join(dir, 'data'))).toBe(0o700)
    expect(modeOf(join(dir, 'data', 'log'))).toBe(0o700)
    expect(modeOf(path)).toBe(0o600)
    expect(existsSync(`${path}-wal`)).toBe(true)
    expect(modeOf(`${path}-wal`)).toBe(0o600)
    expect(modeOf(`${path}-shm`)).toBe(0o600)
  })

  it.runIf(onPosix)('refuses shared SQLite directories and unsafe ancestors before creating the file', () => {
    const dir = join(tempDir(), 'shared')
    const child = join(dir, 'private')
    mkdirSync(child, { recursive: true, mode: 0o700 })
    for (const mode of [0o777, 0o1777]) {
      chmodSync(dir, mode)
      const path = join(dir, 'events.sqlite')
      expect(() => openSqlite(path, sequentialIds())).toThrow(/trusted directory/i)
      expect(existsSync(path)).toBe(false)
      if (mode === 0o777) expect(() => openSqlite(join(child, 'events.sqlite'), sequentialIds())).toThrow(/trusted directory/i)
    }
    const store = openSqlite(join(child, 'events.sqlite'), sequentialIds())
    return store.close()
  })

  it.runIf(onPosix)('tightens a database file that already exists and leaves an existing directory as it is', async () => {
    const dir = join(tempDir(), 'shared')
    mkdirSync(dir, { mode: 0o755 })
    chmodSync(dir, 0o755)
    const path = join(dir, 'events.sqlite')
    writeFileSync(path, '')
    chmodSync(path, 0o644)

    const store = openSqlite(path, sequentialIds())
    await store.append([message('x')], T1)

    expect(modeOf(path)).toBe(0o600)
    expect(modeOf(dir)).toBe(0o755)
  })

  it('continues without gaps after the database file was closed and opened again', async () => {
    const path = join(tempDir(), 'events.sqlite')
    const before = openSqlite(path, sequentialIds('run1-'))
    const firstRun = [...(await before.append(variedEvents(), T1)), ...(await before.append(messages(2), T2))]
    await before.close()

    const after = openSqlite(path, sequentialIds('run2-'))
    expect(await after.lastSeq()).toBe(8)
    expect(await after.readFrom(0)).toStrictEqual(firstRun)

    const secondRun = await after.append(messages(2, 'later'), T3)
    expect(secondRun.map(event => event.seq)).toEqual([9, 10])
    expect(secondRun.map(event => event.id)).toEqual(['run2-event_1', 'run2-event_2'])
    await after.close()

    const third = openSqlite(path, sequentialIds('run3-'))
    expect((await third.readFrom(0)).map(event => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(await third.readFrom(8)).toStrictEqual(secondRun)
  })

  it('keeps one gapless sequence even if two handles write to the same file', async () => {
    const path = join(tempDir(), 'events.sqlite')
    const one = openSqlite(path, sequentialIds('one-'))
    const two = openSqlite(path, sequentialIds('two-'))

    const seqs = [
      ...(await one.append(messages(2), T1)),
      ...(await two.append(messages(1), T2)),
      ...(await one.append(messages(1), T2)),
      ...(await two.append(messages(2), T3)),
    ].map(event => event.seq)

    expect(seqs).toEqual([1, 2, 3, 4, 5, 6])
    expect((await one.readFrom(0)).map(event => event.id)).toEqual([
      'one-event_1',
      'one-event_2',
      'two-event_1',
      'one-event_3',
      'two-event_2',
      'two-event_3',
    ])
    expect(await two.lastSeq()).toBe(6)
  })

  it('still rejects a duplicate id after reopening, and the batch with it', async () => {
    const path = join(tempDir(), 'events.sqlite')
    const before = openSqlite(path, scriptedIds(['evt_1', 'evt_2']))
    await before.append(messages(2), T1)
    await before.close()

    // A generator that starts counting again after a restart: must not overwrite or half-write anything.
    const after = openSqlite(path, scriptedIds(['evt_3', 'evt_1', 'evt_4']))
    await expect(after.append(messages(2), T2)).rejects.toThrow('event id evt_1 already exists')
    expect(await after.lastSeq()).toBe(2)
    expect((await after.append(messages(1), T3))[0]).toMatchObject({ seq: 3, id: 'evt_4' })
  })

  describe('clear', () => {
    const shortMarker = 'MARKER-7f3a9c51-guest-text'
    const longMarker = 'MARKER-c0de42aa-at-the-end-of-a-long-text'
    // Long enough to spill over into overflow pages, which are freed separately.
    const longText = `${'lorem ipsum '.repeat(2_000)}${longMarker}`
    const filesOf = (path: string): string[] => [path, `${path}-wal`, `${path}-shm`].filter(file => existsSync(file))
    const found = (path: string, marker: string): boolean => filesOf(path).some(file => readFileSync(file).includes(marker))

    it('leaves nothing of the old events in the database file, also after a restart', async () => {
      const path = join(tempDir(), 'events.sqlite')
      const before = openSqlite(path, sequentialIds())
      await before.append([message(shortMarker), message(longText), ...messages(50)], T1)
      await before.close()
      // Closing moved everything into the main file: that is where a reset has to remove it from.
      expect(filesOf(path)).toEqual([path])
      expect([found(path, shortMarker), found(path, longMarker)]).toEqual([true, true])

      const store = openSqlite(path, sequentialIds())
      expect(await store.lastSeq()).toBe(52)
      await store.clear()
      expect([found(path, shortMarker), found(path, longMarker)]).toEqual([false, false])
      await store.close()
      expect([found(path, shortMarker), found(path, longMarker)]).toEqual([false, false])

      const after = openSqlite(path, sequentialIds())
      expect(await after.lastSeq()).toBe(0)
      expect(await after.readFrom(0)).toEqual([])
      expect((await after.append(messages(1), T2))[0].seq).toBe(1)
    })

    it('leaves nothing of events that only reached the write-ahead log', async () => {
      const path = join(tempDir(), 'events.sqlite')
      const store = openSqlite(path, sequentialIds())
      await store.append([message(shortMarker), message(longText)], T1)
      expect(readFileSync(`${path}-wal`).includes(shortMarker)).toBe(true)

      await store.clear()

      expect([found(path, shortMarker), found(path, longMarker)]).toEqual([false, false])
      expect(await store.lastSeq()).toBe(0)
    })

    it('still clears while another handle is reading', async () => {
      const path = join(tempDir(), 'events.sqlite')
      const store = openSqlite(path, sequentialIds())
      await store.append(messages(3), T1)
      const reader = new DatabaseSync(path, { readOnly: true })
      cleanups.push(() => reader.close())
      reader.exec('BEGIN')
      expect(reader.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 3 })

      await store.clear()

      expect(await store.lastSeq()).toBe(0)
      expect((await store.append(messages(1), T2))[0].seq).toBe(1)
      reader.exec('COMMIT')
    })
  })

  it('reports a damaged row instead of folding it, without quoting it', async () => {
    const path = join(tempDir(), 'events.sqlite')
    const store = openSqlite(path, sequentialIds())
    await store.append(messages(2), T1)

    const db = new DatabaseSync(path)
    db.prepare('UPDATE events SET payload = ? WHERE seq = 2').run('{"type":"guest.message_received", private words')
    db.close()

    const error: unknown = await store.readFrom(0).catch((e: unknown) => e)
    expect(String(error)).toContain('event 2 in the log is damaged')
    expect(String(error)).not.toContain('private words')
    expect((await store.readFrom(0, 1)).map(event => event.seq)).toEqual([1])
  })

  it('reports a row whose type column disagrees with its payload', async () => {
    const path = join(tempDir(), 'events.sqlite')
    const store = openSqlite(path, sequentialIds())
    await store.append(messages(1), T1)

    const db = new DatabaseSync(path)
    db.prepare('UPDATE events SET type = ? WHERE seq = 1').run('case.resolved')
    db.close()

    await expect(store.readFrom(0)).rejects.toThrow('event 1 in the log is damaged')
  })

  it('can be closed more than once and rejects every call afterwards', async () => {
    const store = openSqlite(join(tempDir(), 'events.sqlite'), sequentialIds())
    await store.append(messages(1), T1)
    await store.close()
    await store.close()

    await expect(store.append(messages(1), T2)).rejects.toThrow()
    await expect(store.readFrom(0)).rejects.toThrow()
    await expect(store.lastSeq()).rejects.toThrow()
    await expect(store.clear()).rejects.toThrow()
  })

  it.each(['', '-wal', '-shm', '-journal'])('refuses a linked database file (%s) and preserves its target permissions', suffix => {
    const dir = tempDir()
    const target = join(dir, 'unrelated')
    const path = join(dir, 'events.sqlite')
    writeFileSync(target, 'untouched')
    chmodSync(target, 0o640)
    symlinkSync(target, path + suffix)
    expect(() => createSqliteEventStore({ path, ids: sequentialIds() })).toThrow()
    expect(statSync(target).mode & 0o777).toBe(0o640)
    expect(readFileSync(target, 'utf8')).toBe('untouched')
  })

  it('fails at creation, not at the first append, if the path cannot hold a database', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'not-a-directory'), 'x')
    expect(() => createSqliteEventStore({ path: join(dir, 'not-a-directory', 'events.sqlite'), ids: sequentialIds() })).toThrow()
    expect(() => createSqliteEventStore({ path: dir, ids: sequentialIds() })).toThrow()
  })

  it('also runs on an in-memory database', async () => {
    const store = openSqlite(':memory:', sequentialIds())
    await store.append(messages(2), T1)
    await store.clear()
    expect((await store.append(messages(1), T2))[0].seq).toBe(1)
    expect(existsSync(':memory:')).toBe(false)
  })
})

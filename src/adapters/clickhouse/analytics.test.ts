import { describe, expect, it } from 'vitest'
import type { Analytics, ClickHouseConfig, IsoTime, ModuleManifest, TimeWindow } from '@core/contracts'
import { createClickHouseAnalytics } from './analytics'
import * as adapter from './index'
import { similarCasesQuery } from './precedents'
import { REPORT_NAMES, reportSelect } from './reports'
import type { ReportName } from './reports'
import { createFakeClickHouse, createRecordingLogger, serverError } from './testing'

const CONFIG: ClickHouseConfig = { url: 'http://clickhouse.invalid:8123', username: 'default', password: '', database: 'arbio' }
const RANGE: TimeWindow = { from: '2026-11-01T00:00:00.000Z' as IsoTime, to: '2026-12-01T00:00:00.000Z' as IsoTime }
const RANGE_PARAMS = { from_ms: Date.UTC(2026, 10, 1), to_ms: Date.UTC(2026, 11, 1) }

/** What identifies each report's statement, so that the fake can answer the right one. */
const MARKER: Record<ReportName, string> = {
  contractorPunctuality: 'AS on_time_share',
  coverageGaps: 'AS unaccepted_share',
  repeatReports: 'AS case_building',
  questionRate: 'AS questions_per_100_cases',
  resolutionTimes: 'AS autonomous_share',
}

function setup(answers: Partial<Record<ReportName, unknown[]>> = {}) {
  const fake = createFakeClickHouse()
  const log = createRecordingLogger()
  fake.respond(query => {
    for (const report of REPORT_NAMES) if (query.includes(MARKER[report])) return answers[report] ?? []
    return undefined
  })
  const analytics = createClickHouseAnalytics(CONFIG, { logger: log.logger }, { client: fake.client })
  return { fake, log, analytics }
}

const RUN: Record<ReportName, (analytics: Analytics, range: TimeWindow) => Promise<unknown[]>> = {
  contractorPunctuality: (analytics, range) => analytics.contractorPunctuality(range),
  coverageGaps: (analytics, range) => analytics.coverageGaps(range),
  repeatReports: (analytics, range) => analytics.repeatReports(range),
  questionRate: (analytics, range) => analytics.questionRate(range),
  resolutionTimes: (analytics, range) => analytics.resolutionTimes(range),
}

describe('ClickHouse analytics: what is sent', () => {
  it.each(REPORT_NAMES)('%s runs its statement over analytics_events with the range as bound parameters', async report => {
    const { analytics, fake } = setup()
    expect(await RUN[report](analytics, RANGE)).toEqual([])
    expect(fake.queries).toHaveLength(1)
    const sent = fake.queries[0]
    expect(sent?.query).toBe(reportSelect(report, 'arbio', { bounded: true }))
    expect(sent?.query).toContain(MARKER[report])
    expect(sent?.query).toContain('FROM `arbio`.`analytics_events`')
    expect(sent?.query).toContain("`at` >= fromUnixTimestamp64Milli({from_ms:Int64}, 'UTC')")
    expect(sent?.query).toContain("`at` < fromUnixTimestamp64Milli({to_ms:Int64}, 'UTC')")
    expect(sent?.params).toEqual(RANGE_PARAMS)
    // No settings: the reports also have to work for a read-only user, who may not change any.
    expect(sent?.settings).toBeUndefined()
  })

  it.each(REPORT_NAMES)('%s keeps every value out of the statement text', async report => {
    const { analytics, fake } = setup()
    await RUN[report](analytics, RANGE)
    const text = fake.queries[0]?.query ?? ''
    for (const value of ['2026', String(RANGE_PARAMS.from_ms), String(RANGE_PARAMS.to_ms)]) expect(text).not.toContain(value)
    expect([...text.matchAll(/\{(\w+):/g)].map(match => match[1]).sort()).toEqual(['from_ms', 'to_ms'])
    expect(text).not.toContain(';')
  })

  it('reads a range given with an offset as the same instants', async () => {
    const { analytics, fake } = setup()
    await analytics.questionRate({ from: '2026-11-01T01:00:00.000+01:00' as IsoTime, to: '2026-12-01T01:00:00+01:00' as IsoTime })
    expect(fake.queries[0]?.params).toEqual(RANGE_PARAMS)
  })

  it('answers an empty or reversed range without asking the server', async () => {
    const { analytics, fake } = setup()
    expect(await analytics.resolutionTimes({ from: RANGE.to, to: RANGE.from })).toEqual([])
    expect(await analytics.coverageGaps({ from: RANGE.from, to: RANGE.from })).toEqual([])
    expect(fake.queries).toHaveLength(0)
  })

  it('rejects a range that is not a pair of times', async () => {
    const { analytics, fake } = setup()
    await expect(analytics.repeatReports({ from: 'last week' as IsoTime, to: RANGE.to })).rejects.toThrow(RangeError)
    const missing: unknown = { from: RANGE.from }
    await expect(analytics.repeatReports(missing as TimeWindow)).rejects.toThrow(RangeError)
    expect(fake.queries).toHaveLength(0)
  })
})

describe('ClickHouse analytics: how answers are read', () => {
  it('maps contractor punctuality, reading 64-bit counts as numbers and missing values as 0', async () => {
    const { analytics } = setup({
      contractorPunctuality: [
        { contractor_key: 'c_77ab', jobs: '12', median_minutes_to_accept: 14.5, on_time_share: 0.75, reopened_share: 0.25 },
        { contractor_key: 'c_01ff', jobs: 3, median_minutes_to_accept: null, on_time_share: null, reopened_share: 0 },
        { contractor_key: 'c_02aa', jobs: '1', median_minutes_to_accept: 'nan', on_time_share: 'nan', reopened_share: '0' },
      ],
    })
    expect(await analytics.contractorPunctuality(RANGE)).toEqual([
      { contractorKey: 'c_77ab', jobs: 12, medianMinutesToAccept: 14.5, onTimeShare: 0.75, reopenedShare: 0.25 },
      { contractorKey: 'c_01ff', jobs: 3, medianMinutesToAccept: 0, onTimeShare: 0, reopenedShare: 0 },
      { contractorKey: 'c_02aa', jobs: 1, medianMinutesToAccept: 0, onTimeShare: 0, reopenedShare: 0 },
    ])
  })

  it('maps coverage gaps with Sunday as weekday 0', async () => {
    const { analytics } = setup({
      coverageGaps: [
        { team: 'maintenance', weekday: 0, hour_of_day: 22, jobs: '4', median_minutes_to_accept: 95, unaccepted_share: 0.5 },
        { team: 'cleaning', weekday: 6, hour_of_day: 0, jobs: '1', median_minutes_to_accept: null, unaccepted_share: 1 },
      ],
    })
    expect(await analytics.coverageGaps(RANGE)).toEqual([
      { team: 'maintenance', weekday: 0, hour: 22, jobs: 4, medianMinutesToAccept: 95, unacceptedShare: 0.5 },
      { team: 'cleaning', weekday: 6, hour: 0, jobs: 1, medianMinutesToAccept: 0, unacceptedShare: 1 },
    ])
  })

  it('maps repeat reports', async () => {
    const { analytics } = setup({
      repeatReports: [{ building_id: 'building_3', unit_id: 'unit_12', category: 'tap', cases: '3', reopened: '1' }],
    })
    expect(await analytics.repeatReports(RANGE)).toEqual([{ buildingId: 'building_3', unitId: 'unit_12', category: 'tap', cases: 3, reopened: 1 }])
  })

  it('maps the question rate per week', async () => {
    const { analytics } = setup({
      questionRate: [
        { week_start: '2026-11-02', cases: '40', questions: '6', questions_per_100_cases: 15 },
        { week_start: '2026-11-09', cases: '0', questions: '2', questions_per_100_cases: 0 },
      ],
    })
    expect(await analytics.questionRate(RANGE)).toEqual([
      { weekStart: '2026-11-02', cases: 40, questions: 6, questionsPer100Cases: 15 },
      { weekStart: '2026-11-09', cases: 0, questions: 2, questionsPer100Cases: 0 },
    ])
  })

  it('maps resolution times', async () => {
    const { analytics } = setup({
      resolutionTimes: [
        { category: 'tap', cases: '7', median_minutes_to_resolve: 182.5, autonomous_share: 0.8571428571428571 },
        { category: 'unclassified', cases: 1, median_minutes_to_resolve: null, autonomous_share: null },
      ],
    })
    expect(await analytics.resolutionTimes(RANGE)).toEqual([
      { category: 'tap', cases: 7, medianMinutesToResolve: 182.5, autonomousShare: 0.8571428571428571 },
      { category: 'unclassified', cases: 1, medianMinutesToResolve: 0, autonomousShare: 0 },
    ])
  })

  it('keeps shares between 0 and 1 and durations at 0 or above', async () => {
    const { analytics } = setup({
      contractorPunctuality: [{ contractor_key: 'c_1', jobs: 2, median_minutes_to_accept: -3, on_time_share: 1.0000000002, reopened_share: -0.1 }],
    })
    expect(await analytics.contractorPunctuality(RANGE)).toEqual([
      { contractorKey: 'c_1', jobs: 2, medianMinutesToAccept: 0, onTimeShare: 1, reopenedShare: 0 },
    ])
  })

  it('knows every team of the contract, including guest experience and central operations', async () => {
    const teams = ['maintenance', 'cleaning', 'local_ops', 'guest_comms', 'guest_experience', 'central_ops', 'finance']
    const { analytics, log } = setup({
      coverageGaps: teams.map(team => ({ team, weekday: 2, hour_of_day: 3, jobs: 1, median_minutes_to_accept: 4, unaccepted_share: 0 })),
    })
    expect((await analytics.coverageGaps(RANGE)).map(row => row.team)).toEqual(teams)
    expect(log.entries).toEqual([])
  })

  it('says that a Cloud service may be idling when the server cannot be reached', async () => {
    const { analytics, fake, log } = setup()
    fake.failQueries(1)
    await expect(analytics.questionRate(RANGE)).rejects.toThrow(/questionRate failed: the server could not be reached.*idling/)
    expect(log.entries[0]?.fields).toMatchObject({ report: 'questionRate', errorCode: 'ECONNREFUSED', unreachable: true })
  })

  it('leaves out rows that do not fit the report and says how many', async () => {
    const { analytics, log } = setup({
      coverageGaps: [
        { team: 'maintenance', weekday: 1, hour_of_day: 9, jobs: 2, median_minutes_to_accept: 10, unaccepted_share: 0 },
        { team: 'gardening', weekday: 1, hour_of_day: 9, jobs: 2, median_minutes_to_accept: 10, unaccepted_share: 0 },
        { team: 'toString', weekday: 1, hour_of_day: 9, jobs: 2, median_minutes_to_accept: 10, unaccepted_share: 0 },
        { team: 'cleaning', weekday: 7, hour_of_day: 9, jobs: 2, median_minutes_to_accept: 10, unaccepted_share: 0 },
        { team: 'cleaning', weekday: 1, hour_of_day: 24, jobs: 2, median_minutes_to_accept: 10, unaccepted_share: 0 },
        { team: 'cleaning', weekday: 1, hour_of_day: 9, jobs: -2, median_minutes_to_accept: 10, unaccepted_share: 0 },
        { team: 'cleaning', weekday: 1, hour_of_day: 9, jobs: '2.5', median_minutes_to_accept: 10, unaccepted_share: 0 },
        { team: 'cleaning', weekday: 1, hour_of_day: 9 },
        'not a row',
        null,
      ],
    })
    expect(await analytics.coverageGaps(RANGE)).toEqual([
      { team: 'maintenance', weekday: 1, hour: 9, jobs: 2, medianMinutesToAccept: 10, unacceptedShare: 0 },
    ])
    expect(log.entries).toEqual([
      { level: 'warn', message: 'clickhouse analytics: rows left out because they do not fit the report', fields: { report: 'coverageGaps', skipped: 9 } },
    ])
  })

  it('leaves out rows with a missing key or a malformed week', async () => {
    const { analytics } = setup({
      contractorPunctuality: [{ contractor_key: '', jobs: 1, median_minutes_to_accept: 1, on_time_share: 1, reopened_share: 0 }],
      questionRate: [{ week_start: '2026-11-02 00:00:00', cases: 1, questions: 1, questions_per_100_cases: 100 }],
    })
    expect(await analytics.contractorPunctuality(RANGE)).toEqual([])
    expect(await analytics.questionRate(RANGE)).toEqual([])
  })

  it('passes a failing query on to the caller and logs its code, not its text', async () => {
    const { analytics, fake, log } = setup()
    fake.failQueries(1, serverError('UNKNOWN_FUNCTION', '46'))
    await expect(analytics.resolutionTimes(RANGE)).rejects.toThrow('ClickHouse analytics: resolutionTimes failed')
    expect(log.entries).toEqual([
      {
        level: 'error',
        message: 'clickhouse analytics: query failed',
        fields: { report: 'resolutionTimes', errorName: 'ClickHouseError', errorCode: 'UNKNOWN_FUNCTION', unreachable: false },
      },
    ])
    expect(log.text()).not.toContain('secret_text')
    expect(await analytics.resolutionTimes(RANGE)).toEqual([])
  })

  it('rejects an answer that is not a list of rows', async () => {
    const fake = createFakeClickHouse()
    const client = { ...fake.client, query: async () => ({ json: async () => ({ data: [] }) }) }
    const analytics = createClickHouseAnalytics(CONFIG, { logger: createRecordingLogger().logger }, { client })
    await expect(analytics.questionRate(RANGE)).rejects.toThrow('ClickHouse analytics: questionRate failed')
  })

  it('leaves a client it was given open and closes one it created itself', async () => {
    const { analytics, fake } = setup()
    await analytics.close()
    expect(fake.closeCalls()).toBe(0)
    const own = createClickHouseAnalytics(CONFIG, { logger: createRecordingLogger().logger })
    await expect(own.close()).resolves.toBeUndefined()
    expect(() => createClickHouseAnalytics({ ...CONFIG, database: 'no-dash' }, { logger: createRecordingLogger().logger })).toThrow(/database name/)
  })
})

describe('similar cases (prepared extension)', () => {
  it('binds every value and interpolates only the database', () => {
    const prepared = similarCasesQuery('arbio', { category: "tap'; DROP TABLE x; --", unitId: 'unit_12', buildingId: 'building_3', excludeCaseId: 'case_9', limit: 5 })
    expect(prepared.query_params).toEqual({
      category: "tap'; DROP TABLE x; --",
      unit_id: 'unit_12',
      building_id: 'building_3',
      exclude_case_id: 'case_9',
      limit: 5,
    })
    expect(prepared.query).toContain('FROM `arbio`.`analytics_events`')
    for (const value of ['DROP', 'unit_12', 'building_3', 'case_9']) expect(prepared.query).not.toContain(value)
    expect([...new Set([...prepared.query.matchAll(/\{(\w+):/g)].map(match => match[1]))].sort()).toEqual(Object.keys(prepared.query_params).sort())
    expect(prepared.query).toContain('LIMIT {limit:UInt32}')
  })

  it('defaults and clamps the limit and tolerates missing places', () => {
    expect(similarCasesQuery('arbio', { category: 'tap' }).query_params).toEqual({ category: 'tap', unit_id: '', building_id: '', exclude_case_id: '', limit: 10 })
    expect(similarCasesQuery('arbio', { category: 'tap', limit: 5000 }).query_params.limit).toBe(100)
    expect(similarCasesQuery('arbio', { category: 'tap', limit: 0 }).query_params.limit).toBe(1)
    expect(similarCasesQuery('arbio', { category: 'tap', limit: 2.5 }).query_params.limit).toBe(10)
    expect(() => similarCasesQuery('a b', { category: 'tap' })).toThrow(/database name/)
  })
})

describe('module manifest', () => {
  it('exports the four names of the contract with compatible signatures', () => {
    const manifest: ModuleManifest['@adapters/clickhouse'] = adapter
    expect(Object.keys(manifest)).toEqual(expect.arrayContaining(['createClickHouseSink', 'createClickHouseAnalytics', 'createClickHouseEventStore', 'clickHouseSchema']))
    expect(adapter.ANALYTICS_LABEL_KEYS).toEqual(['outcome', 'reason', 'status', 'model'])
    expect(adapter.ANALYTICS_NUMBER_KEYS).toEqual(['minutes_to_accept', 'minutes_to_resolve', 'on_time', 'reopened', 'autonomous', 'amount_minor', 'confidence'])
  })
})

describe('ClickHouse analytics: second review', () => {
  it('places coverage slots in the local time of Berlin and Vienna, not in UTC', () => {
    const sql = reportSelect('coverageGaps', 'arbio', { bounded: true })
    expect(sql).toContain("toDayOfWeek(toTimeZone(job_dispatched_at, 'Europe/Berlin'), 2) AS weekday")
    expect(sql).toContain("toHour(toTimeZone(job_dispatched_at, 'Europe/Berlin')) AS hour_of_day")
  })

  it('starts question-rate weeks on Monday in local time', () => {
    const sql = reportSelect('questionRate', 'arbio', { bounded: true })
    expect(sql).toContain("toString(toMonday(toTimeZone(`at`, 'Europe/Berlin'))) AS week_start")
  })
})

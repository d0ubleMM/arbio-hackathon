import { describe, expect, it } from 'vitest'
import type { AnalyticsEvent, IsoTime } from '@core/contracts'
import { assertDatabaseName, qualify } from './client'
import { REPORT_NAMES, REPORT_VIEWS, reportSelect } from './reports'
import { toAnalyticsRow } from './rows'
import { clickHouseSchema } from './schema'

const firstLine = (statement: string): string => statement.split('\n')[0] ?? ''

/** Column name -> type, read from the lines between the parentheses of a CREATE TABLE statement. */
function columnsOf(statement: string): Record<string, string> {
  const columns: Record<string, string> = {}
  for (const line of statement.split('\n')) {
    const match = /^\s+`(\w+)` (.+?),?$/.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) columns[match[1]] = match[2]
  }
  return columns
}

const ANALYTICS_COLUMNS = [
  'event_id',
  'seq',
  'at',
  'type',
  'actor_kind',
  'case_id',
  'ticket_id',
  'question_id',
  'unit_id',
  'building_id',
  'reservation_key',
  'contractor_key',
  'staff_key',
  'category',
  'team',
  'scope_level',
  'priority',
  'labels',
  'numbers',
]

/** Every function and type constructor the statements may call. Each one was checked against the ClickHouse reference. */
const KNOWN_CALLS = new Set([
  'count',
  'countIf',
  'avg',
  'avgIf',
  'max',
  'minIf',
  'argMaxIf',
  'argMinIf',
  'uniqExactIf',
  'quantileExactInclusiveIf',
  'mapContains',
  'toDayOfWeek',
  'toHour',
  'toMonday',
  'toTimeZone',
  'toString',
  'if',
  'round',
  'fromUnixTimestamp64Milli',
  'DateTime64',
  'LowCardinality',
  'Map',
])

function callsIn(statement: string): string[] {
  return [...statement.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\(/g)].map(match => match[1] ?? '').filter(name => !['IN', 'AND', 'OR'].includes(name))
}

function isBalanced(statement: string): boolean {
  let depth = 0
  let inString = false
  for (const char of statement) {
    if (char === "'") inString = !inString
    if (inString) continue
    if (char === '(') depth += 1
    if (char === ')') depth -= 1
    if (depth < 0) return false
  }
  return depth === 0 && !inString
}

/** The subquery between "FROM\n(" and its closing parenthesis, or undefined for a single-level statement. */
function innerQuery(statement: string): string | undefined {
  const start = statement.indexOf('FROM\n(')
  const end = statement.lastIndexOf('\n)')
  return start >= 0 && end > start ? statement.slice(start + 'FROM\n('.length, end) : undefined
}

const aliasesIn = (sql: string): string[] => [...sql.matchAll(/\bAS (\w+)/g)].map(match => match[1] ?? '')

describe('clickHouseSchema', () => {
  const statements = clickHouseSchema('arbio')

  it('creates the database, the two tables and the five report views, in that order', () => {
    expect(statements.map(firstLine)).toEqual([
      'CREATE DATABASE IF NOT EXISTS `arbio`',
      'CREATE TABLE IF NOT EXISTS `arbio`.`events`',
      'CREATE TABLE IF NOT EXISTS `arbio`.`analytics_events`',
      'CREATE OR REPLACE VIEW `arbio`.`report_contractor_punctuality` AS',
      'CREATE OR REPLACE VIEW `arbio`.`report_coverage_gaps` AS',
      'CREATE OR REPLACE VIEW `arbio`.`report_repeat_reports` AS',
      'CREATE OR REPLACE VIEW `arbio`.`report_question_rate` AS',
      'CREATE OR REPLACE VIEW `arbio`.`report_resolution_times` AS',
    ])
  })

  it('defines events as the log: clear type, time and actor kind, an opaque payload, sorted by seq', () => {
    const events = statements[1] ?? ''
    expect(columnsOf(events)).toEqual({
      seq: 'UInt64',
      id: 'String',
      at: "DateTime64(3, 'UTC')",
      type: 'LowCardinality(String)',
      actor_kind: 'LowCardinality(String)',
      caused_by: 'String',
      payload_enc: 'String',
    })
    expect(events).toMatch(/\)\nENGINE = MergeTree\nORDER BY `seq`$/)
  })

  it('defines analytics_events with a typed column per scalar field and two maps, sorted by type and time', () => {
    const analytics = statements[2] ?? ''
    const columns = columnsOf(analytics)
    expect(Object.keys(columns)).toEqual(ANALYTICS_COLUMNS)
    expect(columns).toMatchObject({
      event_id: 'String',
      seq: 'UInt64',
      at: "DateTime64(3, 'UTC')",
      type: 'LowCardinality(String)',
      actor_kind: 'LowCardinality(String)',
      case_id: 'String',
      contractor_key: 'String',
      category: 'LowCardinality(String)',
      team: 'LowCardinality(String)',
      scope_level: 'LowCardinality(String)',
      priority: 'LowCardinality(String)',
      labels: 'Map(LowCardinality(String), String)',
      numbers: 'Map(LowCardinality(String), Float64)',
    })
    expect(analytics).toMatch(/\)\nENGINE = MergeTree\nORDER BY \(`type`, `at`\)$/)
  })

  it('has exactly the columns that the sink writes for a fully populated event', () => {
    const event: AnalyticsEvent = {
      eventId: 'event_1',
      seq: 1,
      at: '2026-11-28T13:05:00.000Z' as IsoTime,
      type: 'ticket.accepted',
      actorKind: 'contractor',
      caseId: 'case_1',
      ticketId: 'ticket_1',
      questionId: 'question_1',
      unitId: 'unit_1',
      buildingId: 'building_1',
      reservationKey: 'r_ab12',
      contractorKey: 'c_cd34',
      staffKey: 's_ef56',
      category: 'tap',
      team: 'maintenance',
      scopeLevel: 'unit',
      priority: 'normal',
      labels: { outcome: 'done' },
      numbers: { minutes_to_accept: 12 },
    }
    expect(Object.keys(toAnalyticsRow(event)?.row ?? {})).toEqual(ANALYTICS_COLUMNS)
  })

  it('stores each report as a plain view over analytics_events without parameters', () => {
    const views = statements.slice(3)
    expect(views).toHaveLength(REPORT_NAMES.length)
    REPORT_NAMES.forEach((report, index) => {
      const view = views[index] ?? ''
      expect(firstLine(view)).toBe(`CREATE OR REPLACE VIEW ${qualify('arbio', REPORT_VIEWS[report])} AS`)
      expect(view).toContain('FROM `arbio`.`analytics_events`')
      expect(view).not.toContain('{')
      expect(view).not.toMatch(/MATERIALIZED/)
    })
  })

  it('keeps the view and the bounded report identical apart from the range condition', () => {
    const range = "`at` >= fromUnixTimestamp64Milli({from_ms:Int64}, 'UTC') AND `at` < fromUnixTimestamp64Milli({to_ms:Int64}, 'UTC') AND "
    for (const report of REPORT_NAMES) {
      const bounded = reportSelect(report, 'arbio', { bounded: true })
      expect(bounded.split(range)).toHaveLength(2)
      expect(bounded.replace(range, '')).toBe(reportSelect(report, 'arbio', { bounded: false }))
    }
  })

  it('interpolates nothing but the database name', () => {
    const other = clickHouseSchema('guest_ops_2')
    expect(other.map(statement => statement.replaceAll('`guest_ops_2`', '`arbio`'))).toEqual(statements)
    for (const statement of other) expect(statement).toContain('`guest_ops_2`')
  })

  it('emits single statements that are syntactically closed', () => {
    for (const statement of statements) {
      expect(statement).not.toContain(';')
      expect(statement.startsWith('CREATE ')).toBe(true)
      expect(isBalanced(statement)).toBe(true)
    }
  })

  it('calls only functions that were checked against the ClickHouse reference', () => {
    for (const statement of statements) {
      for (const name of callsIn(statement)) expect(KNOWN_CALLS.has(name), `${name} in ${firstLine(statement)}`).toBe(true)
    }
  })

  it('never names an alias like a column that is visible in the same query', () => {
    for (const report of REPORT_NAMES) {
      const sql = reportSelect(report, 'arbio', { bounded: true })
      const inner = innerQuery(sql)
      if (inner === undefined) {
        expect(aliasesIn(sql).filter(alias => ANALYTICS_COLUMNS.includes(alias)), report).toEqual([])
        continue
      }
      const innerAliases = aliasesIn(inner)
      expect(innerAliases.filter(alias => ANALYTICS_COLUMNS.includes(alias)), report).toEqual([])
      const outerAliases = aliasesIn(sql.replace(inner, ''))
      const visibleOutside = [...innerAliases, 'ticket_id', 'case_id']
      expect(outerAliases.filter(alias => visibleOutside.includes(alias)), report).toEqual([])
    }
  })

  it('quotes at and type wherever they are used as columns', () => {
    for (const statement of statements.slice(3)) {
      expect(statement).not.toMatch(/[^`_a-z]at[^`_a-z(]/)
      expect(statement).not.toMatch(/[^`_a-z]type[^`_a-z(]/)
    }
  })
})

describe('database name', () => {
  it.each(['arbio', '_x1', 'Default_2', 'a', 'a'.repeat(63)])('accepts %s', name => {
    expect(assertDatabaseName(name)).toBe(name)
    expect(clickHouseSchema(name)).toHaveLength(8)
  })

  it.each([
    '',
    ' ',
    'a-b',
    'a b',
    'a.b',
    '1abc',
    'a`b',
    "a'b",
    'a"b',
    'a;DROP TABLE events',
    'arbio`; DROP DATABASE default; --',
    'a\nb',
    'ärbio',
    'a'.repeat(64),
  ])('rejects %j', name => {
    expect(() => clickHouseSchema(name)).toThrow(/Invalid ClickHouse database name/)
    expect(() => qualify(name, 'events')).toThrow(/Invalid ClickHouse database name/)
  })

  it('rejects values that are not strings and does not echo long input', () => {
    const notAString: unknown = { toString: () => 'arbio' }
    expect(() => clickHouseSchema(notAString as string)).toThrow(/Invalid ClickHouse database name/)
    const long = `x-${'y'.repeat(500)}`
    expect(() => clickHouseSchema(long)).toThrow()
    try {
      clickHouseSchema(long)
    } catch (error) {
      expect(String(error).length).toBeLessThan(250)
    }
  })
})

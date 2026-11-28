import type {
  Analytics,
  AnalyticsEvent,
  ContractorPunctualityRow,
  CoverageGapRow,
  MemoryEventSink,
  QuestionRateRow,
  RepeatReportRow,
  ResolutionTimeRow,
  Team,
  TimeWindow,
} from '@core/contracts'

/**
 * The analytics store in memory. The five reports follow the same convention as the ClickHouse reports
 * (src/adapters/clickhouse/analytics.ts): half-open ranges on the row time, UTC slots, rows of one ticket
 * or case folded into one entity first, rows delivered twice counted once, and 0 where nothing was measured.
 */

export const LABEL_KEYS = ['outcome', 'reason', 'status', 'model'] as const
export const NUMBER_KEYS = ['minutes_to_accept', 'minutes_to_resolve', 'on_time', 'reopened', 'autonomous', 'amount_minor', 'confidence'] as const
type NumberKey = (typeof NUMBER_KEYS)[number]

function copyRow(row: AnalyticsEvent): AnalyticsEvent {
  return { ...row, labels: { ...row.labels }, numbers: { ...row.numbers } }
}

export function createMemorySink(): MemoryEventSink {
  const stored: AnalyticsEvent[] = []
  const seen = new Set<string>()
  return {
    async write(events) {
      for (const event of events) {
        // Delivery is at least once: a row that arrives twice is stored once.
        if (seen.has(event.eventId)) continue
        seen.add(event.eventId)
        stored.push(copyRow(event))
      }
    },
    async clear() {
      stored.length = 0
      seen.clear()
      return true
    },
    async flush() {},
    async close() {},
    rows() {
      return stored.map(copyRow)
    },
  }
}

// ---------------------------------------------------------------------------------------------------
// Folding helpers
// ---------------------------------------------------------------------------------------------------

function inRange(rows: AnalyticsEvent[], range: TimeWindow): AnalyticsEvent[] {
  const from = Date.parse(range.from)
  const to = Date.parse(range.to)
  return rows.filter(row => {
    const at = Date.parse(row.at)
    return at >= from && at < to
  })
}

function groupBy(rows: AnalyticsEvent[], keyOf: (row: AnalyticsEvent) => string | undefined): Map<string, AnalyticsEvent[]> {
  const groups = new Map<string, AnalyticsEvent[]>()
  for (const row of rows) {
    const key = keyOf(row)
    if (key === undefined || key === '') continue
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [row])
    else group.push(row)
  }
  for (const group of groups.values()) group.sort((a, b) => a.seq - b.seq)
  return groups
}

/** The value on the row with the highest seq that has one. Rows are sorted by seq. */
function latest<T>(rows: AnalyticsEvent[], read: (row: AnalyticsEvent) => T | undefined): T | undefined {
  for (let index = rows.length - 1; index >= 0; index--) {
    const value = read(rows[index])
    if (value !== undefined && value !== '') return value
  }
  return undefined
}

function earliest<T>(rows: AnalyticsEvent[], read: (row: AnalyticsEvent) => T | undefined): T | undefined {
  for (const row of rows) {
    const value = read(row)
    if (value !== undefined && value !== '') return value
  }
  return undefined
}

const numberOf = (key: NumberKey) => (row: AnalyticsEvent): number | undefined => {
  const value = row.numbers[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Median with linear interpolation between the two middle values; 0 without values. */
export function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = (sorted.length - 1) / 2
  const low = sorted[Math.floor(middle)]
  const high = sorted[Math.ceil(middle)]
  return low + (high - low) * (middle - Math.floor(middle))
}

function share(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length
}

function defined<T>(values: (T | undefined)[]): T[] {
  return values.filter((value): value is T => value !== undefined)
}

function wasReopened(rows: AnalyticsEvent[], reopenedType: string): boolean {
  return rows.some(row => row.type === reopenedType || (numberOf('reopened')(row) ?? 0) > 0)
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function mondayOf(at: string): string {
  const date = new Date(at)
  const daysSinceMonday = (date.getUTCDay() + 6) % 7
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - daysSinceMonday))
  return monday.toISOString().slice(0, 10)
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

// ---------------------------------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------------------------------

export function contractorPunctuality(rows: AnalyticsEvent[]): ContractorPunctualityRow[] {
  const jobs = [...groupBy(rows, row => row.ticketId).values()].flatMap(ticketRows => {
    const contractorKey = latest(ticketRows, row => row.contractorKey)
    if (contractorKey === undefined) return []
    return [{
      contractorKey,
      minutesToAccept: latest(ticketRows, numberOf('minutes_to_accept')),
      onTime: latest(ticketRows, numberOf('on_time')),
      reopened: wasReopened(ticketRows, 'ticket.reopened') ? 1 : 0,
    }]
  })
  const byContractor = new Map<string, typeof jobs>()
  for (const job of jobs) byContractor.set(job.contractorKey, [...(byContractor.get(job.contractorKey) ?? []), job])
  return [...byContractor.entries()]
    .map(([contractorKey, list]) => ({
      contractorKey,
      jobs: list.length,
      medianMinutesToAccept: median(defined(list.map(job => job.minutesToAccept))),
      onTimeShare: share(defined(list.map(job => job.onTime))),
      reopenedShare: share(list.map(job => job.reopened)),
    }))
    .sort((a, b) => b.jobs - a.jobs || compareText(a.contractorKey, b.contractorKey))
}

const DISPATCH_TYPES = new Set(['ticket.dispatch_requested', 'ticket.dispatched'])

export function coverageGaps(rows: AnalyticsEvent[]): CoverageGapRow[] {
  const slots = new Map<string, { team: Team; weekday: number; hour: number; waits: number[]; accepted: number[] }>()
  for (const ticketRows of groupBy(rows, row => row.ticketId).values()) {
    const team = latest(ticketRows, row => row.team)
    const dispatchedAt = ticketRows.filter(row => DISPATCH_TYPES.has(row.type)).map(row => Date.parse(row.at)).sort((a, b) => a - b)[0]
    if (team === undefined || dispatchedAt === undefined) continue
    const wait = earliest(ticketRows, numberOf('minutes_to_accept'))
    const accepted = wait !== undefined || ticketRows.some(row => row.type === 'ticket.accepted')
    const date = new Date(dispatchedAt)
    const slot = { team, weekday: date.getUTCDay(), hour: date.getUTCHours() }
    const key = `${slot.team}|${slot.weekday}|${slot.hour}`
    const entry = slots.get(key) ?? { ...slot, waits: [], accepted: [] }
    if (wait !== undefined) entry.waits.push(wait)
    entry.accepted.push(accepted ? 1 : 0)
    slots.set(key, entry)
  }
  return [...slots.values()]
    .map(entry => ({
      team: entry.team,
      weekday: entry.weekday,
      hour: entry.hour,
      jobs: entry.accepted.length,
      medianMinutesToAccept: median(entry.waits),
      unacceptedShare: 1 - share(entry.accepted),
    }))
    .sort((a, b) => compareText(a.team, b.team) || a.weekday - b.weekday || a.hour - b.hour)
}

export function repeatReports(rows: AnalyticsEvent[]): RepeatReportRow[] {
  const groups = new Map<string, RepeatReportRow>()
  for (const caseRows of groupBy(rows, row => row.caseId).values()) {
    if (!caseRows.some(row => row.type === 'case.opened')) continue
    const unitId = latest(caseRows, row => row.unitId)
    const category = latest(caseRows, row => row.category)
    if (unitId === undefined || category === undefined) continue
    const buildingId = latest(caseRows, row => row.buildingId) ?? ''
    const key = `${buildingId}|${unitId}|${category}`
    const entry = groups.get(key) ?? { buildingId, unitId, category, cases: 0, reopened: 0 }
    entry.cases += 1
    if (wasReopened(caseRows, 'case.reopened')) entry.reopened += 1
    groups.set(key, entry)
  }
  return [...groups.values()].sort(
    (a, b) =>
      b.cases - a.cases ||
      b.reopened - a.reopened ||
      compareText(a.buildingId, b.buildingId) ||
      compareText(a.unitId, b.unitId) ||
      compareText(a.category, b.category),
  )
}

export function questionRate(rows: AnalyticsEvent[]): QuestionRateRow[] {
  const weeks = new Map<string, { cases: Set<string>; questions: Set<string> }>()
  for (const row of rows) {
    if (row.type !== 'case.opened' && row.type !== 'question.asked') continue
    const weekStart = mondayOf(row.at)
    const entry = weeks.get(weekStart) ?? { cases: new Set<string>(), questions: new Set<string>() }
    if (row.type === 'case.opened') entry.cases.add(row.eventId)
    else entry.questions.add(row.eventId)
    weeks.set(weekStart, entry)
  }
  return [...weeks.entries()]
    .map(([weekStart, entry]) => ({
      weekStart,
      cases: entry.cases.size,
      questions: entry.questions.size,
      questionsPer100Cases: entry.cases.size === 0 ? 0 : round2((100 * entry.questions.size) / entry.cases.size),
    }))
    .sort((a, b) => compareText(a.weekStart, b.weekStart))
}

export function resolutionTimes(rows: AnalyticsEvent[]): ResolutionTimeRow[] {
  const groups = new Map<string, { minutes: number[]; autonomous: number[]; cases: number }>()
  for (const caseRows of groupBy(rows, row => row.caseId).values()) {
    if (!caseRows.some(row => row.type === 'case.resolved')) continue
    const category = latest(caseRows, row => row.category) ?? 'unclassified'
    const entry = groups.get(category) ?? { minutes: [], autonomous: [], cases: 0 }
    entry.cases += 1
    const minutes = latest(caseRows, numberOf('minutes_to_resolve'))
    if (minutes !== undefined) entry.minutes.push(minutes)
    const autonomous = latest(caseRows, numberOf('autonomous'))
    if (autonomous !== undefined) entry.autonomous.push(autonomous)
    groups.set(category, entry)
  }
  return [...groups.entries()]
    .map(([category, entry]) => ({
      category,
      cases: entry.cases,
      medianMinutesToResolve: median(entry.minutes),
      autonomousShare: share(entry.autonomous),
    }))
    .sort((a, b) => b.cases - a.cases || compareText(a.category, b.category))
}

export function createMemoryAnalytics(sink: MemoryEventSink): Analytics {
  const rowsIn = (range: TimeWindow) => inRange(sink.rows(), range)
  return {
    async contractorPunctuality(range) {
      return contractorPunctuality(rowsIn(range))
    },
    async coverageGaps(range) {
      return coverageGaps(rowsIn(range))
    },
    async repeatReports(range) {
      return repeatReports(rowsIn(range))
    },
    async questionRate(range) {
      return questionRate(rowsIn(range))
    },
    async resolutionTimes(range) {
      return resolutionTimes(rowsIn(range))
    },
  }
}

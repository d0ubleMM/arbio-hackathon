/**
 * ANALYTICS CONVENTION
 *
 * The five reports are computed from the rows that the visibility module derives from events
 * (VisibilityApi.toAnalyticsEvent) and that the sink stores in analytics_events. The producer of the rows,
 * these reports and the in-memory analytics of the mock adapter all follow the rules below.
 *
 * Rows
 * - One row per stored event that is worth analysing. `type` is the event type of the contract
 *   ('ticket.dispatched', 'case.resolved', ...); eventId and seq are those of the event.
 * - A scalar field is set on every row for which it is known, not only on the first one: category from
 *   classification on, contractorKey from dispatch on, team on every ticket row, and so on. A field that
 *   is absent means "not known for this event".
 * - People appear only as pseudonyms: reservationKey, contractorKey, staffKey.
 * - type, actorKind, category, team, scopeLevel and priority are stored as strings, so new event types
 *   (issue.detected, external.message_received, device.event_received, ...), new actor kinds (external,
 *   device) and new teams flow through without a schema change. The reports read only the types named
 *   below and ignore every other row.
 *
 * labels: closed vocabulary, one token per value, never text written by a person
 *   outcome   what came of it (a craftsman's 'done' | 'partial' | ..., a policy outcome)
 *   reason    why (handover reason, close reason, signal kind)
 *   status    the status of the case or ticket after the event
 *   model     the model that produced the event
 *
 * numbers
 *   minutes_to_accept    on the row of an acceptance: minutes from dispatch until a craftsman accepted
 *   minutes_to_resolve   on the row of a resolution: minutes from opening the case until it was resolved
 *   on_time              0 or 1, on the row of a work report: the work was reported inside the agreed window
 *   reopened             0 or 1, on any row of a ticket or case: it was reopened after "done"
 *   autonomous           0 or 1, on the row of a resolution: nobody in the back office was involved
 *   amount_minor         money in minor units (compensation, cost estimates)
 *   confidence           0..1, confidence of a model-derived event
 *
 * How the reports read the rows (the SQL is in reports.ts)
 * - A time range is half-open, [from, to), and applies to the time of the rows. Weekday, hour and week
 *   boundaries are local time in Europe/Berlin (Berlin and Vienna share it), weekday 0 is Sunday.
 * - contractorPunctuality: a job is a ticket that has a contractorKey; it counts for the contractor who
 *   touched it last. Its numbers are the latest minutes_to_accept and on_time found on its rows; it counts
 *   as reopened if a row carries reopened = 1 or a 'ticket.reopened' row exists. Shares are taken over the
 *   jobs that have the number at all.
 * - coverageGaps: a job is a ticket with a 'ticket.dispatch_requested' or 'ticket.dispatched' row in the
 *   range, placed in the weekly slot of its first dispatch. Its waiting time is the first minutes_to_accept
 *   found on its rows. It is unaccepted if neither a 'ticket.accepted' row nor a minutes_to_accept number
 *   exists for it in the range, which includes jobs that are simply still waiting.
 * - repeatReports: cases with a 'case.opened' row in the range, grouped by building, unit and the latest
 *   known category; cases never classified are left out. A case counts as reopened if a 'case.reopened'
 *   row exists or a row carries reopened = 1. All groups are returned, the most frequent first.
 * - questionRate: per week (Monday, as YYYY-MM-DD) the number of 'case.opened' and 'question.asked' events.
 * - resolutionTimes: cases with a 'case.resolved' row in the range, grouped by the latest known category
 *   ('unclassified' if none), with the numbers of the last resolution.
 * - A median or share without any underlying value is reported as 0.
 * - No report filters on the row type where a number can be used instead, so a number is found on
 *   whichever row carries it.
 */
import { z } from 'zod'
import type {
  AdapterDeps,
  Analytics,
  ClickHouseConfig,
  ContractorPunctualityRow,
  CoverageGapRow,
  QuestionRateRow,
  RepeatReportRow,
  ResolutionTimeRow,
  Team,
  TimeWindow,
} from '@core/contracts'
import {
  assertDatabaseName,
  createClickHouseClient,
  describeError,
  failureMessage,
  isConnectionFailure,
  parseIsoMillis,
  selectRows,
  toSafeInteger,
} from './client'
import type { ClickHouseClientLike } from './client'
import { reportSelect } from './reports'
import type { ReportName } from './reports'

export interface ClickHouseAnalyticsOptions {
  /** Use this client instead of creating one. The caller keeps ownership and closes it. */
  client?: ClickHouseClientLike
}

export interface ClickHouseAnalytics extends Analytics {
  /** Closes the connection if this instance created it. */
  close(): Promise<void>
}

/** Adding a team to the contract fails compilation here until the report knows it. */
const TEAMS: Record<Team, true> = {
  maintenance: true,
  cleaning: true,
  local_ops: true,
  guest_comms: true,
  guest_experience: true,
  central_ops: true,
  finance: true,
}

function isTeam(value: string): value is Team {
  return Object.hasOwn(TEAMS, value)
}

/** NaN and infinities arrive as null (or as text, depending on server settings): "no value", reported as 0. */
function nonNegativeOrZero(value: number | string | null): number {
  const parsed = typeof value === 'number' ? value : value === null ? Number.NaN : Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

const text = z.string().min(1)
const count = z.union([z.number(), z.string()]).transform(toSafeInteger).pipe(z.number().int().nonnegative())
const measure = z.union([z.number(), z.string(), z.null()]).transform(nonNegativeOrZero)
const share = measure.transform(value => Math.min(1, value))
const within = (max: number) => z.union([z.number(), z.string()]).transform(toSafeInteger).pipe(z.number().int().min(0).max(max))

const punctualityRow = z.object({
  contractor_key: text,
  jobs: count,
  median_minutes_to_accept: measure,
  on_time_share: share,
  reopened_share: share,
})

const coverageRow = z.object({
  team: text,
  weekday: within(6),
  hour_of_day: within(23),
  jobs: count,
  median_minutes_to_accept: measure,
  unaccepted_share: share,
})

const repeatRow = z.object({ building_id: text, unit_id: text, category: text, cases: count, reopened: count })

const questionRow = z.object({
  week_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  cases: count,
  questions: count,
  questions_per_100_cases: measure,
})

const resolutionRow = z.object({ category: text, cases: count, median_minutes_to_resolve: measure, autonomous_share: share })

function toPunctuality(row: z.infer<typeof punctualityRow>): ContractorPunctualityRow {
  return {
    contractorKey: row.contractor_key,
    jobs: row.jobs,
    medianMinutesToAccept: row.median_minutes_to_accept,
    onTimeShare: row.on_time_share,
    reopenedShare: row.reopened_share,
  }
}

function toCoverage(row: z.infer<typeof coverageRow>): CoverageGapRow | undefined {
  if (!isTeam(row.team)) return undefined
  return {
    team: row.team,
    weekday: row.weekday,
    hour: row.hour_of_day,
    jobs: row.jobs,
    medianMinutesToAccept: row.median_minutes_to_accept,
    unacceptedShare: row.unaccepted_share,
  }
}

function toRepeat(row: z.infer<typeof repeatRow>): RepeatReportRow {
  return { buildingId: row.building_id, unitId: row.unit_id, category: row.category, cases: row.cases, reopened: row.reopened }
}

function toQuestionRate(row: z.infer<typeof questionRow>): QuestionRateRow {
  return { weekStart: row.week_start, cases: row.cases, questions: row.questions, questionsPer100Cases: row.questions_per_100_cases }
}

function toResolution(row: z.infer<typeof resolutionRow>): ResolutionTimeRow {
  return {
    category: row.category,
    cases: row.cases,
    medianMinutesToResolve: row.median_minutes_to_resolve,
    autonomousShare: row.autonomous_share,
  }
}

interface RangeParams {
  from_ms: number
  to_ms: number
}

function rangeParams(range: TimeWindow): RangeParams {
  const from = parseIsoMillis(range.from)
  const to = parseIsoMillis(range.to)
  if (from === undefined || to === undefined) throw new RangeError('ClickHouse analytics: the time range is not valid')
  return { from_ms: from, to_ms: to }
}

/** What the server returns is checked row by row; a row that does not fit is left out, never passed on. */
function readRows<Raw, Row>(rows: unknown[], schema: z.ZodType<Raw>, convert: (raw: Raw) => Row | undefined): { kept: Row[]; skipped: number } {
  const kept: Row[] = []
  for (const raw of rows) {
    const parsed = schema.safeParse(raw)
    const row = parsed.success ? convert(parsed.data) : undefined
    if (row !== undefined) kept.push(row)
  }
  return { kept, skipped: rows.length - kept.length }
}

export function createClickHouseAnalytics(config: ClickHouseConfig, deps: AdapterDeps, options: ClickHouseAnalyticsOptions = {}): ClickHouseAnalytics {
  const database = assertDatabaseName(config.database)
  const client = options.client ?? createClickHouseClient(config)
  const { logger } = deps

  async function query(report: ReportName, params: RangeParams): Promise<unknown[]> {
    try {
      return await selectRows(client, reportSelect(report, database, { bounded: true }), { ...params })
    } catch (error) {
      logger.error('clickhouse analytics: query failed', { report, ...describeError(error), unreachable: isConnectionFailure(error) })
      throw new Error(failureMessage(`ClickHouse analytics: ${report}`, error), { cause: error })
    }
  }

  async function run<Raw, Row>(report: ReportName, range: TimeWindow, schema: z.ZodType<Raw>, convert: (raw: Raw) => Row | undefined): Promise<Row[]> {
    const params = rangeParams(range)
    if (params.from_ms >= params.to_ms) return []
    const { kept, skipped } = readRows(await query(report, params), schema, convert)
    if (skipped > 0) logger.warn('clickhouse analytics: rows left out because they do not fit the report', { report, skipped })
    return kept
  }

  return {
    contractorPunctuality: range => run('contractorPunctuality', range, punctualityRow, toPunctuality),
    coverageGaps: range => run('coverageGaps', range, coverageRow, toCoverage),
    repeatReports: range => run('repeatReports', range, repeatRow, toRepeat),
    questionRate: range => run('questionRate', range, questionRow, toQuestionRate),
    resolutionTimes: range => run('resolutionTimes', range, resolutionRow, toResolution),
    close: async () => {
      if (options.client === undefined) await client.close()
    },
  }
}

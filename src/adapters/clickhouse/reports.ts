import { qualify } from './client'
import type { ClickHouseTable } from './client'
import type { AnalyticsNumberKey } from './convention'

/**
 * The five reports of the Analytics port as SELECT statements over analytics_events. The meaning of the
 * rows they read is written down at the top of analytics.ts.
 *
 * Each statement exists in two forms that share one body: bounded by the query parameters from_ms / to_ms
 * (what createClickHouseAnalytics runs) and unbounded (what the report_* views store). Creating the views
 * therefore proves on the real server that the report SQL is valid.
 *
 * Shape of every report: an inner query folds the rows of one ticket or one case into one row, an outer
 * query aggregates those. This makes the reports independent of how many rows an entity has, of which row
 * a number sits on, and of rows that were delivered twice (the sink retries, so delivery is at least once).
 *
 * No alias reuses the name of a column that is visible in the same query: with the server default
 * prefer_column_name_to_alias = 0 the alias replaces the column everywhere, and `avg(x) AS x` next to
 * another use of x fails as an aggregate inside an aggregate.
 *
 * The only run-time value in these statements is the validated database name. Event types and number keys
 * are constants of this file; the range arrives as bound parameters.
 */

export type ReportName = 'contractorPunctuality' | 'coverageGaps' | 'repeatReports' | 'questionRate' | 'resolutionTimes'

export const REPORT_NAMES: readonly ReportName[] = [
  'contractorPunctuality',
  'coverageGaps',
  'repeatReports',
  'questionRate',
  'resolutionTimes',
]

export const REPORT_VIEWS: Record<ReportName, ClickHouseTable> = {
  contractorPunctuality: 'report_contractor_punctuality',
  coverageGaps: 'report_coverage_gaps',
  repeatReports: 'report_repeat_reports',
  questionRate: 'report_question_rate',
  resolutionTimes: 'report_resolution_times',
}

/**
 * Half-open range [from, to). The bounds travel as epoch milliseconds, so neither the server's nor the
 * session's time zone can shift them.
 */
const IN_RANGE =
  "`at` >= fromUnixTimestamp64Milli({from_ms:Int64}, 'UTC') AND `at` < fromUnixTimestamp64Milli({to_ms:Int64}, 'UTC')"

function where(bounded: boolean, ...conditions: string[]): string {
  return `WHERE ${(bounded ? [IN_RANGE, ...conditions] : conditions).join(' AND ')}`
}

/**
 * Weekday, hour and week of the reports are read on the clock of the people who staff the shifts. Berlin
 * and Vienna share this zone, so "Saturday 21:00" means the same evening in both cities; in UTC it would
 * be off by one hour in winter and two in summer. Ranges stay absolute instants (from_ms / to_ms).
 */
export const REPORT_TIME_ZONE = 'Europe/Berlin'

/** A missing key reads as 0 from a Map, so "has the number" is always tested separately from its value. */
const has = (key: AnalyticsNumberKey): string => `mapContains(numbers, '${key}')`

/** One row per ticket, attributed to the contractor who touched it last. */
function contractorPunctuality(source: string, bounded: boolean): string {
  return `SELECT
    job_contractor AS contractor_key,
    count() AS jobs,
    quantileExactInclusiveIf(0.5)(job_minutes_to_accept, job_has_minutes_to_accept) AS median_minutes_to_accept,
    avgIf(job_on_time, job_has_on_time) AS on_time_share,
    avg(job_reopened) AS reopened_share
FROM
(
    SELECT
        ticket_id,
        argMaxIf(contractor_key, seq, contractor_key != '') AS job_contractor,
        (countIf(${has('minutes_to_accept')}) > 0) AS job_has_minutes_to_accept,
        argMaxIf(numbers['minutes_to_accept'], seq, ${has('minutes_to_accept')}) AS job_minutes_to_accept,
        (countIf(${has('on_time')}) > 0) AS job_has_on_time,
        argMaxIf(numbers['on_time'], seq, ${has('on_time')}) AS job_on_time,
        ((max(numbers['reopened']) > 0) OR (countIf(\`type\` = 'ticket.reopened') > 0)) AS job_reopened
    FROM ${source}
    ${where(bounded, "ticket_id != ''")}
    GROUP BY ticket_id
    HAVING job_contractor != ''
)
GROUP BY contractor_key
ORDER BY jobs DESC, contractor_key ASC`
}

/** One row per ticket dispatched in the range, placed in the weekly slot (local time) of its first dispatch. */
function coverageGaps(source: string, bounded: boolean): string {
  const dispatched = "`type` IN ('ticket.dispatch_requested', 'ticket.dispatched')"
  return `SELECT
    job_team AS team,
    toDayOfWeek(toTimeZone(job_dispatched_at, '${REPORT_TIME_ZONE}'), 2) AS weekday,
    toHour(toTimeZone(job_dispatched_at, '${REPORT_TIME_ZONE}')) AS hour_of_day,
    count() AS jobs,
    quantileExactInclusiveIf(0.5)(job_minutes_to_accept, job_has_minutes_to_accept) AS median_minutes_to_accept,
    1 - avg(job_accepted) AS unaccepted_share
FROM
(
    SELECT
        ticket_id,
        argMaxIf(team, seq, team != '') AS job_team,
        minIf(\`at\`, ${dispatched}) AS job_dispatched_at,
        ((countIf(\`type\` = 'ticket.accepted') > 0) OR (countIf(${has('minutes_to_accept')}) > 0)) AS job_accepted,
        (countIf(${has('minutes_to_accept')}) > 0) AS job_has_minutes_to_accept,
        argMinIf(numbers['minutes_to_accept'], seq, ${has('minutes_to_accept')}) AS job_minutes_to_accept
    FROM ${source}
    ${where(bounded, "ticket_id != ''")}
    GROUP BY ticket_id
    HAVING (countIf(${dispatched}) > 0) AND (job_team != '')
)
GROUP BY team, weekday, hour_of_day
ORDER BY team ASC, weekday ASC, hour_of_day ASC`
}

/** One row per case opened in the range. The category is known only after classification, hence argMax. */
function repeatReports(source: string, bounded: boolean): string {
  return `SELECT
    case_building AS building_id,
    case_unit AS unit_id,
    case_category AS category,
    count() AS cases,
    countIf(case_reopened) AS reopened
FROM
(
    SELECT
        case_id,
        argMaxIf(building_id, seq, building_id != '') AS case_building,
        argMaxIf(unit_id, seq, unit_id != '') AS case_unit,
        argMaxIf(category, seq, category != '') AS case_category,
        ((countIf(\`type\` = 'case.reopened') > 0) OR (max(numbers['reopened']) > 0)) AS case_reopened
    FROM ${source}
    ${where(bounded, "case_id != ''")}
    GROUP BY case_id
    HAVING (countIf(\`type\` = 'case.opened') > 0) AND (case_unit != '') AND (case_category != '')
)
GROUP BY building_id, unit_id, category
ORDER BY cases DESC, reopened DESC, building_id ASC, unit_id ASC, category ASC`
}

/** Weeks start on Monday, local time. Counting distinct event ids makes a row that was delivered twice harmless. */
function questionRate(source: string, bounded: boolean): string {
  return `SELECT
    toString(toMonday(toTimeZone(\`at\`, '${REPORT_TIME_ZONE}'))) AS week_start,
    uniqExactIf(event_id, \`type\` = 'case.opened') AS cases,
    uniqExactIf(event_id, \`type\` = 'question.asked') AS questions,
    if(cases = 0, 0, round((100 * questions) / cases, 2)) AS questions_per_100_cases
FROM ${source}
${where(bounded, "`type` IN ('case.opened', 'question.asked')")}
GROUP BY week_start
ORDER BY week_start ASC`
}

/** One row per case resolved in the range, with the numbers of its last resolution. */
function resolutionTimes(source: string, bounded: boolean): string {
  return `SELECT
    if(case_category = '', 'unclassified', case_category) AS category,
    count() AS cases,
    quantileExactInclusiveIf(0.5)(case_minutes_to_resolve, case_has_minutes_to_resolve) AS median_minutes_to_resolve,
    avgIf(case_autonomous, case_has_autonomous) AS autonomous_share
FROM
(
    SELECT
        case_id,
        argMaxIf(category, seq, category != '') AS case_category,
        (countIf(${has('minutes_to_resolve')}) > 0) AS case_has_minutes_to_resolve,
        argMaxIf(numbers['minutes_to_resolve'], seq, ${has('minutes_to_resolve')}) AS case_minutes_to_resolve,
        (countIf(${has('autonomous')}) > 0) AS case_has_autonomous,
        argMaxIf(numbers['autonomous'], seq, ${has('autonomous')}) AS case_autonomous
    FROM ${source}
    ${where(bounded, "case_id != ''")}
    GROUP BY case_id
    HAVING countIf(\`type\` = 'case.resolved') > 0
)
GROUP BY category
ORDER BY cases DESC, category ASC`
}

const BUILDERS: Record<ReportName, (source: string, bounded: boolean) => string> = {
  contractorPunctuality,
  coverageGaps,
  repeatReports,
  questionRate,
  resolutionTimes,
}

/** bounded: true expects the query parameters from_ms and to_ms (epoch milliseconds, Int64). */
export function reportSelect(report: ReportName, database: string, options: { bounded: boolean }): string {
  return BUILDERS[report](qualify(database, 'analytics_events'), options.bounded)
}

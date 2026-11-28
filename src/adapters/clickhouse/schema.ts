import { assertDatabaseName, qualify } from './client'
import { REPORT_NAMES, REPORT_VIEWS, reportSelect } from './reports'

/**
 * CREATE statements for the database, the two tables and the five report views, in the order in which
 * they have to run. Every statement is idempotent: tables are created only if missing (their data is
 * kept), views are replaced (they hold no data).
 *
 * The reports are plain views on purpose. A materialized view is an insert trigger, and a trigger that
 * fails would fail the insert into analytics_events with it; at the size of this log reading the base
 * table is immediate anyway.
 *
 * `at` and `type` are quoted wherever they appear so that no parser version can read them as keywords.
 */
export function clickHouseSchema(database: string): string[] {
  const db = assertDatabaseName(database)
  return [`CREATE DATABASE IF NOT EXISTS \`${db}\``, eventsTable(db), analyticsEventsTable(db), ...reportViews(db)]
}

/**
 * The system of record. Sorted by seq because that is how it is read back (replay, "everything after N").
 * type, time and actor kind are clear for operations and audits; everything else about an event is inside
 * payload_enc (see sealing.ts).
 */
function eventsTable(database: string): string {
  return `CREATE TABLE IF NOT EXISTS ${qualify(database, 'events')}
(
    \`seq\` UInt64,
    \`id\` String,
    \`at\` DateTime64(3, 'UTC'),
    \`type\` LowCardinality(String),
    \`actor_kind\` LowCardinality(String),
    \`caused_by\` String,
    \`payload_enc\` String
)
ENGINE = MergeTree
ORDER BY \`seq\``
}

/**
 * One row per AnalyticsEvent. A scalar field that does not apply is stored as '' rather than NULL
 * (cheaper, and every report filters on != '' anyway).
 */
function analyticsEventsTable(database: string): string {
  return `CREATE TABLE IF NOT EXISTS ${qualify(database, 'analytics_events')}
(
    \`event_id\` String,
    \`seq\` UInt64,
    \`at\` DateTime64(3, 'UTC'),
    \`type\` LowCardinality(String),
    \`actor_kind\` LowCardinality(String),
    \`case_id\` String,
    \`ticket_id\` String,
    \`question_id\` String,
    \`unit_id\` String,
    \`building_id\` String,
    \`reservation_key\` String,
    \`contractor_key\` String,
    \`staff_key\` String,
    \`category\` LowCardinality(String),
    \`team\` LowCardinality(String),
    \`scope_level\` LowCardinality(String),
    \`priority\` LowCardinality(String),
    \`labels\` Map(LowCardinality(String), String),
    \`numbers\` Map(LowCardinality(String), Float64)
)
ENGINE = MergeTree
ORDER BY (\`type\`, \`at\`)`
}

function reportViews(database: string): string[] {
  return REPORT_NAMES.map(
    report =>
      `CREATE OR REPLACE VIEW ${qualify(database, REPORT_VIEWS[report])} AS\n${reportSelect(report, database, { bounded: false })}`,
  )
}

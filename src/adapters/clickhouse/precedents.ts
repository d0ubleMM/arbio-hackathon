import { qualify } from './client'

/**
 * EXTENSION, PREPARED (nothing in the running system depends on this file).
 *
 * 1. Precedent lookup over past cases
 *    "How did cases like this one end?" is a question the back office answers from memory today.
 *    similarCasesQuery builds the statement that answers it from analytics_events: resolved cases of the
 *    same category, the same apartment first, then the same building, then anywhere, most recent first,
 *    each with how long it took, whether it needed a person, whether it came back and how the work ended.
 *    It returns the statement and its parameters; whoever runs it (for example a knowledge extension that
 *    adds "last time in this apartment: ..." to a back-office question) passes both to a ClickHouse client.
 *    The rows hold ids, pseudonyms and vocabulary only, so the result is as safe to show as any report.
 *
 *    Next step if similarity by category proves too coarse: store an embedding of the redacted case
 *    summary in an Array(Float32) column and order by cosineDistance(embedding, {query_embedding:Array(Float32)}).
 *    At this table size that needs no index.
 *
 * 2. Ad-hoc questions through the official ClickHouse MCP server
 *    For questions no report covers ("which building had the most water cases this month?"), connect the
 *    open-source server mcp-clickhouse (github.com/ClickHouse/mcp-clickhouse) to an MCP-capable assistant:
 *      command: uv run --with mcp-clickhouse --python 3.12 mcp-clickhouse
 *      env:     CLICKHOUSE_HOST, CLICKHOUSE_PORT, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD, CLICKHOUSE_SECURE
 *    It offers run_query, list_databases and list_tables and refuses writes unless
 *    CLICKHOUSE_ALLOW_WRITE_ACCESS is set. That refusal is a convenience, not the security boundary: the
 *    boundary is the ClickHouse user. Give the server its own user with SELECT on analytics_events and the
 *    report_* views only, and no grant on events.
 *    ClickHouse Cloud also hosts a read-only MCP endpoint (https://mcp.clickhouse.cloud/mcp) that is
 *    enabled per service in the console. It is scoped to the service, not to tables, so it can read
 *    events as well; there it finds the clear columns and sealed payloads, nothing more.
 *    The assistant on the other end is a model provider like any other: only what is in analytics_events
 *    may reach it, which is why that table never holds personal data (see rows.ts).
 */

export interface SimilarCasesInput {
  /** Category of the case at hand, e.g. 'hot_water'. */
  category: string
  unitId?: string
  buildingId?: string
  /** The case at hand, so that it does not find itself. */
  excludeCaseId?: string
  /** 1..100, default 10. */
  limit?: number
}

export interface PreparedQuery {
  query: string
  query_params: Record<string, string | number>
}

const DEFAULT_LIMIT = 10
const MAX_LIMIT = 100

export function similarCasesQuery(database: string, input: SimilarCasesInput): PreparedQuery {
  const sameUnit = "(past_unit != '' AND past_unit = {unit_id:String})"
  const sameBuilding = "(past_building != '' AND past_building = {building_id:String})"
  const query = `SELECT
    case_id,
    past_unit AS unit_id,
    past_building AS building_id,
    multiIf(${sameUnit}, 'unit', ${sameBuilding}, 'building', 'elsewhere') AS proximity,
    toUnixTimestamp64Milli(past_resolved_at) AS resolved_at_ms,
    past_minutes_to_resolve AS minutes_to_resolve,
    past_autonomous AS autonomous,
    past_reopened AS reopened,
    past_outcome AS outcome
FROM
(
    SELECT
        case_id,
        argMaxIf(unit_id, seq, unit_id != '') AS past_unit,
        argMaxIf(building_id, seq, building_id != '') AS past_building,
        argMaxIf(category, seq, category != '') AS past_category,
        maxIf(\`at\`, \`type\` = 'case.resolved') AS past_resolved_at,
        argMaxIf(numbers['minutes_to_resolve'], seq, mapContains(numbers, 'minutes_to_resolve')) AS past_minutes_to_resolve,
        argMaxIf(numbers['autonomous'], seq, mapContains(numbers, 'autonomous')) AS past_autonomous,
        ((countIf(\`type\` = 'case.reopened') > 0) OR (max(numbers['reopened']) > 0)) AS past_reopened,
        argMaxIf(labels['outcome'], seq, labels['outcome'] != '') AS past_outcome
    FROM ${qualify(database, 'analytics_events')}
    WHERE case_id != '' AND case_id != {exclude_case_id:String}
    GROUP BY case_id
    HAVING (past_category = {category:String}) AND (countIf(\`type\` = 'case.resolved') > 0)
)
ORDER BY ${sameUnit} DESC, ${sameBuilding} DESC, past_resolved_at DESC
LIMIT {limit:UInt32}`
  return {
    query,
    query_params: {
      category: input.category,
      unit_id: input.unitId ?? '',
      building_id: input.buildingId ?? '',
      exclude_case_id: input.excludeCaseId ?? '',
      limit: clampLimit(input.limit),
    },
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isSafeInteger(limit)) return DEFAULT_LIMIT
  return Math.min(MAX_LIMIT, Math.max(1, limit))
}

/**
 * Applies the ClickHouse schema: database, the two tables and the five report views. Safe to run again at
 * any time (tables keep their data, views are replaced).
 *
 *   npx tsx --env-file=.env scripts/clickhouse/init.ts            apply the schema
 *   npx tsx --env-file=.env scripts/clickhouse/init.ts --verify   also run every read statement once
 *
 * Reads CLICKHOUSE_URL, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD and CLICKHOUSE_DATABASE from the environment
 * and refuses to run without CLICKHOUSE_URL. Prints the first line of each statement and never a credential.
 *
 * --verify exists because the unit tests run against a fake client: it sends the five reports and the two
 * read statements of the event store to the real server, which is the proof that the server accepts them.
 * It only reads.
 */
import {
  CLOUD_IDLE_HINT,
  clickHouseSchema,
  createClickHouseAnalytics,
  createClickHouseClient,
  createClickHouseEventStore,
  isConnectionFailure,
} from '@adapters/clickhouse'
import type { ClickHouseClientLike } from '@adapters/clickhouse'
import { clickHouseDatabase } from '@server/config'
import { isoTime } from '@core/contracts'
import type { Analytics, ClickHouseConfig, IdGenerator, Logger, TimeWindow } from '@core/contracts'

const VERIFY_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

function readConfig(env: Record<string, string | undefined>): ClickHouseConfig | undefined {
  const url = env.CLICKHOUSE_URL?.trim()
  if (url === undefined || url === '') return undefined
  const database = clickHouseDatabase(env)
  if (!database) throw new Error('Configure CLICKHOUSE_DEMO_DATABASE and a stable PSEUDONYM_SECRET for this demo.')
  return {
    url,
    username: env.CLICKHOUSE_USER?.trim() || 'default',
    password: env.CLICKHOUSE_PASSWORD ?? '',
    database,
  }
}

/** Host and port only: a connection URL may carry a user name and a password. */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host
  } catch {
    return undefined
  }
}

const firstLine = (statement: string): string => statement.split('\n')[0] ?? ''

/** The server's own words. This is an operator's terminal and the statements are schema, not data. */
function reason(error: unknown): string {
  const source = error instanceof Error && error.cause instanceof Error ? error.cause : error
  const message = source instanceof Error ? source.message : String(source)
  return message.replace(/\s+/g, ' ').slice(0, 600)
}

async function step(label: string, task: () => Promise<string | void>): Promise<boolean> {
  try {
    const detail = await task()
    console.log(`ok      ${label}${detail ? `  (${detail})` : ''}`)
    return true
  } catch (error) {
    console.error(`FAILED  ${label}\n        ${reason(error)}`)
    if (isConnectionFailure(error)) console.error(`        ${CLOUD_IDLE_HINT}`)
    return false
  }
}

async function applySchema(client: ClickHouseClientLike, statements: string[]): Promise<number> {
  let failed = 0
  for (const [index, statement] of statements.entries()) {
    const label = `${index + 1}/${statements.length}  ${firstLine(statement)}`
    // wait_end_of_query: the answer arrives only after the statement has been applied (on every node of a cluster).
    const ok = await step(label, async () => {
      await client.command({ query: statement, clickhouse_settings: { wait_end_of_query: 1 } })
    })
    if (!ok) failed += 1
  }
  return failed
}

const silent: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }

const noIds: IdGenerator = {
  next() {
    throw new Error('verification never writes')
  },
}

async function verifyReports(analytics: Analytics): Promise<number> {
  const to = new Date()
  const range: TimeWindow = { from: isoTime(new Date(to.getTime() - VERIFY_DAYS * DAY_MS)), to: isoTime(to) }
  const reports: [string, () => Promise<unknown[]>][] = [
    ['contractorPunctuality', () => analytics.contractorPunctuality(range)],
    ['coverageGaps', () => analytics.coverageGaps(range)],
    ['repeatReports', () => analytics.repeatReports(range)],
    ['questionRate', () => analytics.questionRate(range)],
    ['resolutionTimes', () => analytics.resolutionTimes(range)],
  ]
  let failed = 0
  for (const [name, run] of reports) {
    const ok = await step(`report  ${name}`, async () => `${(await run()).length} rows, last ${VERIFY_DAYS} days`)
    if (!ok) failed += 1
  }
  return failed
}

/**
 * Reads the log position and asks for the events after it, which exercises both read statements without
 * opening a single payload. The key is a placeholder for that reason; no real key is needed or used.
 */
async function verifyEventStore(config: ClickHouseConfig, client: ClickHouseClientLike): Promise<number> {
  const store = createClickHouseEventStore(config, { logger: silent, ids: noIds, payloadKey: 'verification-only-'.padEnd(32, '0') }, { client })
  const ok = await step('events  log position and read', async () => {
    const lastSeq = await store.lastSeq()
    await store.readFrom(lastSeq, 1)
    return `last seq ${lastSeq}`
  })
  return ok ? 0 : 1
}

async function main(): Promise<number> {
  const config = readConfig(process.env)
  if (config === undefined) {
    console.error('CLICKHOUSE_URL is not set. Refusing to run. Set it in the environment or pass --env-file=.env to tsx.')
    return 1
  }
  const host = hostOf(config.url)
  if (host === undefined) {
    console.error('CLICKHOUSE_URL is not a valid URL. Refusing to run.')
    return 1
  }
  const statements = clickHouseSchema(config.database)
  console.log(`ClickHouse at ${host}, database ${config.database}`)

  const client = createClickHouseClient(config)
  try {
    let failed = await applySchema(client, statements)
    if (process.argv.includes('--verify')) {
      failed += await verifyReports(createClickHouseAnalytics(config, { logger: silent }, { client }))
      failed += await verifyEventStore(config, client)
    }
    console.log(failed === 0 ? 'Done.' : `${failed} step(s) failed.`)
    return failed === 0 ? 0 : 1
  } finally {
    await client.close()
  }
}

main().then(
  code => {
    process.exitCode = code
  },
  (error: unknown) => {
    console.error(reason(error))
    if (isConnectionFailure(error)) console.error(CLOUD_IDLE_HINT)
    process.exitCode = 1
  },
)

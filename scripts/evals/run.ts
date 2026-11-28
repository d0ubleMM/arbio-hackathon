/**
 * Runs the evaluation suite against the deterministic mock models and writes the report and the training set.
 *
 *   npx tsx scripts/evals/run.ts
 *
 * Output: var/evals/<timestamp>.json (report and results) and var/evals/<timestamp>.jsonl (training set).
 * Never calls a real API: the models come from '@adapters/mock'.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  CaseVariantGenerator,
  DecisionModel,
  Directory,
  EvalCase,
  EvalDeps,
  KnowledgeGap,
  PerceptionModel,
  Playbook,
  PlaybookSet,
  Redactor,
  SecretResolver,
  SeedReference,
} from '@core/contracts'
import { isoTime } from '@core/contracts'
import { EVAL_TARGETS, exportTrainingSet, formatReport, report, runCases } from '../../src/evals/run'

const startedAt = new Date()
const root = fileURLToPath(new URL('../../', import.meta.url))

type Module = Record<string, unknown>

class SetupError extends Error {}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split('\n')[0] ?? ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Dynamic import that tolerates a module another team has not finished yet. */
async function tryImport(specifier: string): Promise<Module | undefined> {
  try {
    const loaded: unknown = await import(specifier)
    return isRecord(loaded) ? loaded : undefined
  } catch (error) {
    console.warn(`  (could not load ${specifier}: ${errorText(error)})`)
    return undefined
  }
}

async function requireModule(specifier: string, purpose: string): Promise<Module> {
  const loaded = await tryImport(specifier)
  if (loaded === undefined) throw new SetupError(`${specifier} is missing or failed to load; it is needed for ${purpose}.`)
  return loaded
}

function factory<T>(module: Module, name: string, specifier: string): (...args: never[]) => T {
  const value = module[name]
  if (typeof value !== 'function') throw new SetupError(`${specifier} does not export a function ${name}.`)
  return value as (...args: never[]) => T
}

function isEvalCase(value: unknown): value is EvalCase {
  if (!isRecord(value)) return false
  const { id, target, input, expected, language, tags } = value
  return (
    typeof id === 'string' &&
    EVAL_TARGETS.some((known) => known === target) &&
    isRecord(input) &&
    input['target'] === target &&
    isRecord(expected) &&
    expected['target'] === target &&
    typeof language === 'string' &&
    Array.isArray(tags)
  )
}

function isPlaybook(value: unknown): value is Playbook {
  return isRecord(value) && typeof value['id'] === 'string' && typeof value['category'] === 'string' && Array.isArray(value['facts'])
}

async function loadPlaybooks(): Promise<{ playbooks: Playbook[]; reference: SeedReference }> {
  const seed = await tryImport('@data/seed')
  let playbooks: Playbook[] = []
  let reference: unknown = seed?.['seedReference']
  const fromSeed = seed?.['seedPlaybooks']
  if (Array.isArray(fromSeed)) playbooks = fromSeed.filter(isPlaybook)
  if (playbooks.length === 0) {
    for (const file of ['heating', 'hot-water', 'tap']) {
      const module = await tryImport(`@data/seed/playbooks/${file}`)
      for (const value of Object.values(module ?? {})) if (isPlaybook(value)) playbooks.push(value)
    }
  }
  if (reference === undefined) {
    const seedReference = await tryImport('@data/seed/reference')
    const build = seedReference?.['buildSeedReference']
    if (typeof build === 'function') reference = (build as (now: Date) => unknown)(startedAt)
  }
  if (playbooks.length === 0) throw new SetupError('no playbooks found in @data/seed.')
  if (!isRecord(reference) || !Array.isArray(reference['secrets'])) throw new SetupError('no reference data found in @data/seed.')
  return { playbooks, reference: reference as unknown as SeedReference }
}

async function buildDeps(): Promise<EvalDeps> {
  const { playbooks: raw, reference } = await loadPlaybooks()
  const playbookModule = await tryImport('@core/playbook')
  const api = playbookModule?.['playbookApi']
  let playbooks: PlaybookSet
  if (isRecord(api) && typeof api['parse'] === 'function') {
    playbooks = (api['parse'] as (raw: unknown[]) => PlaybookSet)(raw)
  } else {
    playbooks = { all: raw, byId: Object.fromEntries(raw.map((playbook) => [playbook.id, playbook])) }
  }
  const directoryModule = await requireModule('@server/directory', 'the directory')
  const directory = factory<Directory>(directoryModule, 'createDirectory', '@server/directory')
  const security = await requireModule('@server/security', 'redaction')
  const createSecretResolver = factory<SecretResolver>(security, 'createSecretResolver', '@server/security')
  const createRedactor = factory<Redactor>(security, 'createRedactor', '@server/security')
  const dir = (directory as (reference: SeedReference) => Directory)(reference)
  const secrets = (createSecretResolver as (secrets: SeedReference['secrets']) => SecretResolver)(reference.secrets)
  const redactor = (createRedactor as (options: { directory: Directory; secrets: SecretResolver }) => Redactor)({ directory: dir, secrets })
  return { directory: dir, playbooks, redactor }
}

async function buildModels(): Promise<{ perception: PerceptionModel; decision: DecisionModel }> {
  const mock = await tryImport('@adapters/mock')
  if (mock === undefined) throw new SetupError('@adapters/mock is missing; the eval run needs its mock perception and rule-based decision model.')
  const perception = factory<PerceptionModel>(mock, 'createMockPerception', '@adapters/mock')()
  const decision = factory<DecisionModel>(mock, 'createRuleBasedDecisionModel', '@adapters/mock')()
  return { perception, decision }
}

async function loadCases(deps: EvalDeps): Promise<{ cases: EvalCase[]; gaps: KnowledgeGap[] }> {
  const found: EvalCase[] = []
  const data = await tryImport('@data/evals')
  if (data !== undefined) {
    for (const name of ['evalCases', 'cases', 'default']) {
      const value = data[name]
      if (Array.isArray(value)) found.push(...value.filter(isEvalCase))
    }
  }
  const gaps: KnowledgeGap[] = []
  const gapsModule = await tryImport('../../src/evals/gaps/index')
  const casesModule = await tryImport('../../src/evals/cases/index')
  const referenceGaps = gapsModule?.['referenceGaps']
  const casesFromGap = casesModule?.['casesFromGap']
  if (typeof referenceGaps === 'function') {
    try {
      const mined: unknown = (referenceGaps as (deps: EvalDeps) => unknown)(deps)
      if (Array.isArray(mined)) gaps.push(...(mined as KnowledgeGap[]))
    } catch (error) {
      console.warn(`  (reference gaps failed: ${errorText(error)})`)
    }
  }
  if (typeof casesFromGap === 'function') {
    for (const gap of gaps) {
      try {
        const made: unknown = (casesFromGap as (gap: KnowledgeGap, deps: EvalDeps) => unknown)(gap, deps)
        if (Array.isArray(made)) found.push(...made.filter(isEvalCase))
      } catch (error) {
        console.warn(`  (cases for gap ${gap.id} failed: ${errorText(error)})`)
      }
    }
  }
  const variants = await perturbationVariants(casesModule, found)
  const unique = new Map<string, EvalCase>()
  for (const evalCase of [...found, ...variants]) if (!unique.has(evalCase.id)) unique.set(evalCase.id, evalCase)
  return { cases: [...unique.values()], gaps }
}

const VARIANT_SEEDS = 12
const TEXT_TARGETS = new Set(['classification', 'fact_extraction', 'contractor_report', 'injection'])

async function perturbationVariants(casesModule: Module | undefined, seeds: EvalCase[]): Promise<EvalCase[]> {
  const create = casesModule?.['createPerturbationVariantGenerator']
  if (typeof create !== 'function') return []
  const generator: unknown = (create as () => unknown)()
  if (!isRecord(generator) || typeof generator['variants'] !== 'function') return []
  const variantsOf = (generator as unknown as CaseVariantGenerator).variants.bind(generator)
  // A deterministic sample: every n-th text case, so the sample spreads over targets and categories.
  const candidates = seeds.filter((evalCase) => TEXT_TARGETS.has(evalCase.target) && evalCase.derivedFrom === undefined)
  const step = Math.max(1, Math.floor(candidates.length / VARIANT_SEEDS))
  const sample = candidates.filter((_, index) => index % step === 0).slice(0, VARIANT_SEEDS)
  const out: EvalCase[] = []
  for (const seed of sample) {
    try {
      const made = await variantsOf({ seed, count: 2, languages: ['de', 'en'], styles: ['typos', 'angry', 'brief'] })
      out.push(...made.filter(isEvalCase))
    } catch (error) {
      console.warn(`  (variants for ${seed.id} failed: ${errorText(error)})`)
    }
  }
  return out
}

async function main(): Promise<void> {
  const deps = await buildDeps()
  const models = await buildModels()
  const { cases, gaps } = await loadCases(deps)
  if (cases.length === 0) console.warn('No eval cases found (neither @data/evals nor gap-derived cases).')

  const results = await runCases(cases, models, deps, { now: startedAt })
  // Results carry the start time already; an empty run would otherwise report the epoch.
  const summary = { ...report(results, cases, gaps), at: isoTime(startedAt) }
  const skipped = results.filter((result) => result.skipped === true).length
  console.log(formatReport(summary, cases, skipped))

  const stamp = startedAt.toISOString().replace(/[:.]/g, '-')
  const outDir = join(root, 'var', 'evals')
  mkdirSync(outDir, { recursive: true })
  const reportPath = join(outDir, `${stamp}.json`)
  const trainingPath = join(outDir, `${stamp}.jsonl`)
  writeFileSync(reportPath, `${JSON.stringify({ report: summary, skipped, gaps: gaps.length, results }, null, 2)}\n`)
  writeFileSync(trainingPath, exportTrainingSet(cases))
  console.log(`\nWrote ${reportPath}\nWrote ${trainingPath}`)
}

main().catch((error: unknown) => {
  if (error instanceof SetupError) console.error(`Eval run not possible: ${error.message}`)
  else console.error(`Eval run failed: ${errorText(error)}`)
  process.exitCode = 1
})

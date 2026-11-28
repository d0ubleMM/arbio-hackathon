import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { playbookApi } from './index'

/**
 * The seed playbooks (data/seed, written by other engineers) must pass parse. The seed index is imported
 * by path at run time, so that this module type-checks and its tests run while data/seed is still missing.
 */

const SEED_INDEX = new URL('../../../data/seed/index.ts', import.meta.url)
const seedExists = existsSync(fileURLToPath(SEED_INDEX))

async function loadSeedPlaybooks(): Promise<unknown[]> {
  const module: unknown = await import(/* @vite-ignore */ SEED_INDEX.href)
  if (typeof module !== 'object' || module === null || !('seedPlaybooks' in module)) {
    throw new Error('data/seed/index.ts does not export seedPlaybooks')
  }
  const { seedPlaybooks } = module
  if (!Array.isArray(seedPlaybooks)) throw new Error('seedPlaybooks is not a list')
  return seedPlaybooks
}

describe.skipIf(!seedExists)('seed playbooks', () => {
  it('parse without a problem, one per category', async () => {
    const raw = await loadSeedPlaybooks()
    const set = playbookApi.parse(raw)
    expect(set.all).toHaveLength(raw.length)
    expect(new Set(set.all.map(playbook => playbook.category)).size).toBe(set.all.length)
  })
})

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asId } from '@core/contracts'
import type { Clock, IdGenerator, IdKinds } from '@core/contracts'

/** Helpers for the tests of this module. Not part of what index.ts exports. */

const VAR_DIR = fileURLToPath(new URL('../../../var/', import.meta.url))
const TEMP_PREFIX = 'store-test-'

/** A fresh directory under the repository's var/ directory (ignored by git). */
export function makeTempDir(): string {
  mkdirSync(VAR_DIR, { recursive: true })
  return mkdtempSync(join(VAR_DIR, TEMP_PREFIX))
}

export function removeTempDir(path: string): void {
  if (!path.startsWith(join(VAR_DIR, TEMP_PREFIX))) throw new Error('refusing to remove a directory this helper did not create')
  rmSync(path, { recursive: true, force: true })
}

/**
 * Clean-up steps of one test, run in reverse order. Every step runs even if an earlier one throws, so that a
 * failing test cannot leave directories behind; the first error is reported afterwards.
 */
export function cleanupStack(): { push(step: () => void): void; runAll(): void } {
  const steps: (() => void)[] = []
  return {
    push: step => void steps.push(step),
    runAll() {
      const errors: unknown[] = []
      for (let step = steps.pop(); step !== undefined; step = steps.pop()) {
        try {
          step()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length > 0) throw errors[0]
    },
  }
}

export interface CountingIds extends IdGenerator {
  /** How many ids have been handed out so far. */
  issued(): number
}

/** Deterministic ids: "<prefix><kind>_<n>", counted over all kinds. */
export function sequentialIds(prefix = ''): CountingIds {
  let count = 0
  return {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      count += 1
      return asId<IdKinds[K]>(`${prefix}${kind}_${count}`)
    },
    issued: () => count,
  }
}

/** Hands out exactly the given ids, in order, whatever kind is asked for. */
export function scriptedIds(script: readonly string[]): IdGenerator {
  let position = 0
  return {
    next<K extends keyof IdKinds>(): IdKinds[K] {
      if (position >= script.length) throw new Error('the scripted ids are used up')
      const id = script[position]
      position += 1
      return asId<IdKinds[K]>(id)
    },
  }
}

export function fixedClock(iso: string): Clock {
  return { now: () => new Date(iso) }
}

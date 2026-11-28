import { describe, expect, it } from 'vitest'
import type { EventStore, MediaStore, ModuleManifest, VerificationRequestStore } from '@core/contracts'
import * as storeModule from './index'
import { fixedClock, sequentialIds } from './test-support'

// Fails to compile if an export of the manifest is missing, misnamed or has another signature.
const manifest: ModuleManifest['@server/store'] = storeModule

describe('@server/store', () => {
  it('exports the factories the module manifest lists', () => {
    expect(Object.keys(storeModule).sort()).toEqual([
      'createFsMediaStore',
      'createMemoryEventStore',
      'createMemoryMediaStore',
      'createSqliteEventStore',
      'createVerificationRequestStore',
    ])
  })

  it('builds working stores through the signatures of the manifest', async () => {
    const ids = sequentialIds()
    const events: EventStore = manifest.createMemoryEventStore({ ids })
    const media: MediaStore = manifest.createMemoryMediaStore({ ids, clock: fixedClock('2026-11-28T12:00:00.000Z') })
    const verification: VerificationRequestStore = manifest.createVerificationRequestStore()

    expect(await events.lastSeq()).toBe(0)
    expect(await media.getMeta(ids.next('media'))).toBeUndefined()
    expect(verification.find(ids.next('case'), 'entry_consent')).toBeUndefined()
  })
})

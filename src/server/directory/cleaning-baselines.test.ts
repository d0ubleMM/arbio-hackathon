import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedReference } from '@data/seed'
import { SAMPLE_JPEG, CLEAN_TINY_JPEG } from '@adapters/gemini/media-samples'
import { stripJpegMetadata } from '@adapters/gemini/metadata'
import { createFsMediaStore } from '../store/fs-media-store'
import { createIdGenerator, systemClock } from '../engine'
import { cleaningBaselines } from './cleaning-baselines'

describe('private property cleaning references', () => {
  let dir: string
  const unit = seedReference.units[0]!
  const other = seedReference.units[1]!
  const row = { unitId: unit.id, room: 'kitchen', subject: 'worktop', file: 'counter.jpg',
    takenAt: '2026-11-01T08:00:00Z', approvedCleanReference: true }
  const manifest = (entries: unknown[]) => writeFile(join(dir, 'references.json'), JSON.stringify(entries))
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arbio-reference-'))
    await writeFile(join(dir, row.file), SAMPLE_JPEG)
  })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('installs sanitised immutable unit-specific photos across restarts and a simulation reset', async () => {
    await writeFile(join(dir, 'other.jpg'), CLEAN_TINY_JPEG)
    await manifest([row, { ...row, unitId: other.id, file: 'other.jpg' }])
    const media = createFsMediaStore({ dir: join(dir, 'media'), clock: systemClock, ids: createIdGenerator() })
    const catalog = await cleaningBaselines(seedReference, dir)
    await catalog.install(media)
    const ref = catalog.reference.units[0]!.referenceMedia.at(-1)!
    expect(ref).toMatchObject({ room: 'kitchen', subject: 'worktop', cleaningComparisonApproved: true })
    expect(ref.mediaId).not.toBe(catalog.reference.units[1]!.referenceMedia.at(-1)!.mediaId)
    expect(catalog.reference.units[2]).toBe(seedReference.units[2])
    const stored = await media.getMeta(ref.mediaId)
    expect(stored).toMatchObject({ origin: 'reference', kind: 'photo' })
    expect(stored?.caseId).toBeUndefined()
    const clean = stripJpegMetadata(SAMPLE_JPEG)
    expect(clean?.byteLength).toBeLessThan(SAMPLE_JPEG.byteLength)
    expect(await media.read(ref.mediaId)).toEqual(clean)
    await (await cleaningBaselines(seedReference, dir)).install(media)
    expect(await media.getMeta(ref.mediaId)).toEqual(stored)
    await media.clear()
    await catalog.install(media)
    expect(await media.read(ref.mediaId)).toEqual(clean)
  })

  it('uses the supplied directory snapshot unchanged when no catalog is configured', async () => {
    expect((await cleaningBaselines(seedReference)).reference).toBe(seedReference)
  })

  it('resolves the operator-selected catalog directory once, including a configured directory alias', async () => {
    const catalog = join(dir, 'photos')
    const alias = join(dir, 'configured')
    await mkdir(catalog)
    await symlink(catalog, alias, 'dir')
    await writeFile(join(catalog, 'references.json'), JSON.stringify([row]))
    await writeFile(join(catalog, row.file), SAMPLE_JPEG)
    const result = await cleaningBaselines(seedReference, alias)
    expect(result.reference.units[0]!.referenceMedia.at(-1)).toMatchObject({ room: 'kitchen', subject: 'worktop' })
  })

  it('loads its manifest and photos only from direct entries in the configured catalog', async () => {
    const catalog = join(dir, 'photos')
    await mkdir(catalog)
    await manifest([row])
    const manifestPath = join(catalog, 'references.json')
    await symlink(join(dir, 'references.json'), manifestPath)
    await expect(cleaningBaselines(seedReference, catalog)).rejects.toThrow('direct catalog file')
    await rm(manifestPath)
    await writeFile(manifestPath, JSON.stringify([row]))
    await symlink(join(dir, row.file), join(catalog, row.file))
    await expect(cleaningBaselines(seedReference, catalog)).rejects.toThrow('direct catalog file')
  })

  it('rejects the same property image attributed to two different units', async () => {
    await manifest([row, { ...row, unitId: other.id }])
    await expect(cleaningBaselines(seedReference, dir)).rejects.toThrow('different units')
  })

  it('requires explicit approval, a known unit and a local regular photo', async () => {
    for (const change of [{ approvedCleanReference: false }, { unitId: 'unknown-unit' }, { file: '../other.jpg' }]) {
      await manifest([{ ...row, ...change }])
      await expect(cleaningBaselines(seedReference, dir)).rejects.toThrow()
    }
    await symlink(row.file, join(dir, 'link.jpg'))
    await manifest([{ ...row, file: 'link.jpg' }])
    await expect(cleaningBaselines(seedReference, dir)).rejects.toThrow()
  })
})

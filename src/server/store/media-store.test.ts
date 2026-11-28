import { withMediaWriterLock } from './media-quota'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, IdGenerator, IsoTime, MediaId, MediaStore, StoredMedia } from '@core/contracts'
import { resolveInside } from './fs-media-store'
import { createFsMediaStore, createMemoryMediaStore } from './index'
import { cleanupStack, fixedClock, makeTempDir, removeTempDir, scriptedIds, sequentialIds } from './test-support'

type PutInput = Parameters<MediaStore['put']>[0]

const NOW = '2026-11-28T13:05:00.000Z'
const ABC = new TextEncoder().encode('abc')
const SHA256_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const SHA256_EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

const mediaId = (value: string): MediaId => asId<MediaId>(value)

function photo(overrides: Partial<PutInput> = {}): PutInput {
  return { bytes: ABC, mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: false, ...overrides }
}

/** Every byte value several times over, in an order that is not sorted. */
function binaryContent(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (index * 31 + (index >> 8)) % 256)
}

const UNUSABLE_IDS = [
  '../escape',
  '..',
  '.',
  '',
  '/etc/hosts',
  'a/b',
  'a\\b',
  '.hidden',
  '-dash-first',
  'with space',
  'umlaut-ä',
  'nul\u0000byte',
  'x'.repeat(129),
]

const cleanups = cleanupStack()
afterEach(() => cleanups.runAll())

function tempDir(): string {
  const dir = makeTempDir()
  cleanups.push(() => removeTempDir(dir))
  return dir
}

const openFs = (dir: string, ids: IdGenerator): MediaStore => createFsMediaStore({ dir, ids, clock: fixedClock(NOW) })

const implementations: { name: string; open(ids: IdGenerator): MediaStore }[] = [
  { name: 'memory', open: ids => createMemoryMediaStore({ ids, clock: fixedClock(NOW) }) },
  { name: 'file', open: ids => openFs(join(tempDir(), 'media'), ids) },
]

describe.each(implementations)('$name media store', ({ open }) => {
  it('stores content under an id from the IdGenerator and describes it', async () => {
    const store = open(sequentialIds())
    const meta = await store.put(photo())

    expect(meta).toStrictEqual({
      id: 'media_1',
      kind: 'photo',
      origin: 'guest',
      mime: 'image/jpeg',
      bytes: 3,
      sha256: SHA256_ABC,
      capturedLive: false,
      createdAt: NOW,
    })
    expect(await store.getMeta(meta.id)).toStrictEqual(meta)
  })

  it('keeps the optional fields', async () => {
    const store = open(sequentialIds())
    const meta = await store.put({
      bytes: ABC,
      mime: 'video/webm;codecs=vp9,opus',
      kind: 'video',
      origin: 'live_session',
      capturedLive: true,
      caseId: asId<CaseId>('case_7'),
      durationSeconds: 12.5,
      label: 'Typenschild des Boilers – "Vaillant" 🔧',
    })

    const expected: StoredMedia = {
      id: mediaId('media_1'),
      kind: 'video',
      origin: 'live_session',
      mime: 'video/webm;codecs=vp9,opus',
      bytes: 3,
      sha256: SHA256_ABC,
      capturedLive: true,
      caseId: asId<CaseId>('case_7'),
      createdAt: asId<IsoTime>(NOW),
      durationSeconds: 12.5,
      label: 'Typenschild des Boilers – "Vaillant" 🔧',
    }
    expect(meta).toStrictEqual(expected)
    expect(await store.getMeta(meta.id)).toStrictEqual(expected)
  })

  it('returns the content byte for byte as a plain Uint8Array', async () => {
    const store = open(sequentialIds())
    const content = binaryContent(300_000)
    const meta = await store.put(photo({ bytes: content, kind: 'audio', mime: 'audio/ogg' }))
    const read = await store.read(meta.id)

    expect(read).toBeInstanceOf(Uint8Array)
    expect(Buffer.isBuffer(read)).toBe(false)
    expect(read?.byteLength).toBe(300_000)
    expect(read !== undefined && Buffer.from(read).equals(content)).toBe(true)
    expect(meta.bytes).toBe(300_000)
    expect(meta.sha256).toBe(createHash('sha256').update(content).digest('hex'))
  })

  it('returns arrays that own exactly their bytes, so that their buffer can be passed on as it is', async () => {
    const store = open(sequentialIds())
    const small = await store.put(photo())
    const large = await store.put(photo({ bytes: binaryContent(100_000) }))

    for (const [id, length] of [[small.id, 3], [large.id, 100_000]] as const) {
      const read = await store.read(id)
      expect(read?.byteOffset).toBe(0)
      expect(read?.buffer.byteLength).toBe(length)
    }
  })

  it('accepts a Buffer and a view into a larger buffer', async () => {
    const store = open(sequentialIds())
    const fromBuffer = await store.put(photo({ bytes: Buffer.from('abc') }))
    const fromView = await store.put(photo({ bytes: new Uint8Array(new TextEncoder().encode('--abc--').buffer, 2, 3) }))

    expect(fromBuffer.sha256).toBe(SHA256_ABC)
    expect(fromView).toMatchObject({ bytes: 3, sha256: SHA256_ABC })
    expect(await store.read(fromBuffer.id)).toStrictEqual(ABC)
    expect(await store.read(fromView.id)).toStrictEqual(ABC)
  })

  it('stores empty content', async () => {
    const store = open(sequentialIds())
    const meta = await store.put(photo({ bytes: new Uint8Array(0) }))
    expect(meta).toMatchObject({ bytes: 0, sha256: SHA256_EMPTY })
    expect(await store.read(meta.id)).toStrictEqual(new Uint8Array(0))
  })

  it('gives every item its own id', async () => {
    const store = open(sequentialIds())
    const first = await store.put(photo())
    const second = await store.put(photo({ bytes: new TextEncoder().encode('other') }))
    expect([first.id, second.id]).toEqual(['media_1', 'media_2'])
    expect(await store.read(first.id)).toStrictEqual(ABC)
    expect(await store.read(second.id)).toStrictEqual(new TextEncoder().encode('other'))
  })

  it('returns undefined for ids it does not know', async () => {
    const store = open(sequentialIds())
    await store.put(photo())
    expect(await store.getMeta(mediaId('media_2'))).toBeUndefined()
    expect(await store.read(mediaId('media_2'))).toBeUndefined()
    await expect(store.delete(mediaId('media_2'))).resolves.toBeUndefined()
  })

  it('deletes content and metadata of one item and leaves the others', async () => {
    const store = open(sequentialIds())
    const gone = await store.put(photo())
    const kept = await store.put(photo({ label: 'kept' }))

    await store.delete(gone.id)

    expect(await store.getMeta(gone.id)).toBeUndefined()
    expect(await store.read(gone.id)).toBeUndefined()
    expect(await store.getMeta(kept.id)).toStrictEqual(kept)
    expect(await store.read(kept.id)).toStrictEqual(ABC)
    await expect(store.delete(gone.id)).resolves.toBeUndefined()
  })

  it('never stores a second item under an id that is taken', async () => {
    const store = open(scriptedIds(['m1', 'm1', 'm2']))
    const first = await store.put(photo({ label: 'first' }))

    await expect(store.put(photo({ bytes: new TextEncoder().encode('intruder'), label: 'second' }))).rejects.toThrow(
      'media m1 is already stored',
    )

    expect(await store.getMeta(first.id)).toStrictEqual(first)
    expect(await store.read(first.id)).toStrictEqual(ABC)
    expect((await store.put(photo())).id).toBe('m2')
  })

  describe('predetermined id', () => {
    const reference = (id: string, overrides: Partial<PutInput> = {}): PutInput =>
      photo({ origin: 'reference', id: mediaId(id), label: 'boiler plate', ...overrides })

    it('stores reference media under the given id without drawing one from the generator', async () => {
      const ids = sequentialIds()
      const store = open(ids)
      const stored = await store.put(reference('ref-u12.boiler_1'))

      expect(stored).toMatchObject({ id: 'ref-u12.boiler_1', origin: 'reference', sha256: SHA256_ABC })
      expect(ids.issued()).toBe(0)
      expect(await store.getMeta(mediaId('ref-u12.boiler_1'))).toStrictEqual(stored)
      expect(await store.read(mediaId('ref-u12.boiler_1'))).toStrictEqual(ABC)
      expect((await store.put(photo())).id).toBe('media_1')
    })

    it('treats an id that is explicitly undefined as no id', async () => {
      const store = open(sequentialIds())
      expect((await store.put(photo({ id: undefined }))).id).toBe('media_1')
    })

    it.each(['guest', 'contractor', 'live_session', 'derived'] as const)(
      'refuses a predetermined id for origin %s and stores nothing',
      async origin => {
        const ids = sequentialIds()
        const store = open(ids)
        const error: unknown = await store.put(reference('chosen', { origin })).catch((e: unknown) => e)

        expect(error).toBeInstanceOf(TypeError)
        expect(String(error)).toContain('only accepted for origin reference')
        expect(await store.getMeta(mediaId('chosen'))).toBeUndefined()
        expect(ids.issued()).toBe(0)
      },
    )

    it.each(UNUSABLE_IDS)('refuses %j as a predetermined id, without quoting it', async id => {
      const store = open(sequentialIds())
      const error: unknown = await store.put(reference(id)).catch((e: unknown) => e)

      expect(error).toBeInstanceOf(TypeError)
      expect(String(error)).toContain('invalid id')
      if (id.length > 1) expect(String(error)).not.toContain(id)
      expect(await store.getMeta(mediaId(id))).toBeUndefined()
    })

    it('refuses a predetermined id that is not a string', async () => {
      const store = open(sequentialIds())
      const input = { ...reference('x'), id: 42 } as unknown as PutInput
      await expect(store.put(input)).rejects.toThrow(TypeError)
    })

    it('refuses an id that is taken, by reference media or by a generated item, and keeps the original', async () => {
      const store = open(scriptedIds(['media_7']))
      const first = await store.put(reference('ref_1'))
      const generated = await store.put(photo())

      await expect(store.put(reference('ref_1', { bytes: new TextEncoder().encode('other') }))).rejects.toThrow(
        'media ref_1 is already stored',
      )
      await expect(store.put(reference('media_7'))).rejects.toThrow('media media_7 is already stored')

      expect(await store.getMeta(first.id)).toStrictEqual(first)
      expect(await store.read(first.id)).toStrictEqual(ABC)
      expect(await store.getMeta(generated.id)).toStrictEqual(generated)
    })

    it('can store the same predetermined id again after it was deleted or cleared', async () => {
      const store = open(sequentialIds())
      const first = await store.put(reference('ref_1'))
      await store.delete(first.id)
      expect((await store.put(reference('ref_1'))).id).toBe('ref_1')
      await store.clear()
      expect((await store.put(reference('ref_1'))).id).toBe('ref_1')
    })
  })

  it.each(UNUSABLE_IDS)('refuses a generated id that is not usable as a file name: %j', async id => {
    const store = open(scriptedIds([id, 'good_id']))
    await expect(store.put(photo())).rejects.toThrow(TypeError)
    expect(await store.getMeta(mediaId(id))).toBeUndefined()
    expect((await store.put(photo())).id).toBe('good_id')
  })

  it.each(UNUSABLE_IDS)('treats %j as an unknown id', async id => {
    const store = open(sequentialIds())
    await store.put(photo())
    expect(await store.getMeta(mediaId(id))).toBeUndefined()
    expect(await store.read(mediaId(id))).toBeUndefined()
    await expect(store.delete(mediaId(id))).resolves.toBeUndefined()
    expect(await store.read(mediaId('media_1'))).toStrictEqual(ABC)
  })

  it.each([
    ['bytes', { bytes: 'abc' }],
    ['bytes', { bytes: ABC.buffer }],
    ['kind', { kind: 'document' }],
    ['origin', { origin: 'web' }],
    ['mime', { mime: '' }],
    ['mime', { mime: 'image/png\r\nx-injected: 1' }],
    ['capturedLive', { capturedLive: 'yes' }],
    ['caseId', { caseId: '' }],
    ['durationSeconds', { durationSeconds: Number.NaN }],
    ['durationSeconds', { durationSeconds: -1 }],
    ['durationSeconds', { durationSeconds: Number.POSITIVE_INFINITY }],
    ['label', { label: 5 }],
  ])('rejects input with an invalid %s and stores nothing', async (field, overrides) => {
    const store = open(scriptedIds(['bad', 'bad']))
    const error: unknown = await store.put({ ...photo(), ...overrides } as unknown as PutInput).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(TypeError)
    expect(String(error)).toContain(field)
    expect(String(error)).not.toContain('x-injected')
    expect(await store.getMeta(mediaId('bad'))).toBeUndefined()
    // The id was not used up by a file or an entry: the same id can be stored afterwards.
    expect((await store.put(photo())).id).toBe('bad')
  })

  it('cannot be changed through the values it took or handed out', async () => {
    const store = open(sequentialIds())
    const content = Uint8Array.from(ABC)
    const meta = await store.put(photo({ bytes: content, label: 'original' }))

    content.fill(0)
    meta.label = 'changed through the result'
    const firstRead = await store.read(meta.id)
    firstRead?.fill(255)
    const firstMeta = await store.getMeta(meta.id)
    if (firstMeta !== undefined) firstMeta.mime = 'text/html'

    expect(await store.read(meta.id)).toStrictEqual(ABC)
    expect(await store.getMeta(meta.id)).toMatchObject({ label: 'original', mime: 'image/jpeg', sha256: SHA256_ABC })
  })

  it('clears everything and can be used again', async () => {
    const store = open(scriptedIds(['m1', 'm2', 'm1']))
    const first = await store.put(photo())
    const second = await store.put(photo())

    await store.clear()

    expect(await store.getMeta(first.id)).toBeUndefined()
    expect(await store.read(second.id)).toBeUndefined()
    const again = await store.put(photo({ label: 'after the reset' }))
    expect(again.id).toBe('m1')
    expect(await store.read(again.id)).toStrictEqual(ABC)
    await store.clear()
    await store.clear()
  })
})

describe('memory and file media store', () => {
  it('answer the same calls with the same results', async () => {
    const run = async (store: MediaStore) => {
      const first = await store.put(photo({ caseId: asId<CaseId>('case_1'), label: 'tap' }))
      const second = await store.put(photo({ bytes: binaryContent(1000), kind: 'video', mime: 'video/mp4', durationSeconds: 3 }))
      const duplicate = await store.put(photo()).catch((error: unknown) => String(error))
      const invalid = await store.put(photo({ mime: '' })).catch((error: unknown) => String(error))
      await store.delete(first.id)
      return {
        first,
        second,
        duplicate,
        invalid,
        metaOfDeleted: await store.getMeta(first.id),
        contentOfDeleted: await store.read(first.id),
        metaOfKept: await store.getMeta(second.id),
        contentOfKept: await store.read(second.id),
      }
    }
    const ids = () => scriptedIds(['m1', 'm2', 'm2', 'm3'])
    const fromMemory = await run(implementations[0].open(ids()))
    const fromFiles = await run(implementations[1].open(ids()))
    expect(fromFiles).toStrictEqual(fromMemory)
    expect(fromFiles.duplicate).toContain('media m2 is already stored')
  })
})

describe('file media store', () => {
  const modeOf = (path: string): number => statSync(path).mode & 0o777
  const onPosix = process.platform !== 'win32'

  it('reads a bounded range, including integrity checks and missing data', async () => {
    const dir = tempDir(), store = openFs(dir, sequentialIds())
    const meta = await store.put(photo())
    expect(await store.readRange!(meta.id,1,2,meta.sha256)).toEqual(new Uint8Array([98]))
    expect(await store.readRange!(meta.id,0,0)).toEqual(new Uint8Array())
    expect(await store.readRange!(meta.id,0,1,'wrong')).toBeUndefined()
    expect(await store.readRange!(meta.id,-1,0)).toBeUndefined()
    await store.delete(meta.id)
    expect(await store.readRange!(meta.id,0,0)).toBeUndefined()
  })

  it('writes two files per item alongside the private writer lock', async () => {
    const dir = join(tempDir(), 'media')
    const store = openFs(dir, sequentialIds())
    const meta = await store.put(
      photo({ label: '../../etc/passwd', mime: 'image/../../evil', caseId: asId<CaseId>('../case') }),
    )

    expect(readdirSync(dir).sort()).toEqual(['.attachment-writer.sqlite', 'media_1.bin', 'media_1.json'])
    expect(readFileSync(join(dir, 'media_1.bin'))).toStrictEqual(Buffer.from('abc'))
    expect(JSON.parse(readFileSync(join(dir, 'media_1.json'), 'utf8'))).toStrictEqual(meta)
  })

  it.runIf(onPosix)('creates its directory with 0700 and its files with 0600', async () => {
    const base = tempDir()
    const dir = join(base, 'data', 'media')
    const store = openFs(dir, sequentialIds())
    await store.put(photo())

    expect(modeOf(join(base, 'data'))).toBe(0o700)
    expect(modeOf(dir)).toBe(0o700)
    expect(modeOf(join(dir, 'media_1.bin'))).toBe(0o600)
    expect(modeOf(join(dir, 'media_1.json'))).toBe(0o600)
  })

  it('reads what an earlier instance stored: content and metadata survive a restart', async () => {
    const dir = join(tempDir(), 'media')
    const before = openFs(dir, sequentialIds('run1-'))
    const content = binaryContent(70_000)
    const video = await before.put(
      photo({ bytes: content, kind: 'video', mime: 'video/mp4', capturedLive: true, caseId: asId<CaseId>('case_1'), durationSeconds: 8, label: 'drip' }),
    )
    const still = await before.put(photo())

    const after = openFs(dir, sequentialIds('run2-'))
    expect(await after.getMeta(video.id)).toStrictEqual(video)
    expect(await after.getMeta(still.id)).toStrictEqual(still)
    const read = await after.read(video.id)
    expect(read !== undefined && Buffer.from(read).equals(content)).toBe(true)
    expect(await after.read(still.id)).toStrictEqual(ABC)

    const added = await after.put(photo({ label: 'second run' }))
    expect(added.id).toBe('run2-media_1')
    await after.delete(video.id)
    expect(await before.getMeta(video.id)).toBeUndefined()
    expect(await before.getMeta(added.id)).toStrictEqual(added)
  })

  it('does not overwrite an item of an earlier run when the generator repeats an id', async () => {
    const dir = join(tempDir(), 'media')
    const first = await openFs(dir, scriptedIds(['m1'])).put(photo({ label: 'evidence' }))

    const restarted = openFs(dir, scriptedIds(['m1']))
    await expect(restarted.put(photo({ bytes: new TextEncoder().encode('overwrite') }))).rejects.toThrow('media m1 is already stored')

    expect(await restarted.getMeta(first.id)).toStrictEqual(first)
    expect(await restarted.read(first.id)).toStrictEqual(ABC)
    expect(readdirSync(dir).sort()).toEqual(['.attachment-writer.sqlite', 'm1.bin', 'm1.json'])
  })

  it('keeps reference media under its predetermined id across a restart and refuses to seed it twice', async () => {
    const dir = join(tempDir(), 'media')
    const seed = (): PutInput => photo({ origin: 'reference', id: mediaId('ref_boiler'), label: 'boiler' })
    const first = await openFs(dir, sequentialIds()).put(seed())

    const restarted = openFs(dir, sequentialIds())
    expect(await restarted.getMeta(mediaId('ref_boiler'))).toStrictEqual(first)
    await expect(restarted.put({ ...seed(), bytes: new TextEncoder().encode('other') })).rejects.toThrow(
      'media ref_boiler is already stored',
    )
    expect(await restarted.read(first.id)).toStrictEqual(ABC)
    expect(readdirSync(dir).sort()).toEqual(['.attachment-writer.sqlite', 'ref_boiler.bin', 'ref_boiler.json'])
  })

  describe('resolveInside', () => {
    const root = resolve(sep, 'srv', 'media')

    it('accepts a plain file name', () => {
      expect(resolveInside(root, 'media_1.bin')).toBe(join(root, 'media_1.bin'))
    })

    it.each(['../media_1.bin', '../../etc/passwd', '..', '.', '', 'sub/media_1.bin', './media_1.bin', 'a/../b.bin', '/etc/passwd', 'media_1.bin/'])(
      'rejects %j',
      name => {
        expect(resolveInside(root, name)).toBeUndefined()
      },
    )

    it('never returns the directory itself, not even for the file system root', () => {
      expect(resolveInside(resolve(sep), '')).toBeUndefined()
      expect(resolveInside(resolve(sep), '..')).toBeUndefined()
      expect(resolveInside(resolve(sep), 'media_1.bin')).toBe(join(resolve(sep), 'media_1.bin'))
    })
  })

  it('does not reach files outside its directory, whatever id is asked for', async () => {
    const base = tempDir()
    const dir = join(base, 'media')
    const store = openFs(dir, sequentialIds())
    const inside = await store.put(photo())
    // A complete item right next to the media directory: exactly what "../outside" would address.
    const outsideMeta = JSON.stringify({ ...inside, id: 'outside' })
    writeFileSync(join(base, 'outside.bin'), 'secret')
    writeFileSync(join(base, 'outside.json'), outsideMeta)

    for (const id of ['../outside', `..${sep}outside`, join(base, 'outside'), 'media/../../outside', '%2e%2e%2foutside']) {
      expect(await store.getMeta(mediaId(id))).toBeUndefined()
      expect(await store.read(mediaId(id))).toBeUndefined()
      await store.delete(mediaId(id))
    }

    expect(readFileSync(join(base, 'outside.bin'), 'utf8')).toBe('secret')
    expect(readFileSync(join(base, 'outside.json'), 'utf8')).toBe(outsideMeta)
    expect(await store.read(inside.id)).toStrictEqual(ABC)
  })

  it('writes nothing outside its directory when the generator misbehaves', async () => {
    const base = tempDir()
    const dir = join(base, 'media')
    const store = openFs(dir, scriptedIds(['../escape', join(base, 'absolute'), 'sub/item']))

    await expect(store.put(photo())).rejects.toThrow(TypeError)
    await expect(store.put(photo())).rejects.toThrow(TypeError)
    await expect(store.put(photo())).rejects.toThrow(TypeError)

    expect(readdirSync(base)).toEqual(['media'])
    expect(readdirSync(dir)).toEqual([])
  })

  it.runIf(onPosix)('does not follow a symlink that sits under one of its names', async () => {
    const base = tempDir()
    const dir = join(base, 'media')
    const store = openFs(dir, sequentialIds())
    const real = await store.put(photo())
    writeFileSync(join(base, 'secret.txt'), 'secret')
    writeFileSync(join(base, 'foreign.json'), JSON.stringify({ ...real, id: 'linkedmeta' }))

    // Content is a link to a file outside, next to honest metadata.
    writeFileSync(join(dir, 'linked.json'), JSON.stringify({ ...real, id: 'linked' }))
    symlinkSync(join(base, 'secret.txt'), join(dir, 'linked.bin'))
    // Metadata is a link to a file outside.
    symlinkSync(join(base, 'foreign.json'), join(dir, 'linkedmeta.json'))
    writeFileSync(join(dir, 'linkedmeta.bin'), 'abc')

    expect(await store.getMeta(mediaId('linked'))).toMatchObject({ id: 'linked' })
    expect(await store.read(mediaId('linked'))).toBeUndefined()
    expect(await store.getMeta(mediaId('linkedmeta'))).toBeUndefined()
    expect(await store.read(mediaId('linkedmeta'))).toBeUndefined()

    await store.delete(mediaId('linked'))
    await store.delete(mediaId('linkedmeta'))
    expect(readdirSync(dir).sort()).toEqual(['.attachment-writer.sqlite', 'media_1.bin', 'media_1.json'])
    expect(readFileSync(join(base, 'secret.txt'), 'utf8')).toBe('secret')
    expect(existsSync(join(base, 'foreign.json'))).toBe(true)
  })

  it('treats an item with missing or unreadable metadata as unknown', async () => {
    const dir = join(tempDir(), 'media')
    const store = openFs(dir, sequentialIds())
    const real = await store.put(photo())

    writeFileSync(join(dir, 'orphan.bin'), 'abc')
    writeFileSync(join(dir, 'notjson.bin'), 'abc')
    writeFileSync(join(dir, 'notjson.json'), '{"id":"notjson", truncated')
    writeFileSync(join(dir, 'wrongshape.bin'), 'abc')
    writeFileSync(join(dir, 'wrongshape.json'), JSON.stringify({ ...real, id: 'wrongshape', kind: 'document' }))
    writeFileSync(join(dir, 'otherid.bin'), 'abc')
    writeFileSync(join(dir, 'otherid.json'), JSON.stringify(real))

    for (const id of ['orphan', 'notjson', 'wrongshape', 'otherid']) {
      expect(await store.getMeta(mediaId(id))).toBeUndefined()
      expect(await store.read(mediaId(id))).toBeUndefined()
    }
    expect(await store.read(real.id)).toStrictEqual(ABC)
  })

  it('treats metadata without its content as content that is gone', async () => {
    const dir = join(tempDir(), 'media')
    const store = openFs(dir, sequentialIds())
    const meta = await store.put(photo())
    rmSync(join(dir, 'media_1.bin'))

    expect(await store.getMeta(meta.id)).toStrictEqual(meta)
    expect(await store.read(meta.id)).toBeUndefined()
    await store.delete(meta.id)
    expect(readdirSync(dir)).toEqual(['.attachment-writer.sqlite'])
  })

  it('matches ids exactly, also on a volume that ignores case', async () => {
    const dir = join(tempDir(), 'media')
    const store = openFs(dir, scriptedIds(['Media_A']))
    const meta = await store.put(photo())

    for (const variant of ['media_a', 'MEDIA_A']) {
      expect(await store.getMeta(mediaId(variant))).toBeUndefined()
      expect(await store.read(mediaId(variant))).toBeUndefined()
      await store.delete(mediaId(variant))
    }
    expect(await store.getMeta(meta.id)).toStrictEqual(meta)
    expect(await store.read(meta.id)).toStrictEqual(ABC)
  })

  it('holds publication and deletion behind the same directory lock as recovery', async () => {
    const dir = join(tempDir(), 'media')
    const store = openFs(dir, sequentialIds())
    const original = await store.put(photo())
    let deletion: Promise<void> | undefined
    let publication: ReturnType<MediaStore['put']> | undefined
    await withMediaWriterLock(join(dir, '.attachment-writer.sqlite'), async () => {
      deletion = store.delete(original.id)
      publication = store.put(photo())
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(await store.read(original.id)).toStrictEqual(ABC)
      expect(existsSync(join(dir, 'media_2.json'))).toBe(false)
    })
    await Promise.all([deletion, publication])
    expect(await store.read(original.id)).toBeUndefined()
    expect(existsSync(join(dir, 'media_2.json'))).toBe(true)
  })

  it('recovers a dead writer’s proven unpublished data while preserving live, unrelated and committed files', async () => {
    const dir = join(tempDir(), 'media')
    mkdirSync(dir)
    const interrupted = (id: string, pid = 2_147_483_647) => join(dir, `.publish-${pid}-${'a'.repeat(32)}-${id}.bin`)
    for (const id of ['lost','finished','different']) writeFileSync(interrupted(id), ABC, {mode:0o600})
    linkSync(interrupted('lost'), join(dir, 'lost.bin'))
    linkSync(interrupted('finished'), join(dir, 'finished.bin'))
    writeFileSync(join(dir,'finished.json'), '{}')
    writeFileSync(join(dir,'different.bin'), 'unrelated')
    writeFileSync(interrupted('live',process.pid), ABC, {mode:0o600})
    writeFileSync(join(dir,'legacy.bin'), ABC)
    const store = openFs(dir, sequentialIds())
    await store.put(photo())
    expect(existsSync(join(dir,'lost.bin'))).toBe(false)
    expect(existsSync(interrupted('lost'))).toBe(false)
    for (const id of ['finished','different','legacy']) expect(existsSync(join(dir,id+'.bin'))).toBe(true)
    expect(existsSync(interrupted('live',process.pid))).toBe(true)
  })

  it('removes the content again when the metadata cannot be written', async () => {
    const dir = join(tempDir(), 'media')
    const store = openFs(dir, scriptedIds(['m1', 'm2']))
    mkdirSync(join(dir, 'm1.json'))

    await expect(store.put(photo())).rejects.toThrow()

    expect(readdirSync(dir).sort()).toEqual(['.attachment-writer.sqlite', 'm1.json'])
    expect(await store.getMeta(mediaId('m1'))).toBeUndefined()
    expect((await store.put(photo())).id).toBe('m2')
  })

  it('clears only the files it wrote', async () => {
    const dir = join(tempDir(), 'media')
    const store = openFs(dir, sequentialIds())
    await store.put(photo())
    await store.put(photo())
    writeFileSync(join(dir, 'notes.txt'), 'not ours')
    writeFileSync(join(dir, '.keep'), '')
    mkdirSync(join(dir, 'archive'))

    await store.clear()

    expect(readdirSync(dir).sort()).toEqual(['.attachment-writer.sqlite', '.keep', 'archive', 'notes.txt'])
  })

  it('keeps working when its directory is removed while it runs', async () => {
    const dir = join(tempDir(), 'media')
    const store = openFs(dir, sequentialIds())
    const lost = await store.put(photo())
    rmSync(dir, { recursive: true })

    expect(await store.getMeta(lost.id)).toBeUndefined()
    expect(await store.read(lost.id)).toBeUndefined()
    await store.delete(lost.id)
    await store.clear()
    const meta = await store.put(photo())
    expect(await store.read(meta.id)).toStrictEqual(ABC)
    if (onPosix) expect(modeOf(dir)).toBe(0o700)
  })

  it('fails at creation, not at the first upload, if the directory cannot be used', () => {
    const base = tempDir()
    writeFileSync(join(base, 'a-file'), 'x')
    expect(() => openFs(join(base, 'a-file'), sequentialIds())).toThrow()
    expect(() => openFs(join(base, 'a-file', 'media'), sequentialIds())).toThrow()
  })
})

import { mediaQuotaFromEnv, withMediaQuota, withMediaWriterLock } from './media-quota'
import { createHash, randomUUID } from 'node:crypto'
import { constants, mkdirSync } from 'node:fs'
import { link, lstat, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { isoTime } from '@core/contracts'
import type { Clock, IdGenerator, MediaId, MediaStore, StoredMedia } from '@core/contracts'
import {
  chooseMediaId,
  decodeStoredMedia,
  describeMedia,
  encodeStoredMedia,
  isUsableMediaId,
  mediaAlreadyStored,
} from './media-meta'
import type { MediaPutInput } from './media-meta'

const OWNER_ONLY_DIR = 0o700
const OWNER_ONLY_FILE = 0o600
const CONTENT_SUFFIX = '.bin'
const META_SUFFIX = '.json'
/** The store only ever creates plain files, so a symlink that sits under one of its names is not followed. */
const READ_OWN_FILE = constants.O_RDONLY | constants.O_NOFOLLOW

/**
 * The path of a file directly inside root, or undefined if the name leads anywhere else. Ids are generated
 * and checked against a pattern before they get here; this is the second guard, and it holds on its own.
 */
export function resolveInside(root: string, name: string): string | undefined {
  const target = resolve(root, name)
  return target !== root && dirname(target) === root && basename(target) === name ? target : undefined
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

/** Nothing there, a symlink or a directory: in each case not a file this store wrote. */
const NOT_OWN_FILE = new Set(['ENOENT', 'ELOOP', 'EISDIR'])

async function readOwnFile(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path, { flag: READ_OWN_FILE })
  } catch (error) {
    if (NOT_OWN_FILE.has(errorCode(error) ?? '')) return undefined
    throw error
  }
}

async function readMetaFile(path: string): Promise<StoredMedia | undefined> {
  const file = await readOwnFile(path)
  return file === undefined ? undefined : decodeStoredMedia(file.toString('utf8'))
}

async function removeQuietly(path: string): Promise<void> {
  // Tidying up after a failed write. The caller reports that failure, not a second one from here.
  await rm(path, { force: true }).catch(() => undefined)
}

/** Creates the file, owner-only and flushed to disk. Fails with EEXIST instead of overwriting anything. */
async function writeNewFile(path: string, data: string | Uint8Array): Promise<void> {
  const file = await open(path, 'wx', OWNER_ONLY_FILE)
  try {
    await file.writeFile(data)
    await file.sync()
  } catch (error) {
    // From here on the file is ours, and incomplete.
    await removeQuietly(path)
    throw error
  } finally {
    await file.close()
  }
}

/**
 * The content as an array that owns exactly its bytes, as the memory store returns it. Normally that is the
 * memory the file was read into; a copy is only made if the Buffer shares its memory with something else.
 */
function toPlainBytes(buffer: Buffer): Uint8Array {
  const ownsItsMemory = buffer.byteOffset === 0 && buffer.buffer.byteLength === buffer.byteLength
  return ownsItsMemory ? new Uint8Array(buffer.buffer) : Uint8Array.from(buffer)
}

const STAGING_NAME = /^\.publish-(\d{1,10})-([a-f\d]{32})-([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.(bin|json)$/

function ownerExited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  try { process.kill(pid, 0); return false }
  catch (error) { return errorCode(error) === 'ESRCH' }
}

async function fileStat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) { if (errorCode(error) !== 'ENOENT') throw error }
}

/** A dead writer's stage is private. A published data link belongs to it only when both inode
 * and device match and a final metadata receipt was never installed. Older unmarked files stay untouched. */
async function recoverInterruptedWrites(dir: string) {
  for (const name of await readdir(dir)) {
    const match = STAGING_NAME.exec(name)
    if (!match || !ownerExited(Number(match[1]))) continue
    const [, , nonce, id, extension] = match
    const stage = resolve(dir, name)
    const original = await fileStat(stage)
    if (!original?.isFile() || (original.mode & 0o077n) !== 0n || (process.getuid && original.uid !== BigInt(process.getuid()))) continue
    const claimed = resolve(dir, `.publish-${process.pid}-${nonce}-${id}.${extension}`)
    try { await rename(stage, claimed) }
    catch (error) { if (errorCode(error) === 'ENOENT') continue; throw error }
    const staging = await fileStat(claimed)
    if (!staging?.isFile()) continue
    if (extension === 'bin' && !await fileStat(resolve(dir, id + '.json'))) {
      const contentPath = resolve(dir, id + '.bin')
      const content = await fileStat(contentPath)
      if (content?.isFile() && content.dev === staging.dev && content.ino === staging.ino) await rm(contentPath)
    }
    await rm(claimed, { force:true })
  }
}

interface ItemPaths {
  content: string
  meta: string
}

function isOwnFileName(name: string): boolean {
  return [CONTENT_SUFFIX, META_SUFFIX].some(
    suffix => name.endsWith(suffix) && isUsableMediaId(name.slice(0, -suffix.length)),
  )
}

/**
 * Media as plain files in one directory: <id>.bin holds the content, <id>.json the metadata. The names come
 * from the IdGenerator, or for reference media from the seed, never from anything a guest, a craftsman or a
 * model supplied. An item exists
 * once its metadata file exists, which is written last and removed first, so readers never see half an item.
 * There is no state in memory: a second instance on the same directory, or the next process, reads the same.
 */
export function createFsMediaStore(options: { dir: string; ids: IdGenerator; clock: Clock }): MediaStore {
  const root = resolve(options.dir)
  const quota = mediaQuotaFromEnv(root)
  // Here already, so that an unusable directory stops the start-up and not the first upload.
  mkdirSync(root, { recursive: true, mode: OWNER_ONLY_DIR })

  const writerLock = resolve(root, '.attachment-writer.sqlite')
  let recovery: Promise<void> | undefined
  const recover = () => recovery ??= recoverInterruptedWrites(root).catch(error => { recovery = undefined; throw error })

  function pathsOf(id: string): ItemPaths | undefined {
    if (!isUsableMediaId(id)) return undefined
    const content = resolveInside(root, id + CONTENT_SUFFIX)
    const meta = resolveInside(root, id + META_SUFFIX)
    return content === undefined || meta === undefined ? undefined : { content, meta }
  }

  async function writeItem(paths: ItemPaths, bytes: Uint8Array, meta: StoredMedia): Promise<void> {
    const prefix = resolve(root, `.publish-${process.pid}-${randomUUID().replaceAll('-', '')}-${meta.id}`)
    const dataStage = prefix + '.bin'
    const metaStage = prefix + '.json'
    let linked = false
    try {
      await writeNewFile(dataStage, bytes)
      await writeNewFile(metaStage, encodeStoredMedia(meta))
      await link(dataStage, paths.content)
      linked = true
      await link(metaStage, paths.meta)
    } catch (error) {
      if (linked) await removeQuietly(paths.content)
      throw error
    } finally {
      await Promise.all([removeQuietly(dataStage), removeQuietly(metaStage)])
    }
  }

  async function put(input: MediaPutInput): Promise<StoredMedia> {
    const meta = describeMedia(input, chooseMediaId(input, options.ids), isoTime(options.clock.now()))
    const paths = pathsOf(meta.id)
    if (paths === undefined) throw new TypeError('media cannot be stored: invalid id')
    // The directory may have been removed while the server runs (a reset by hand); uploads go on regardless.
    await mkdir(root, { recursive: true, mode: OWNER_ONLY_DIR })
    try {
      await withMediaWriterLock(writerLock, async () => {
        await recover()
        const write = () => writeItem(paths, input.bytes, meta)
        if (quota) await withMediaQuota(quota, input.bytes.byteLength + Buffer.byteLength(encodeStoredMedia(meta)), write)
        else await write()
      })
    } catch (error) {
      throw errorCode(error) === 'EEXIST' ? mediaAlreadyStored(meta.id, error) : error
    }
    return meta
  }

  async function getMeta(id: MediaId): Promise<StoredMedia | undefined> {
    const paths = pathsOf(id)
    const meta = paths === undefined ? undefined : await readMetaFile(paths.meta)
    // A case-insensitive volume also finds "ABC" when asked for "abc". Only the exact id counts.
    return meta?.id === id ? meta : undefined
  }

  async function read(id: MediaId): Promise<Uint8Array | undefined> {
    const paths = pathsOf(id)
    if (paths === undefined || (await getMeta(id)) === undefined) return undefined
    const content = await readOwnFile(paths.content)
    return content === undefined ? undefined : toPlainBytes(content)
  }

  async function readRange(id: MediaId, start: number, end: number, expectedDigest?: string) {
    const meta = await getMeta(id)
    const paths = pathsOf(id)
    if (!meta || !paths || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > meta.bytes) return
    let file
    try {
      file = await open(paths.content, READ_OWN_FILE | constants.O_NONBLOCK)
      const stat = await file.stat()
      if (!stat.isFile() || stat.size !== meta.bytes) return
      const digest = expectedDigest === undefined ? undefined : createHash('sha256')
      const output = new Uint8Array(end - start)
      const until = digest ? stat.size : end
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, until))
      for (let pos = digest ? 0 : start; pos < until;) {
        const {bytesRead} = await file.read(chunk, 0, Math.min(until-pos, chunk.length), pos)
        if (bytesRead === 0) return
        digest?.update(chunk.subarray(0, bytesRead))
        const from = Math.max(start, pos), to = Math.min(end, pos + bytesRead)
        if (from < to) output.set(chunk.subarray(from-pos, to-pos), from-start)
        pos += bytesRead
      }
      if (digest && digest.digest('hex') !== expectedDigest) return
      return output
    } catch (error) {
      if (!NOT_OWN_FILE.has(errorCode(error) ?? '')) throw error
    } finally { await file?.close() }
  }

  async function remove(id: MediaId): Promise<void> {
    const paths = pathsOf(id)
    if (paths === undefined) return
    const stored = await readMetaFile(paths.meta)
    if (stored !== undefined && stored.id !== id) return
    await rm(paths.meta, { force: true })
    await rm(paths.content, { force: true })
  }

  async function clear(): Promise<void> {
    const names = await readdir(root).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return []
      throw error
    })
    for (const name of names) {
      const path = isOwnFileName(name) ? resolveInside(root, name) : undefined
      if (path !== undefined) await rm(path, { force: true })
    }
  }

  return {
    put, getMeta, read, readRange,
    delete: id => withMediaWriterLock(writerLock, () => remove(id)),
    clear: () => withMediaWriterLock(writerLock, clear),
  }
}

import { PrivateSqliteDatabase } from '@shared/private-sqlite-file'
import { lstat, mkdir, opendir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

/** The same ordered roots on both processes give the main server and pilot one combined attachment budget. */
export function mediaQuotaFromEnv(root: string, env: NodeJS.ProcessEnv = process.env) {
  const limit = Number(env.MEDIA_STORAGE_MAX_BYTES || 0)
  if (!Number.isSafeInteger(limit) || limit < 0) throw Error('Invalid MEDIA_STORAGE_MAX_BYTES')
  if (!limit) return
  const configured: unknown = env.MEDIA_STORAGE_QUOTA_ROOTS ? JSON.parse(env.MEDIA_STORAGE_QUOTA_ROOTS) : [root]
  if (!Array.isArray(configured) || !configured.length || !configured.every(item => typeof item === 'string' && isAbsolute(item))) {
    throw Error('MEDIA_STORAGE_QUOTA_ROOTS must list absolute attachment directories')
  }
  const roots = [...new Set(configured.map(item => resolve(item)))].sort()
  if (!roots.includes(root)) throw Error('This attachment directory is missing from MEDIA_STORAGE_QUOTA_ROOTS')
  return {limit, roots}
}

type Quota = NonNullable<ReturnType<typeof mediaQuotaFromEnv>>

async function usedBytes(dir: string, remaining: number) {
  let total = 0
  let listing
  try { listing = await opendir(dir) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error }
  for await (const entry of listing) {
    if (!entry.isFile() || !/\.(bin|json)$/.test(entry.name)) continue
    try {
      const stat = await lstat(join(dir,entry.name))
      if (stat.isFile()) total += stat.size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (total > remaining) break
  }
  return total
}

// Opening and closing a second descriptor for a locked SQLite file in the same process can
// release a POSIX lock. Serialize same-process entry before checking the file or opening SQLite.
const localWriters = new Set<string>()

export class MediaWriterBusyError extends Error {
  constructor() { super('Media writer is busy') }
}

export async function withMediaWriterLock<T>(path: string, work: () => Promise<T>, options: { waitMs?: number; signal?: AbortSignal } = {}): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  path = join(await realpath(dirname(path)), basename(path))
  const deadline = Date.now() + (options.waitMs ?? 10_000)
  async function waitForWriter() {
    if (Date.now() >= deadline) throw new MediaWriterBusyError()
    await delay(25, undefined, { signal: options.signal })
  }
  while (localWriters.has(path)) {
    await waitForWriter()
  }
  localWriters.add(path)
  let db: DatabaseSync | undefined
  try {
    db = new PrivateSqliteDatabase(path, { timeout: 0 }, true)
    for (;;) {
      try {
        db.exec('BEGIN IMMEDIATE')
        break
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error
        await waitForWriter()
      }
    }
    options.signal?.throwIfAborted()
    return await work()
  } finally {
    try { db?.close() } finally { localWriters.delete(path) }
  }
}

/** Count and publication share a lock across every writer that uses these quota roots. */
export async function withMediaQuota<T>(quota: Quota, incomingBytes: number, write: () => Promise<T>): Promise<T> {
  const path = join(quota.roots[0]!, '.attachment-quota.sqlite')
  return withMediaWriterLock(path, async () => {
    let remaining = quota.limit - incomingBytes
    for (const root of quota.roots) {
      if (remaining < 0) break
      remaining -= await usedBytes(root, remaining)
    }
    if (remaining < 0) throw Error('Media storage limit reached')
    return await write()
  })
}

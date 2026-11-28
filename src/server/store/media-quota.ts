import { closeSync, constants, openSync } from 'node:fs'
import { lstat, mkdir, opendir } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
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

/** Every configured writer holds a process-safe lock across count + write. A crash releases the SQLite lock;
 * actual byte sizes (including incomplete attachment files) remain the authority after restart. */
export async function withMediaQuota<T>(quota: Quota, incomingBytes: number, write: () => Promise<T>): Promise<T> {
  const path = join(quota.roots[0]!, '.attachment-quota.sqlite')
  await mkdir(dirname(path),{recursive:true,mode:0o700})
  closeSync(openSync(path,constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,0o600))
  const db = new DatabaseSync(path,{timeout:0})
  try {
    const deadline = Date.now() + 10_000
    for (;;) {
      try { db.exec('BEGIN IMMEDIATE'); break }
      catch (error) {
        if ((error as {errcode?:number}).errcode !== 5 || Date.now() >= deadline) throw error
        await delay(25)
      }
    }
    let remaining = quota.limit - incomingBytes
    for (const root of quota.roots) {
      if (remaining < 0) break
      remaining -= await usedBytes(root, remaining)
    }
    if (remaining < 0) throw Error('Media storage limit reached')
    return await write()
  } finally { db.close() }
}

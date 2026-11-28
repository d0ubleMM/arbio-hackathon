// Private recovery metadata only. The provider keeps a stopped archive until the team deletes it.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

interface ProviderArchive { id: string; status: string; duration?: number }
interface ArchiveProvider {
  start(sessionId: string, name: string): Promise<{ id: string }>
  find(sessionId: string, name: string): Promise<ProviderArchive | undefined>
  stop(id: string): Promise<ProviderArchive>
  get(id: string): Promise<ProviderArchive>
}
interface Entry {
  operation: string
  session_id: string
  archive_id: string | null
  status: string
  attempts: number
  created_at: number
  duration: number | null
}
const terminal = new Set(['stopped', 'available', 'uploaded', 'expired', 'failed', 'deleted', 'absent'])
const MINUTE = 60_000
const columns = 'operation, session_id, archive_id, status, attempts, duration, created_at'

function checkDirectory(directory: string): void {
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('archive state requires a dedicated owner-only directory')
  }
}

function privateFile(path: string, create: boolean): void {
  const flags = create ? constants.O_RDWR | constants.O_CREAT : constants.O_RDONLY
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.nlink !== 1) throw new Error('invalid archive state file')
    if (create) fchmodSync(fd, 0o600)
    else if ((stat.mode & 0o077) !== 0) throw new Error('archive state file is not private')
  } finally { closeSync(fd) }
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

function checkSidecars(path: string): void {
  for (const suffix of ['-journal', '-wal', '-shm']) if (exists(path + suffix)) privateFile(path + suffix, false)
}

export function archiveDatabasePath(directory: string, project: string): string {
  const suffix = createHash('sha256').update(project).digest('hex').slice(0, 24)
  return join(directory, `archives-${suffix}.sqlite`)
}

export function archivesForCase(directory: string, project: string, caseRef: string) {
  const path = archiveDatabasePath(directory, project)
  checkDirectory(directory)
  privateFile(path, false)
  checkSidecars(path)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare('SELECT case_ref, archive_id, operation AS archive_name, status, duration, updated_at FROM room_archives WHERE case_ref = ? ORDER BY created_at').all(caseRef)
  } finally { db.close() }
}

export function openArchiveJournal(opts: {
  directory: string; project: string; enabled: boolean; background?: boolean; provider: ArchiveProvider; warn: (msg: string) => void; now?: () => number
}) {
  const path = archiveDatabasePath(opts.directory, opts.project)
  if (!opts.enabled && !exists(path)) return undefined
  mkdirSync(opts.directory, { recursive: true, mode: 0o700 })
  checkDirectory(opts.directory)
  privateFile(path + '.lock', true)
  checkSidecars(path + '.lock')
  // The process holds the SQLite lock for its lifetime. A crashed owner releases it at OS level.
  const lock = new DatabaseSync(path + '.lock')
  let opened: DatabaseSync | undefined
  try {
    lock.exec('BEGIN EXCLUSIVE')
    privateFile(path, true)
    checkSidecars(path)
    opened = new DatabaseSync(path)
    opened.exec(`PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS room_archives (
        operation TEXT PRIMARY KEY, case_ref TEXT NOT NULL, session_id TEXT NOT NULL, room_id TEXT NOT NULL,
        archive_id TEXT UNIQUE, status TEXT NOT NULL, duration INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`)
  } catch (err) {
    try { opened?.close() } finally { lock.close() }
    throw err
  }
  const db = opened
  const now = opts.now ?? Date.now
  const active = new Set<string>()
  const stopping = new Map<string, Promise<{durationSeconds?: number}>>()
  let sweep: Promise<void> | undefined
  let closed = false
  let released = false
  function retry(entry: Entry): void {
    const delay = Math.min(60 * MINUTE, MINUTE * 2 ** Math.min(entry.attempts, 6))
    db.prepare('UPDATE room_archives SET attempts = attempts + 1, retry_at = ?, updated_at = ? WHERE operation = ?').run(now() + delay, now(), entry.operation)
    opts.warn('archive stop unconfirmed; retained for recovery')
  }
  async function stop(entry: Entry): Promise<{durationSeconds?: number}> {
    if (terminal.has(entry.status)) return entry.duration ? { durationSeconds: entry.duration } : {}
    active.delete(entry.operation)
    const existing = stopping.get(entry.operation)
    if (existing) return existing
    db.prepare("UPDATE room_archives SET status = 'stop_pending', updated_at = ? WHERE operation = ?").run(now(), entry.operation)
    const run = (async () => {
      try {
        let id = entry.archive_id
        let observed: ProviderArchive | undefined
        if (!id) {
          // A crash or lost response after POST can leave a real archive without a local provider id.
          const found = await opts.provider.find(entry.session_id, entry.operation)
          if (!found) throw new Error('archive start outcome not yet known')
          id = found.id
          observed = found
          db.prepare('UPDATE room_archives SET archive_id = ?, updated_at = ? WHERE operation = ?').run(id, now(), entry.operation)
        }
        let result: ProviderArchive
        if (observed && terminal.has(observed.status)) {
          result = observed
        } else {
          try { result = await opts.provider.stop(id) } catch {
            try { result = await opts.provider.get(id) } catch (err) {
              // A missing known ID, plus a successful search of the same credentialed session, confirms
              // removal. A new start can take time to appear. Authentication or lookup failures stay pending.
              const status = (err as { response?: { status?: number } } | undefined)?.response?.status
              if (status !== 404 || now() - entry.created_at < 5 * MINUTE || await opts.provider.find(entry.session_id, entry.operation)) throw err
              result = { id, status: 'absent' }
            }
          }
        }
        if (result.id !== id || !terminal.has(result.status)) throw new Error('provider did not confirm archive stop')
        const duration = Number.isFinite(result.duration) && (result.duration ?? 0) > 0 ? result.duration! : null
        db.prepare('UPDATE room_archives SET status = ?, duration = ?, updated_at = ?, retry_at = 0 WHERE operation = ?').run(result.status, duration, now(), entry.operation)
        return duration ? { durationSeconds: duration } : {}
      } catch (err) {
        retry(entry)
        throw err
      }
    })()
    stopping.set(entry.operation, run)
    try { return await run } finally { stopping.delete(entry.operation) }
  }
  function recover(force = false): Promise<void> {
    if (sweep) return sweep
    if (closed) return Promise.resolve()
    sweep = (async () => {
      const rows = db.prepare(`SELECT ${columns} FROM room_archives WHERE status IN ('starting','recording','stop_pending') AND retry_at <= ?`).all(force ? Number.MAX_SAFE_INTEGER : now()) as unknown as Entry[]
      for (const row of rows) {
        if (!active.has(row.operation)) await stop(row).catch(() => {})
      }
    })().finally(() => { sweep = undefined })
    return sweep
  }
  const timer = opts.background !== false ? setInterval(() => { void recover().catch(() => opts.warn('archive recovery database error')) }, MINUTE) : undefined
  timer?.unref()
  if (opts.background !== false) void recover().catch(() => opts.warn('initial archive recovery database error'))
  return {
    async start(roomId: string, sessionId: string, caseRef: string) {
      if (!opts.enabled || closed) throw new Error('room recording disabled')
      const operation = `arbio-${randomUUID()}`
      db.prepare("INSERT INTO room_archives(operation,case_ref,room_id,session_id,status,created_at,updated_at) VALUES(?,?,?,?,'starting',?,?)").run(operation, caseRef, roomId, sessionId, now(), now())
      active.add(operation)
      try {
        const { id } = await opts.provider.start(sessionId, operation)
        if (!id) throw new Error('provider returned no archive id')
        if (released) return { recordingId: operation, stopPending: true as const }
        db.prepare("UPDATE room_archives SET archive_id = ?, status = CASE WHEN status = 'starting' THEN 'recording' ELSE status END, updated_at = ? WHERE operation = ?").run(id, now(), operation)
        return { recordingId: id }
      } catch (err) {
        active.delete(operation)
        const status = (err as { response?: { status?: number } } | undefined)?.response?.status
        if (!released && (status === 400 || status === 401 || status === 403)) {
          db.prepare("UPDATE room_archives SET status = 'rejected', updated_at = ? WHERE operation = ?").run(now(), operation)
          throw new Error('provider refused archive start')
        }
        opts.warn('archive start unconfirmed; retained for recovery')
        if (!closed) void recover().catch(() => opts.warn('archive recovery database error'))
        return { recordingId: operation, stopPending: true as const }
      }
    },
    async stop(id: string): Promise<{ durationSeconds?: number; recordingId?: string }> {
      if (released) throw new Error('archive journal closed')
      const row = db.prepare(`SELECT ${columns} FROM room_archives WHERE archive_id = ? OR operation = ?`).get(id, id) as unknown as Entry | undefined
      if (!row) throw new Error('unknown recording')
      const result = await stop(row)
      if (row.operation !== id) return result
      const settled = db.prepare('SELECT archive_id FROM room_archives WHERE operation = ?').get(id)
      return typeof settled?.archive_id === 'string' ? { ...result, recordingId: settled.archive_id } : result
    },
    async stopRoom(roomId: string) {
      const rows = db.prepare(`SELECT ${columns} FROM room_archives WHERE room_id = ? AND status IN ('starting','recording','stop_pending')`).all(roomId) as unknown as Entry[]
      for (const row of rows) await stop(row).catch(() => {})
    },
    recover,
    pendingCount() {
      return Number(db.prepare("SELECT count(*) AS total FROM room_archives WHERE status IN ('starting','recording','stop_pending')").get()?.total)
    },
    async close() {
      if (closed) return
      closed = true
      clearInterval(timer)
      try { await sweep; await Promise.allSettled([...stopping.values()]) } finally { released = true; db.close(); lock.close() }
    },
  }
}

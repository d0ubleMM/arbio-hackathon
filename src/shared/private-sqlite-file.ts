import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, type BigIntStats } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync, type DatabaseSyncOptions } from 'node:sqlite'

const connections = new Map<string, { count: number; exclusive: boolean }>()

function checkFile(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || (process.geteuid && stat.uid !== BigInt(process.geteuid()))) {
    throw Error('Expected a private regular SQLite file')
  }
}

/** Only create or tighten an existing file before the first SQLite connection opens it.
 * Closing an ordinary descriptor for a live database or its shared memory can release POSIX locks. */
function prepareFile(directory: string, name: string, create: boolean, inUse: boolean, readOnly: boolean) {
  if (!name || name === '.' || name === '..' || basename(name) !== name) throw Error('Invalid SQLite filename')
  const file = join(directory, basename(name))
  let old = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!old && create) {
    try {
      // Exclusive creation never opens an existing file or truncates a concurrent writer's database.
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try { fchmodSync(fd, 0o600) } finally { closeSync(fd) }
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    old = lstatSync(file, { bigint: true })
  }
  if (!old) return
  checkFile(old)
  if (readOnly) {
    if (process.geteuid && (old.mode & 0o077n) !== 0n) throw Error('SQLite file is not private')
    return
  }
  if (!process.geteuid || (old.mode & 0o777n) === 0o600n) return
  if (inUse) throw Error('Permissions changed while the SQLite file was open')
  // This descriptor only repairs permissions. It cannot read content and never follows a link.
  const fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd, { bigint: true })
    checkFile(opened)
    if (opened.dev !== old.dev || opened.ino !== old.ino) throw Error('SQLite file changed while opening')
    fchmodSync(fd, 0o600)
  } finally { closeSync(fd) }
}

/** In a shared sticky ancestor, other users cannot replace an existing trusted-owned child.
 * The database directory itself must reserve uncreated journal and WAL filenames for its owner. */
function checkDirectory(directory: string) {
  const uid = process.geteuid?.()
  if (uid === undefined) return
  for (let path = directory; ; path = dirname(path)) {
    const dir = lstatSync(path)
    const shared = (dir.mode & 0o022) !== 0
    const trustedOwner = dir.uid === uid || dir.uid === 0
    if (!dir.isDirectory() || !trustedOwner || (shared && (path === directory || !(dir.mode & 0o1000)))) {
      throw Error('SQLite files require a trusted directory')
    }
    if (dirname(path) === path) return
  }
}

export class PrivateSqliteDatabase extends DatabaseSync {
  readonly #key: string

  constructor(path: string, options: DatabaseSyncOptions = {}, exclusive = false) {
    const directory = dirname(path)
    if (!options.readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 })
    const root = realpathSync(directory)
    checkDirectory(root)
    const name = basename(path)
    const key = join(root, name)
    const current = connections.get(key)
    if (current && (exclusive || current.exclusive)) throw Error('SQLite database is locked by an existing connection')
    prepareFile(root, name, !options.readOnly, !!current, !!options.readOnly)
    for (const suffix of ['-wal', '-shm', '-journal']) prepareFile(root, name + suffix, false, !!current, !!options.readOnly)
    super(key, options)
    this.#key = key
    connections.set(key, { count: (current?.count ?? 0) + 1, exclusive })
  }

  override close() {
    if (!this.isOpen) return
    super.close()
    const current = connections.get(this.#key)!
    if (--current.count === 0) connections.delete(this.#key)
  }
}

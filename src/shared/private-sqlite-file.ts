import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync, type DatabaseSyncOptions } from 'node:sqlite'

const connections = new Map<string, { count: number; exclusive: boolean }>()

function checkFile(stat: ReturnType<typeof fstatSync>) {
  if (!stat.isFile() || stat.nlink !== 1 || (process.geteuid && stat.uid !== process.geteuid())) {
    throw Error('Expected a private regular SQLite file')
  }
}

/** Only create or tighten an existing file before the first SQLite connection opens it.
 * Closing an ordinary descriptor for a live database or its shared memory can release POSIX locks. */
function prepareFile(path: string, create: boolean, inUse: boolean, readOnly: boolean) {
  const old = lstatSync(path, { throwIfNoEntry: false })
  if (old) {
    checkFile(old)
    if (readOnly) {
      if ((old.mode & 0o077) !== 0) throw Error('SQLite file is not private')
      return
    }
    if ((old.mode & 0o777) === 0o600) return
    if (inUse) throw Error('Permissions changed while the SQLite file was open')
  } else if (!create) return
  const flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const fd = openSync(path, flags | (create ? constants.O_CREAT : 0), 0o600)
  try {
    checkFile(fstatSync(fd))
    fchmodSync(fd, 0o600)
  } finally { closeSync(fd) }
}

export class PrivateSqliteDatabase extends DatabaseSync {
  readonly #key: string

  constructor(path: string, options: DatabaseSyncOptions = {}, exclusive = false) {
    const directory = dirname(path)
    if (!options.readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 })
    const key = join(realpathSync(directory), basename(path))
    const current = connections.get(key)
    if (current && (exclusive || current.exclusive)) throw Error('SQLite database is locked by an existing connection')
    prepareFile(key, !options.readOnly, !!current, !!options.readOnly)
    for (const suffix of ['-wal', '-shm', '-journal']) prepareFile(key + suffix, false, !!current, !!options.readOnly)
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

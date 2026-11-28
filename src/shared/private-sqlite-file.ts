import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from 'node:fs'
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
function prepareFile(directory: string, name: string, create: boolean, inUse: boolean, readOnly: boolean) {
  if (!name || name === '.' || name === '..' || basename(name) !== name) throw Error('Invalid SQLite filename')
  const file = join(directory, basename(name))
  let old = lstatSync(file, { throwIfNoEntry: false })
  if (!old && create) {
    try {
      // Exclusive creation never opens an existing file or truncates a concurrent writer's database.
      writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    old = lstatSync(file)
  }
  if (!old) return
  checkFile(old)
  if (readOnly) {
    if ((old.mode & 0o077) !== 0) throw Error('SQLite file is not private')
    return
  }
  if ((old.mode & 0o777) === 0o600) return
  if (inUse) throw Error('Permissions changed while the SQLite file was open')
  // This descriptor only repairs permissions. It cannot read content and never follows a link.
  const fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    checkFile(opened)
    if (opened.dev !== old.dev || opened.ino !== old.ino) throw Error('SQLite file changed while opening')
    fchmodSync(fd, 0o600)
  } finally { closeSync(fd) }
}

export class PrivateSqliteDatabase extends DatabaseSync {
  readonly #key: string

  constructor(path: string, options: DatabaseSyncOptions = {}, exclusive = false) {
    const directory = dirname(path)
    if (!options.readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 })
    const root = realpathSync(directory)
    const parent = lstatSync(root)
    const uid = process.geteuid?.()
    if ((uid !== undefined && parent.uid !== uid && parent.uid !== 0) || ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)) {
      throw Error('SQLite files require a trusted directory')
    }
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

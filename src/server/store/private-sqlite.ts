import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'

const OWNER_ONLY_DIR = 0o700
const OWNER_ONLY_FILE = 0o600

/**
 * SQLite creates its files with the permissions of the umask and gives the -wal and -shm files the mode of
 * the main file. So the main file is created here first, owner-only, and tightened if it already existed.
 * A parent directory that already exists is left as it is: it may be shared with other things.
 */
export function preparePrivateSqliteFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: OWNER_ONLY_DIR })
  for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    const flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK
    let fd: number
    try {
      fd = openSync(file, file === path ? flags | constants.O_CREAT : flags, OWNER_ONLY_FILE)
    } catch (error) {
      if (file !== path && (error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a private regular SQLite file')
      fchmodSync(fd, OWNER_ONLY_FILE)
    } finally {
      closeSync(fd)
    }
  }
}

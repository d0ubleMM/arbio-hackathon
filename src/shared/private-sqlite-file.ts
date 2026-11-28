import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * SQLite creates its files with the permissions of the umask and gives the -wal and -shm files the mode of
 * the main file. So the main file is created here first, owner-only, and tightened if it already existed.
 * A parent directory that already exists is left as it is: it may be shared with other things.
 */
export function preparePrivateSqliteFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    const flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK
    let fd: number
    try {
      fd = openSync(file, file === path ? flags | constants.O_CREAT : flags, 0o600)
    } catch (error) {
      if (file !== path && (error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a private regular SQLite file')
      fchmodSync(fd, 0o600)
    } finally {
      closeSync(fd)
    }
  }
}

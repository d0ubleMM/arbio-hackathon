import { randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const filename = 'login-proxy-key'
const defaultData = fileURLToPath(new URL('../../../var/pilot', import.meta.url))

function readPrivateKey(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || (file.mode & 0o077) !== 0 || file.size !== 44) return
    const key = readFileSync(fd, 'utf8').trim()
    if (/^[A-Za-z0-9_-]{43}$/.test(key)) return key
  } finally { closeSync(fd) }
}

/** Publish a complete secret atomically when multiple local processes start together. */
export function localPilotLoginKey(data: string) {
  const path = join(data, filename)
  try {
    const existing = readPrivateKey(path)
    if (existing) return existing
    throw Error('Invalid pilot login proxy key file')
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
  const temp = path + '.' + randomBytes(12).toString('hex')
  writeFileSync(temp, randomBytes(32).toString('base64url') + '\n', { mode:0o600, flag:'wx' })
  try {
    try { linkSync(temp, path) }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  } finally { unlinkSync(temp) }
  const key = readPrivateKey(path)
  if (!key) throw Error('Invalid pilot login proxy key file')
  return key
}

/** Only a loopback upstream may receive attestations made with the pilot's local file. */
export function loginKeyForProxy(upstream: string) {
  const explicit = process.env.PILOT_LOGIN_PROXY_KEY?.trim()
  if (explicit) return explicit
  if (!['localhost','127.0.0.1','[::1]'].includes(new URL(upstream).hostname)) return
  try { return readPrivateKey(join(resolve(process.env.PILOT_DATA_DIR || defaultData), filename)) }
  catch { return undefined }
}

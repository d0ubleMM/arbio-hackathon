import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const env = { ...process.env }
const data = resolve(env.DATA_DIR || join(root, 'var', 'ticket-desk'))
mkdirSync(data, { recursive: true, mode: 0o700 })
// Resolve the operator's data directory once. Child services start in the project root.
process.chdir(data)
const directory = statSync('.')
if ((process.getuid && directory.uid !== process.getuid()) || (directory.mode & 0o022))
  throw Error('The desk data directory must be owned by the operator and writable only by its owner.')
const credentialFiles = new Set(['app-key', 'privacy-key', 'staff-passcode', 'whatsapp-webhook-key'])
function localSecret(file) {
  if (!credentialFiles.has(file)) throw Error('Unknown desk credential')
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  let fd
  try {
    fd = openSync(file, flags)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    // Publish the completed file atomically, including when two launchers start together.
    const staging = mkdtempSync('.desk-key-')
    const fresh = join(staging, 'key')
    try {
      writeFileSync(fresh, randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' })
      try { linkSync(fresh, file) } catch (err) { if (err.code !== 'EEXIST') throw err }
    } finally {
      try { unlinkSync(fresh) } catch (err) { if (err.code !== 'ENOENT') throw err }
      rmdirSync(staging)
    }
    fd = openSync(file, flags)
  }
  try {
    const meta = fstatSync(fd)
    if (!meta.isFile() || meta.nlink !== 1 || (meta.mode & 0o077) || meta.uid !== directory.uid || meta.size < 1 || meta.size > 512)
      throw Error('Invalid private desk credential: ' + file)
    const content = Buffer.alloc(meta.size)
    if (readSync(fd, content, 0, content.length, 0) !== content.length) throw Error('Incomplete desk credential')
    const value = content.toString('utf8').trim()
    if (!value) throw Error('Empty desk credential')
    return value
  } finally {
    closeSync(fd)
  }
}
env.APP_SECRET ||= localSecret('app-key')
env.PSEUDONYM_SECRET ||= localSecret('privacy-key')
env.STAFF_PASSCODE ||= localSecret('staff-passcode')
env.PILOT_STAFF_PASSCODE ||= env.STAFF_PASSCODE
env.DATA_DIR = data
env.PILOT_DATA_DIR ||= join(data, 'field')
env.PORT ||= '8827'
env.PILOT_PORT ||= '8828'
env.PUBLIC_BASE_URL ||= 'http://127.0.0.1:' + env.PORT
env.PILOT_URL ||= 'http://127.0.0.1:' + env.PILOT_PORT
env.PILOT_PUBLIC_URL ||= env.PILOT_URL
env.PILOT_SHARE_BASE_URL ||= env.PUBLIC_BASE_URL
env.PILOT_MAIN_EVENT_DB ||= join(data, 'events.sqlite')
env.ARBIO_TICKET_DESK = '1'
env.DEMO_MODE = '0'
env.PILOT_SIMULATED_JOBS = '0'
if (env.ARBIO_WHATSAPP === '1' && env.VONAGE_WHATSAPP_SANDBOX === '1')
  env.ARBIO_WHATSAPP_WEBHOOK_KEY ||= localSecret('whatsapp-webhook-key')
const children = new Set()
let stopping = false
function stop(code) {
  if (stopping) return
  stopping = true
  process.exitCode = code
  for (const child of children) child.kill('SIGTERM')
}
for (const script of ['src/server/index.ts', 'scripts/arbio-pilot.ts']) {
  const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: root, env, stdio: 'inherit' })
  children.add(child)
  child.once('error', () => stop(1))
  child.once('exit', (code) => {
    children.delete(child)
    stop(code ?? 1)
  })
}
process.once('SIGINT', () => stop(0))
process.once('SIGTERM', () => stop(0))
console.log('Ticket desk: ' + new URL('/staff/tickets', env.PUBLIC_BASE_URL).href)
if (!process.env.STAFF_PASSCODE) console.log('Local staff password file: ' + join(data, 'staff-passcode'))

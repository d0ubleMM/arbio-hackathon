import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { archiveDatabasePath, openArchiveJournal } from '../../src/adapters/vonage-video/archive-journal.ts'

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'arbio-archive-test-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const project = 'synthetic-project'
  const path = archiveDatabasePath(directory, project)
  const records = new Map<string, { id: string; name: string; session: string; status: string; duration: number }>()
  const warnings: string[] = []
  const calls: string[] = []
  let time = Date.now()
  const provider = {
    async start(session: string, name: string) {
      const id = `test-archive-${records.size + 1}`
      const record = { id, name, session, status: 'started', duration: 0 }
      records.set(id, record)
      return record
    },
    async find(session: string, name: string) {
      calls.push('find')
      return [...records.values()].find((a) => a.session === session && a.name === name)
    },
    async stop(id: string) {
      calls.push(`stop:${id}`)
      const record = records.get(id)
      if (!record || record.status !== 'started') throw new Error('cannot stop')
      Object.assign(record, { status: 'stopped', duration: 8 })
      return record
    },
    async get(id: string) {
      const record = records.get(id)
      if (!record) throw Object.assign(new Error('not found'), { response: { status: 404 } })
      return record
    },
  }
  const open = (enabled = true) => openArchiveJournal({ directory, project, enabled, provider, now: () => time, warn: (msg) => warnings.push(msg) })
  const rows = () => {
    const db = new DatabaseSync(path, { readOnly: true })
    try { return db.prepare('SELECT case_ref, archive_id, status, operation FROM room_archives ORDER BY created_at, rowid').all() }
    finally { db.close() }
  }
  return { directory, project, path, warnings, calls, records, provider, open, rows, advance(ms: number) { time += ms } }
}

test('recording is opt-in and a second owner cannot stop an active deployment', async (t) => {
  const f = fixture(t)
  assert.equal(f.open(false), undefined)
  assert.equal(existsSync(f.path), false)
  const owner = f.open()!
  try {
    const { recordingId } = await owner.start('room-a', 'session-a', 'case-a')
    assert.throws(() => f.open(), /locked/i)
    const peer = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite'
      const db = new DatabaseSync(process.argv[1], { timeout: 0 })
      try { db.exec('BEGIN EXCLUSIVE'); process.exitCode = 1 }
      catch (error) { if (error.errcode !== 5) throw error }
      finally { db.close() }
    `, f.path + '.lock'], { encoding: 'utf8' })
    assert.equal(peer.status, 0, peer.stderr)
    await owner.recover()
    assert.equal(f.records.get(recordingId)?.status, 'started')
    await owner.stop(recordingId)
    assert.equal(f.rows()[0]?.status, 'stopped')
    assert.equal(statSync(f.path).mode & 0o777, 0o600)
  } finally { await owner.close() }
})

test('definitive start refusals stay rejected across recovery and restart', async (t) => {
  const f = fixture(t)
  const owner = f.open()!
  try {
    for (const status of [404, 409]) {
      f.provider.start = async () => { throw Object.assign(new Error('refused'), { response: { status } }) }
      await assert.rejects(owner.start('room', 'session', 'case'), /provider refused/)
    }
    await owner.stopRoom('room')
    assert.equal(owner.pendingCount(), 0)
  } finally { await owner.close() }
  const next = f.open(false)!
  try {
    await next.recover(true)
    for (const row of f.rows()) {
      assert.equal(row.status, 'rejected')
      await next.stop(String(row.operation))
    }
    assert.equal(next.pendingCount(), 0)
    assert.deepEqual(f.calls, [])
  } finally { await next.close() }
})

test('orderly shutdown records a delayed start refusal before releasing the journal', async t => {
  const f = fixture(t)
  let respond!: () => void
  const gate = new Promise<void>(resolve => { respond = resolve })
  f.provider.start = async () => {
    await gate
    throw Object.assign(new Error('missing session'), { response: { status: 404 } })
  }
  const journal = f.open()!
  const start = assert.rejects(journal.start('room', 'session', 'case'), /provider refused/)
  const closing = journal.close()
  respond()
  await Promise.all([start, closing])
  const next = f.open(false)!
  try { assert.equal(next.pendingCount(), 0) } finally { await next.close() }
})

test('restart recovers only its running archive and preserves stopped archives and their scoped case references', async (t) => {
  const f = fixture(t)
  const first = f.open()!
  const a = await first.start('room-a', 'session-a', 'case-a')
  const b = await first.start('room-b', 'session-b', 'case-b')
  await first.stop(a.recordingId)
  await first.close() // loss of the process without room.close()
  f.calls.length = 0
  const reboot = f.open(false)!
  try {
    await reboot.recover()
    assert.deepEqual(f.calls, [`stop:${b.recordingId}`])
    await assert.rejects(reboot.start('room-c', 'session-c', 'case-c'), /disabled/)
    assert.deepEqual(f.rows().map((r) => [r.case_ref, r.archive_id, r.status]), [['case-a', a.recordingId, 'stopped'], ['case-b', b.recordingId, 'stopped']])
    const cli = spawnSync(process.execPath, [new URL('../../scripts/room-archives.ts', import.meta.url).pathname, 'case-a'], { encoding: 'utf8',
      env: { ...process.env, VONAGE_APPLICATION_ID: f.project, LIVE_ARCHIVE_STATE_DIR: f.directory } })
    assert.equal(cli.status, 0, cli.stderr)
    assert.deepEqual(JSON.parse(cli.stdout).map((r: {archive_id: string}) => r.archive_id), [a.recordingId])
  } finally { await reboot.close() }
})

test('a lost start acknowledgement is rediscovered by its private nonce and session; retry never starts a second archive', async (t) => {
  const f = fixture(t)
  const start = f.provider.start
  f.provider.start = async (session, name) => {
    assert.equal(f.rows()[0]?.operation, name, 'intent reached disk before the provider call')
    await start(session, name)
    throw new Error('response lost after provider started')
  }
  const find = f.provider.find
  f.provider.find = async () => { throw new Error('temporarily unavailable') }
  const first = f.open()!
  const pending = await first.start('room-a', 'session-a', 'case-a')
  assert.equal(pending.stopPending, true)
  await first.recover()
  await first.close()
  f.provider.find = find
  f.advance(2 * 60_000)
  await start('unrelated', pending.recordingId)
  const next = f.open(false)!
  try {
    await next.recover()
    const [tracked, unrelated] = [...f.records.values()]
    assert.equal(tracked?.status, 'stopped')
    assert.equal(unrelated?.status, 'started')
    assert.equal(f.rows()[0]?.archive_id, tracked?.id)
    assert.equal((await next.stop(pending.recordingId)).recordingId, tracked?.id)
  } finally { await next.close() }
})

test('a late provider start response cannot mark a confirmed stop as active again', async (t) => {
  const f = fixture(t)
  const first = f.open()!
  const start = f.provider.start
  let acknowledge!: () => void
  const hold = new Promise<void>((r) => { acknowledge = r })
  f.provider.start = async (s, n) => { const record = await start(s, n); await hold; return record }
  const pending = first.start('room', 'session', 'case')
  await first.stopRoom('room')
  acknowledge()
  await pending
  assert.equal(f.rows()[0]?.status, 'stopped')
  await first.close()
})

test('unknown or paused provider state and authorization failures remain pending; verified removal is recorded', async (t) => {
  const f = fixture(t)
  const first = f.open()!
  const { recordingId } = await first.start('room', 'session', 'case')
  f.records.get(recordingId)!.status = 'paused'
  await assert.rejects(first.stop(recordingId))
  assert.equal(f.rows()[0]?.status, 'stop_pending')
  f.records.get(recordingId)!.status = 'unexpected'
  await assert.rejects(first.stop(recordingId))
  f.advance(10 * 60_000)
  const get = f.provider.get
  f.provider.get = async () => { throw Object.assign(new Error('credentials unavailable'), { response: { status: 401 } }) }
  await assert.rejects(first.stop(recordingId))
  assert.equal(f.rows()[0]?.status, 'stop_pending')
  f.provider.get = get
  f.records.delete(recordingId)
  await first.stop(recordingId)
  assert.equal(f.rows()[0]?.status, 'absent')
  assert.ok(f.warnings.length >= 3)
  await first.close()
})

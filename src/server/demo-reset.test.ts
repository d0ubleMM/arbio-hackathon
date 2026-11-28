import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { demoResetJournal } from './demo-reset'

it('resumes the original time and store after a process restart until the reset is confirmed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-reset-'))
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const db = join(dir, 'reset.sqlite')
  const first = demoResetJournal(db, 'simulator-a')
  const time = new Date('2026-11-28T10:00:00Z')
  expect(first.pending()).toBeUndefined()
  expect(first.begin(time)).toEqual(time)
  const reopened = demoResetJournal(db, 'simulator-a')
  expect(reopened.pending()).toEqual(time)
  expect(reopened.begin(new Date('2026-11-29T10:00:00Z'))).toEqual(time)
  expect(() => demoResetJournal(db, 'different-store').begin(time)).toThrow(/different storage/)
  reopened.finish()
  expect(first.pending()).toBeUndefined()
})

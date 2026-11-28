import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { asId, isConfirmed, type CaseId, type FactAssertion, type IsoTime } from '@core/contracts'
import { fill, pick } from '@shared/i18n'

describe('toolchain', () => {
  it('resolves path aliases and picks a language with fallback', () => {
    expect(pick({ en: 'hello', de: 'hallo' }, 'de-AT')).toBe('hallo')
    expect(pick({ en: 'hello' }, 'fr')).toBe('hello')
    expect(fill('at {{unit.router.location}} / {{missing}}', { 'unit.router.location': 'hallway' })).toBe('at hallway / {{missing}}')
  })

  it('has the built-in SQLite module', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('create table t (x integer)')
    db.prepare('insert into t values (?)').run(1)
    expect(db.prepare('select count(*) as n from t').get()).toEqual({ n: 1 })
    db.close()
  })

  it('brands ids and knows which facts are confirmed', () => {
    const id: CaseId = asId<CaseId>('case_1')
    expect(id).toBe('case_1')
    const inferred: FactAssertion = { key: 'tap.drips', value: true, provenance: 'inferred', at: '2026-11-28T12:00:00.000Z' as IsoTime }
    expect(isConfirmed(inferred)).toBe(false)
    expect(isConfirmed({ ...inferred, provenance: 'guest_confirmed' })).toBe(true)
  })
})

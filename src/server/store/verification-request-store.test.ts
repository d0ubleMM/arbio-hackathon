import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, IsoTime } from '@core/contracts'
import { createVerificationRequestStore } from './index'

const caseA = asId<CaseId>('case_a')
const caseB = asId<CaseId>('case_b')
const T1 = asId<IsoTime>('2026-11-28T12:00:00.000Z')
const T2 = asId<IsoTime>('2026-11-28T12:10:00.000Z')

describe('verification request store', () => {
  it('finds nothing before a request was saved', () => {
    const store = createVerificationRequestStore()
    expect(store.find(caseA, 'reveal_access_secret')).toBeUndefined()
  })

  it('finds a saved request with no attempts yet', () => {
    const store = createVerificationRequestStore()
    store.save({ caseId: caseA, purpose: 'reveal_access_secret', requestId: 'req_1', createdAt: T1 })
    expect(store.find(caseA, 'reveal_access_secret')).toStrictEqual({ requestId: 'req_1', attempts: 0, createdAt: T1 })
  })

  it('preserves attempts on retries and binds each handle to its original case, purpose and handset', () => {
    const store = createVerificationRequestStore()
    const first = {caseId:caseA, purpose:'entry_consent' as const, requestId:'req_bound', createdAt:T1, recipient:'+12025550139'}
    expect(store.save(first)).toBe(true)
    store.bumpAttempts(caseA, 'entry_consent')
    expect(store.save({...first,createdAt:T2})).toBe(true)
    expect(store.save({...first,caseId:caseB})).toBe(false)
    expect(store.save({...first,purpose:'change_reservation'})).toBe(false)
    expect(store.save({...first,recipient:'+12025550149'})).toBe(false)
    expect(store.find(caseA,'entry_consent',first.recipient)?.attempts).toBe(1)
    expect(store.find(caseA,'entry_consent','+12025550149')).toBeUndefined()
    expect(store.find(caseA,'entry_consent',first.recipient)).toBeUndefined()
  })

  it('counts attempts and returns the new count', () => {
    const store = createVerificationRequestStore()
    store.save({ caseId: caseA, purpose: 'accept_compensation', requestId: 'req_1', createdAt: T1 })

    expect(store.bumpAttempts(caseA, 'accept_compensation')).toBe(1)
    expect(store.bumpAttempts(caseA, 'accept_compensation')).toBe(2)
    expect(store.bumpAttempts(caseA, 'accept_compensation')).toBe(3)
    expect(store.find(caseA, 'accept_compensation')).toStrictEqual({ requestId: 'req_1', attempts: 3, createdAt: T1 })
  })

  it('keeps requests apart by case and by purpose', () => {
    const store = createVerificationRequestStore()
    store.save({ caseId: caseA, purpose: 'reveal_access_secret', requestId: 'req_a_secret', createdAt: T1 })
    store.save({ caseId: caseA, purpose: 'entry_consent', requestId: 'req_a_entry', createdAt: T1 })
    store.save({ caseId: caseB, purpose: 'reveal_access_secret', requestId: 'req_b_secret', createdAt: T2 })

    store.bumpAttempts(caseA, 'reveal_access_secret')
    store.bumpAttempts(caseA, 'reveal_access_secret')
    store.bumpAttempts(caseB, 'reveal_access_secret')

    expect(store.find(caseA, 'reveal_access_secret')).toStrictEqual({ requestId: 'req_a_secret', attempts: 2, createdAt: T1 })
    expect(store.find(caseA, 'entry_consent')).toStrictEqual({ requestId: 'req_a_entry', attempts: 0, createdAt: T1 })
    expect(store.find(caseB, 'reveal_access_secret')).toStrictEqual({ requestId: 'req_b_secret', attempts: 1, createdAt: T2 })
    expect(store.find(caseB, 'entry_consent')).toBeUndefined()
  })

  it('does not confuse ids that only differ in where one part ends', () => {
    const store = createVerificationRequestStore()
    store.save({ caseId: asId<CaseId>('case","entry_consent'), purpose: 'entry_consent', requestId: 'req_odd', createdAt: T1 })
    expect(store.find(asId<CaseId>('case'), 'entry_consent')).toBeUndefined()
    expect(store.find(asId<CaseId>('case","entry_consent'), 'entry_consent')?.requestId).toBe('req_odd')
  })

  it('replaces the request of the same case and purpose and starts counting again', () => {
    const store = createVerificationRequestStore()
    store.save({ caseId: caseA, purpose: 'change_reservation', requestId: 'req_old', createdAt: T1 })
    store.bumpAttempts(caseA, 'change_reservation')
    store.bumpAttempts(caseA, 'change_reservation')

    store.save({ caseId: caseA, purpose: 'change_reservation', requestId: 'req_new', createdAt: T2 })

    expect(store.find(caseA, 'change_reservation')).toStrictEqual({ requestId: 'req_new', attempts: 0, createdAt: T2 })
  })

  it('clears one request and leaves the others', () => {
    const store = createVerificationRequestStore()
    store.save({ caseId: caseA, purpose: 'reveal_access_secret', requestId: 'req_1', createdAt: T1 })
    store.save({ caseId: caseA, purpose: 'entry_consent', requestId: 'req_2', createdAt: T1 })

    store.clear(caseA, 'reveal_access_secret')

    expect(store.find(caseA, 'reveal_access_secret')).toBeUndefined()
    expect(store.find(caseA, 'entry_consent')?.requestId).toBe('req_2')
    store.clear(caseA, 'reveal_access_secret')
    store.clear(caseB, 'entry_consent')
  })

  it('counts nothing where no request is pending', () => {
    const store = createVerificationRequestStore()
    expect(store.bumpAttempts(caseA, 'reveal_access_secret')).toBe(0)
    expect(store.find(caseA, 'reveal_access_secret')).toBeUndefined()

    store.save({ caseId: caseA, purpose: 'reveal_access_secret', requestId: 'req_1', createdAt: T1 })
    store.bumpAttempts(caseA, 'reveal_access_secret')
    store.clear(caseA, 'reveal_access_secret')
    expect(store.bumpAttempts(caseA, 'reveal_access_secret')).toBe(0)
  })

  it('cannot be changed through what find returns', () => {
    const store = createVerificationRequestStore()
    store.save({ caseId: caseA, purpose: 'reveal_access_secret', requestId: 'req_1', createdAt: T1 })
    const found = store.find(caseA, 'reveal_access_secret')
    if (found !== undefined) {
      found.attempts = 99
      found.requestId = 'req_forged'
    }
    expect(store.find(caseA, 'reveal_access_secret')).toStrictEqual({ requestId: 'req_1', attempts: 0, createdAt: T1 })
  })

  it('forgets every pending request on clearAll', () => {
    const store = createVerificationRequestStore()
    store.save({ caseId: caseA, purpose: 'reveal_access_secret', requestId: 'req_1', createdAt: T1 })
    store.save({ caseId: caseB, purpose: 'entry_consent', requestId: 'req_2', createdAt: T1 })
    store.bumpAttempts(caseA, 'reveal_access_secret')

    store.clearAll()

    expect(store.find(caseA, 'reveal_access_secret')).toBeUndefined()
    expect(store.find(caseB, 'entry_consent')).toBeUndefined()
    expect(store.bumpAttempts(caseA, 'reveal_access_secret')).toBe(0)
    store.save({ caseId: caseA, purpose: 'reveal_access_secret', requestId: 'req_3', createdAt: T2 })
    expect(store.find(caseA, 'reveal_access_secret')).toStrictEqual({ requestId: 'req_3', attempts: 0, createdAt: T2 })
  })

  it('keeps separate stores separate', () => {
    const one = createVerificationRequestStore()
    const two = createVerificationRequestStore()
    one.save({ caseId: caseA, purpose: 'reveal_access_secret', requestId: 'req_1', createdAt: T1 })
    expect(two.find(caseA, 'reveal_access_secret')).toBeUndefined()
  })
})

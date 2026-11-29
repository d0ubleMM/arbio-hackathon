import { approvalAmount } from './logic'
import { chosenOption, declinesApproval } from '../../../src/core/call-out-choice'
import { describe, expect, it } from 'vitest'
import { staffInbox } from '../fixtures/staff'
import { filterQuestions, groupTickets, ownerGroup, scopeChoices, scopeFor, sortQuestions, storeFor } from './logic'

describe('question queue', () => {
  it('puts the question with the most waiting guests first', () => {
    const sorted = sortQuestions(staffInbox.questions)
    expect(sorted[0]!.waitingGuests).toBe(3)
    expect(sorted.at(-1)!.waitingGuests).toBe(0)
  })

  it('orders equal counts by urgency, then by age', () => {
    const sorted = sortQuestions(staffInbox.questions).filter((q) => q.waitingGuests === 1)
    const firstNextShift = sorted.findIndex((q) => q.urgency === 'next_shift')
    expect(sorted.slice(0, firstNextShift).every((q) => q.urgency === 'now')).toBe(true)
    const now = sorted.slice(0, firstNextShift)
    expect(now.map((q) => q.waitingSince)).toEqual([...now.map((q) => q.waitingSince)].sort())
  })

  it('filters by team', () => {
    expect(filterQuestions(staffInbox.questions, 'guest_experience').every((q) => q.team === 'guest_experience')).toBe(true)
    expect(filterQuestions(staffInbox.questions, 'all')).toHaveLength(staffInbox.questions.length)
  })
})

describe('tickets by who acts next', () => {
  it('maps owners to columns', () => {
    expect(ownerGroup({ owner: 'contractor', team: 'cleaning' })).toBe('cleaning')
    expect(ownerGroup({ owner: 'contractor', team: 'maintenance' })).toBe('technician')
    expect(ownerGroup({ owner: 'staff', team: 'maintenance' })).toBe('team:local_ops')
    expect(ownerGroup({ owner: 'staff', team: 'guest_experience' })).toBe('team:guest_experience')
    expect(ownerGroup({ owner: 'staff', team: 'maintenance', actionTeam: 'finance' })).toBe('team:finance')
    expect(ownerGroup({ owner: 'staff', team: 'local_ops', actionTeam: 'maintenance' })).toBe('technician')
    expect(ownerGroup({ owner: 'agent', team: 'maintenance' })).toBe('agent')
  })

  it('groups in a fixed order with the most urgent first', () => {
    const groups = groupTickets(staffInbox.tickets)
    expect(groups.map((g) => g.group)).toEqual(['agent', 'technician', 'cleaning', 'team:local_ops', 'guest'])
    const pm = groups.find((g) => g.group === 'team:local_ops')!
    expect(pm.tickets[0]!.priority).toBe('emergency')
  })

  it('can keep empty columns for the board', () => {
    const groups = groupTickets([], { keepEmpty: ['agent', 'guest'] })
    expect(groups.map((g) => g.group)).toEqual(['agent', 'guest'])
  })
})

describe('answer scope', () => {
  const unitHint = { level: 'unit', unitId: 'unt-1', buildingId: 'bld-1' } as never

  it('offers the narrowest scope first', () => {
    expect(scopeChoices(unitHint)).toEqual(['case', 'unit', 'building', 'global'])
    expect(scopeChoices({ level: 'global' })).toEqual(['case', 'global'])
  })

  it('builds the store field of the answer', () => {
    expect(scopeFor('building', unitHint)).toEqual({ level: 'building', buildingId: 'bld-1' })
    expect(storeFor({ kind: 'knowledge', scopeHint: unitHint }, 'case')).toEqual({ as: 'none', scope: { level: 'case' } })
    expect(storeFor({ kind: 'knowledge', scopeHint: unitHint }, 'unit')).toEqual({ as: 'fact', scope: unitHint })
    expect(storeFor({ kind: 'approval', scopeHint: unitHint }, 'global')).toEqual({ as: 'precedent', scope: { level: 'global' } })
  })

  it('refuses a scope the question cannot name', () => {
    expect(() => scopeFor('unit', { level: 'global' })).toThrow()
  })
})

it('applies the emergency call-out fee to its selected option and records an explicit refusal as a refusal', () => {
  const now = 'Jetzt, mit 180,00 EUR Anfahrtspauschale', next = 'Montag, nächster regulärer Termin zum normalen Tarif'
  const question = {afterHoursCallOut:true as const,options:[now,next]}
  const fee = {amountMinor:18000,currency:'EUR' as const}
  const answer = {decision:'approve' as const,value:undefined,understoodAs:next,answerText:next,amount:fee}
  expect(approvalAmount(question,answer)).toBeUndefined()
  expect(approvalAmount(question,{...answer,understoodAs:now,answerText:now})).toEqual(fee)
  expect(approvalAmount(question,{...answer,answerText:'Nachts nicht nötig',understoodAs:'Montag zum normalen Tarif'})).toBeUndefined()
  expect(approvalAmount(question,{...answer,decision:'reject'})).toBeUndefined()
  expect(approvalAmount({options:['Freigeben','Ablehnen']},{...answer,understoodAs:'Freigeben',answerText:'Freigeben'})).toEqual(fee)
  expect(declinesApproval('Ablehnen')).toBe(true)
  expect(chosenOption({options:[now,'Ablehnen']},{...answer,answerText:'Ablehnen',understoodAs:'Ablehnen'})).toBeUndefined()
})

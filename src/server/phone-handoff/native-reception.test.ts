import { afterEach, expect, it, vi } from 'vitest'
import { asId, type CaseId } from '@core/contracts'
import { createNativeReception, type NativeCaller } from './native-reception'

const guest = '447700900001'
const number = '447700900002'
const leg = 'ce0b8413-3809-4232-a1d5-2fbd01c0850c'
const conversation = 'CON-5f7002ff-0145-475e-86fe-ac94a4bcde77'
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})
function setup() {
  let permitted = true,
    now = 1000
  const call: NativeCaller = {
    caseId: asId<CaseId>('case-1'),
    language: 'de',
    guestLeg: leg,
    sender: guest,
    conversation,
    permitted: () => permitted,
    answered: vi.fn(),
  }
  const service = createNativeReception({
    origin: 'https://desk.example',
    number,
    now: () => now,
    startAgent: vi.fn(async () => () => {}),
    startHuman: vi.fn(async () => () => {}),
    setNotes: vi.fn(),
    alert: vi.fn(async () => {}),
  })
  cleanups.push(service.close)
  expect(service.offer(call, false)?.[0]).toMatchObject({ action: 'talk' })
  return {
    service,
    call,
    revoke: () => {
      permitted = false
    },
    expire: () => {
      now += 91_000
    },
  }
}
const body = (digits: string) => ({
  uuid: leg,
  conversation_uuid: conversation,
  from: guest,
  to: number,
  dtmf: { digits },
})
const timeout = {
  conversation_uuid: conversation,
  from: guest,
  to: number,
  dtmf: { timed_out: true, digits: null },
}
function grant(actions: Record<string, unknown>[] | undefined) {
  const entry = actions?.find((a) => a.action === 'connect')?.endpoint as
    | { authorization: { value: string } }[]
    | undefined
  return entry?.[0]?.authorization.value.slice('Bearer '.length) ?? ''
}

it('takes the caller without a keypad through reception with notes off on a provider timeout without uuid', async () => {
  const { service } = setup()
  // A digit without the leg ID may never opt a caller into either speech processor.
  expect(
    await service.control(leg, 'choice', { ...timeout, dtmf: { digits: '1', timed_out: true } }),
  ).toBeUndefined()
  expect(await service.control(leg, 'choice', timeout)).toEqual(
    expect.arrayContaining([expect.objectContaining({ action: 'input' })]),
  )
  expect(await service.control(leg, 'notes', { ...timeout, uuid: 'other' })).toBeUndefined()
  const results = await Promise.all([
    service.control(leg, 'notes', timeout),
    service.control(leg, 'notes', timeout),
  ])
  expect(results[0]).toEqual(results[1])
  const token = grant(results[0])
  expect(token).toMatch(/^[\w-]{43}$/)
  expect(service.authorize(token)).toBeTypeOf('function')
  expect(service.authorize(token)).toBeUndefined()
  expect(await service.control(leg, 'notes', timeout)).toBeUndefined()
  expect(await service.control(leg, 'notes', body('1'))).toBeUndefined()
})

it.each(['grant withdrawn', 'grant expired'])(
  'cannot attach after the %s or resume it through an Answer retry',
  async (reason) => {
    const f = setup(),
      actions = await f.service.control(leg, 'choice', body('1'))
    expect(grant(actions)).not.toBe('')
    if (reason === 'grant expired') f.expire()
    else f.revoke()
    expect(f.service.authorize(grant(actions))).toBeUndefined()
    expect(await f.service.control(leg, 'choice', body('1'))).toBeUndefined()
    expect(grant(f.service.offer(f.call, true))).toBe('')
  },
)

it('recognizes only the accepted caller, destination, conversation and original call leg', async () => {
  const { service } = setup()
  for (const change of [
    { from: number },
    { to: guest },
    { conversation_uuid: 'CON-other' },
    { uuid: 'other' },
  ])
    expect(await service.control(leg, 'choice', { ...body('1'), ...change })).toBeUndefined()
  const first = await service.control(leg, 'choice', body('1'))
  expect(await service.control(leg, 'choice', body('1'))).toEqual(first)
  expect(await service.control(leg, 'choice', body('2'))).toBeUndefined()
})

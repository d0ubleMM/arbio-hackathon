import {expect, it} from 'vitest'
import {asId, type CaseId, type ReservationId} from '@core/contracts'
import {guestCodeSpool} from './guest-code-spool'
import {mayContainGuestCode} from './guest-answer-turn'
import {fingerprint, openWhatsAppStore} from './store'

it('keeps codes out of a durable WhatsApp inbox and binds decryption to the originating message', () => {
  const store = openWhatsAppStore(':memory:')
  const spool = guestCodeSpool('synthetic spool test')
  try {
    for (const code of ['123456', 'CODE 12 34 56', 'Mein Code ist 123456']) {
      expect(mayContainGuestCode(code)).toBe(true)
      const ref = fingerprint(code)
      const sealed = spool.seal(code,ref)
      store.accept(ref,JSON.stringify({sealed}),100)
      expect(spool.open(sealed,ref)).toBe(code)
      expect(spool.open(sealed,'another message')).toBeUndefined()
      expect(guestCodeSpool('replacement key').open(sealed,ref)).toBeUndefined()
      expect(store.inbox(101)[0]?.body).not.toContain(code)
      expect(store.beginVerificationAttempt(ref)).toBe(true)
      store.defer(ref,102)
      expect(store.beginVerificationAttempt(ref)).toBe(false)
      store.received(ref)
    }
  } finally {store.close()}
})

it('requires a timely receipt or the exact signed quote, and retires old questions after handset changes', () => {
  const store = openWhatsAppStore(':memory:')
  const stay = asId<ReservationId>('stay-fixture'), guest='guest-fixture', phone='handset-fixture', cs=asId<CaseId>('case-fixture')
  const ref = fingerprint('prompt'), key='plan/example/1'
  const bind = (handset:string, at:number) => store.bind(store.invite(stay,guest,at),handset,at,()=>true,0)
  try {
    expect(bind(phone,100)).toBe(true)
    store.enqueue('prompt',phone,stay,'Question',cs,undefined,undefined,key)
    store.sending(ref,120)
    store.sent(ref,'provider-message',120)
    expect(store.prompt(phone,stay,119,'provider-message')).toBeUndefined()
    expect(store.prompt(phone,stay,121)?.delivered).toBe(false)
    expect(store.prompt(phone,stay,121,'provider-message')?.delivered).toBe(true)
    store.receipt('provider-message',ref,phone,'delivered',130)
    expect(store.prompt(phone,stay,129)?.delivered).toBe(false)
    expect(store.prompt(phone,stay,130)?.delivered).toBe(true)
    expect(bind('replacement-fixture',150)).toBe(true)
    expect(bind(phone,160)).toBe(true)
    expect(store.isAnswerPrompt(ref,phone,stay,cs,key)).toBe(false)
  } finally {store.close()}
})

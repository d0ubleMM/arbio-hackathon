import { expect, test } from 'vitest'
import { after, baseWorld, C1, T1, ticketCreated } from '../../core/state/fixtures'
import { getRealtimeTicketContext } from './realtime-context'
import { realtimePcm } from './realtime-transcribe'

test('heating guidance follows system ownership, established facts and previous steps without free text', () => {
  const w = baseWorld(), c = w.cases[C1]
  c.playbookId = 'heating'; c.language = 'de'
  c.facts['heating.status'] = {key:'heating.status', value:'all_cold', provenance:'guest_confirmed', at:c.openedAt}
  c.facts['wifi.router_light'] = {key:'wifi.router_light', value:'internet_light_red', provenance:'inferred', at:c.openedAt}
  c.selfHelp.push({stepId:'set_room_thermostat',attempt:1,worked:false,via:'chat',at:c.openedAt,observation:'private note'})
  const ctx = getRealtimeTicketContext(c, w, {attributes:{'heating.scope':'building', 'boiler.description':'private serial'}})
  expect(ctx.target).toMatch(/Thermostat/)
  expect(ctx.guidance).toContain('building-managed')
  expect(ctx.guidance).toContain('all_cold')
  expect(ctx.guidance).toContain('avoid repeating')
  expect(ctx.guidance).not.toMatch(/private|internet_light_red/)
})
test('known boiler fault changes the guest target and keeps extraneous text local', () => {
  const w = baseWorld(), c = w.cases[C1]
  c.playbookId = 'heating'; c.language = 'de'
  c.facts['heating.error_code'] = {key:'heating.error_code',value:'F.28',provenance:'staff_stated',at:c.openedAt}
  const ctx = getRealtimeTicketContext(c,w,{attributes:{'heating.description':'gas boiler, serial ABC-SECRET'}})
  expect(ctx.target).toContain('Fehleranzeige')
  expect(ctx.guidance).toMatch(/gas boiler.*F.28/)
  expect(ctx.guidance).not.toMatch(/ABC-SECRET/)
})
test('Wi-Fi and unknown cases get different instructions and do not expose free-form text', () => {
  const w = baseWorld(), c = w.cases[C1]
  c.language = 'en'; c.playbookId = 'wifi'
  expect(getRealtimeTicketContext(c,w).target).toMatch(/router/)
  c.playbookId = '__proto__'
  expect(getRealtimeTicketContext(c,w).target).toMatch(/issue/)
})
test('live call verifies the original issue when a linked ticket was reported done', () => {
  const w = after(baseWorld(), ticketCreated()), c = w.cases[C1]
  w.tickets[T1].status = 'done_unconfirmed'
  w.tickets[T1].title = 'private job description'
  const ctx = getRealtimeTicketContext(c, w)
  expect(ctx.guidance).toContain('reported completion')
  expect(ctx.guidance).not.toContain('private job description')
})
test('only canonical 24 kHz mono live speech enters local transcription', () => {
  const wav = Buffer.alloc(48)
  wav.write('RIFF'); wav.writeUInt32LE(40,4); wav.write('WAVEfmt ',8); wav.writeUInt32LE(16,16)
  wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22); wav.writeUInt32LE(24000,24)
  wav.writeUInt32LE(48000,28); wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.write('data',36); wav.writeUInt32LE(4,40)
  expect(realtimePcm(wav)).toHaveLength(4)
  wav.writeUInt32LE(16000,24)
  expect(() => realtimePcm(wav)).toThrow()
})

import { describe, expect, it } from 'vitest'
import type { EventEnvelope, EventPayload } from '../../core/contracts/events'
import { asId, isoTime, type TicketId } from '../../core/contracts/ids'
import { createVoiceHandoverDemo } from './demo-engine'
import { buildLiveCopilot } from './copilot'
import { importSnapshot } from '../sim/import'
import { createSimTestRig } from '../sim/test-support'

const fixture = (language: 'en' | 'de' = 'en') => createVoiceHandoverDemo({ language, clock: { now: () => new Date('2026-11-28T12:00:00Z') } })

describe('staff live copilot', () => {
  it('coaches an imported heating case immediately on staff takeover and keeps its subject for a short reply', async () => {
    const rig = createSimTestRig()
    await importSnapshot(rig.deps)
    const imported = Object.values(rig.engine.world().cases).find(c => c.reservationId === 'rsv-3eeb36b503f1')!
    expect(imported.transcript.every(turn => turn.historical)).toBe(true)
    const d = fixture()
    const staffId = d.staffId
    await rig.engine.submit([{actor:{kind:'staff',staffId:asId('staff-account')},payload:{type:'case.taken_over',caseId:imported.id,staffId}}])
    const view = () => buildLiveCopilot(rig.engine.world().cases[imported.id], rig.engine.eventsOfCase(imported.id),
      rig.directory, d.redactor.generic, 'staff')
    const initial = view()
    expect(initial.situation.join(' ')).toMatch(/heat|heiz/i)
    expect(initial.sources.length).toBeGreaterThan(0)
    expect(initial.heard).toBeUndefined()
    for (const text of ['Seit gestern.', 'Ja, immer noch.', 'Und jetzt?']) {
      await rig.engine.submit([{actor:{kind:'guest',reservationId:imported.reservationId},payload:{
        type:'guest.message_received',caseId:imported.id,messageId:d.ids.next('message'),text,via:'voice',mediaIds:[]}}])
      expect(view()).toMatchObject({situation:initial.situation, suggestion:initial.suggestion,
        sources:initial.sources, heard:{speaker:'guest',text}})
    }
  })

  it('distinguishes an imported report from the guest’s latest reply and replaces it for a new concern', () => {
    const d = fixture()
    const c = d.engine.world().cases[d.caseId]
    const imported = {...c, source:'import' as const, playbookId:null, category:null, guestSummary:[], selfHelp:[],
      transcript:[{id:d.ids.next('message'), at:c.openedAt, from:'guest' as const,
      historical:true, text:'Can we invite friends for dinner? Please reply to guest@example.test.', mediaIds:[]},
      {id:d.ids.next('message'), at:c.openedAt, from:'guest' as const, historical:true, text:'No.', mediaIds:[]}]}
    const view = buildLiveCopilot(imported, [], d.directory, d.redactor.generic, 'staff')
    expect(view.situation).toEqual([expect.stringMatching(/Guest report from imported history.*friends for dinner.*\[EMAIL\]/),
      'Latest imported guest reply · No.'])
    expect(view.heard).toBeUndefined()
    expect(JSON.stringify(view)).not.toContain('guest@example.test')
    imported.transcript.push({id:d.ids.next('message'), at:c.openedAt, from:'guest', historical:true, text:'Can you store my violin?', mediaIds:[]})
    expect(buildLiveCopilot(imported, [], d.directory, d.redactor.generic, 'staff').situation).toEqual([
      'Guest report from imported history · Can you store my violin?',
    ])
  })

  it.each([
    ['The shower is cold.', 'Nur die Dusche ist betroffen.'],
    ['The Wi-Fi stopped working.', 'Both are affected.'],
    ['Can I get a refund?', 'Seit gestern ist das so.'],
    ['The radiators are cold.', 'In the living room.'],
    ['The radiators are cold.', 'Only in the bedroom.'],
    ['Die Heizung ist ausgefallen.', 'Nur im Schlafzimmer.'],
    ['The shower is cold.', 'At the basin too.'],
  ])('keeps the case evidence for a contextual reply to %s', (opening, reply) => {
    const d = fixture()
    const c = d.engine.world().cases[d.caseId]
    const add = (text:string) => c.transcript.push({id:d.ids.next('message'), at:c.openedAt, from:'guest', text, mediaIds:[]})
    const view = () => buildLiveCopilot(c, [], d.directory, d.redactor.generic, 'staff')
    add(opening)
    const before = view()
    expect(before.situation.length).toBeGreaterThan(0)
    add(reply)
    expect(view()).toMatchObject({situation:before.situation, sources:before.sources, suggestion:before.suggestion, heard:{text:reply}})
  })

  it.each(['Im Bad geht das Licht nicht.', 'In the bathroom the light doesn’t work.',
    'Today we would like two extra pillows.', 'In the bedroom the lamp is broken.'])(
    'asks for clarification when a time or location introduces a fresh request: %s', text => {
      const d = fixture()
      const c = d.engine.world().cases[d.caseId]
      c.transcript.push({id:d.ids.next('message'), at:c.openedAt, from:'guest', text, mediaIds:[]})
      expect(buildLiveCopilot(c, [], d.directory, d.redactor.generic, 'staff')).toMatchObject({
        heard:{text}, situation:[], sources:[], suggestion:expect.stringMatching(/most urgent issue/),
      })
    })

  it('keeps the latest spoken evidence when a guest follows it with a captionless photo', () => {
    const d = fixture()
    const c = d.engine.world().cases[d.caseId]
    c.transcript.push({id:d.ids.next('message'), at:c.openedAt, from:'guest', text:'The towels are dirty.', mediaIds:[]})
    const view = () => buildLiveCopilot(c, [], d.directory, d.redactor.generic, 'staff')
    const before = view()
    expect(before.situation).toContain('Cleanliness concern')
    c.transcript.push({id:d.ids.next('message'), at:c.openedAt, from:'guest', text:'', mediaIds:[asId('photo')]})
    expect(view()).toEqual(before)
  })

  it.each(['message', 'receipt'])('directs staff to a captionless guest attachment after their question via %s', async path => {
    const d = fixture()
    const caseId = d.caseId
    const staff = {kind:'staff' as const, staffId:d.staffId}
    const guest = {kind:'guest' as const, reservationId:d.reservationId}
    const ask = () => d.engine.submit([{actor:staff,payload:{type:'staff.message_sent',caseId,staffId:d.staffId,
      messageId:d.ids.next('message'),text:'Can you send me a photo?'}}])
    const view = () => buildLiveCopilot(d.engine.world().cases[caseId],d.engine.eventsOfCase(caseId),d.directory,d.redactor.generic,'staff')
    await ask()
    const before = view()
    expect(before.tip).toContain('Wait for the guest')
    const mediaId = d.ids.next('media')
    await d.engine.submit([{actor:guest,payload:path === 'message' ? {type:'guest.message_received', caseId,
      messageId:d.ids.next('message'), text:'', via:'chat', mediaIds:[mediaId]} : {type:'guest.media_received', caseId, mediaId,
      kind:'photo', mime:'image/jpeg', bytes:100, sha256:'a'.repeat(64), capturedLive:true, origin:'guest'}}])
    expect(view()).toMatchObject({situation:before.situation, sources:before.sources, heard:before.heard,
      tip:'Review the guest’s attachment in the case record.'})
    expect(view().suggestion).toBeUndefined()
    await ask()
    expect(view().tip).toContain('Wait for the guest')
  })

  it('uses the newest guest or staff turn while preserving case history and failed self-help', async () => {
    const d = fixture()
    const guest = { kind: 'guest' as const, reservationId: d.reservationId }
    const staff = { kind: 'staff' as const, staffId: d.staffId }
    const view = () => buildLiveCopilot(d.engine.world().cases[d.caseId], d.engine.eventsOfCase(d.caseId), d.directory, d.redactor.generic, 'staff')
    expect(view().listening).toBe(true)
    expect(view().situation.join(' ')).toContain('Already tried without success')
    expect(view().suggestion).toContain('basin')
    expect(view().sources).toContainEqual({ label: 'Unit record · Fixture', value: 'Einhebelmischer M2' })
    await d.engine.submit([{ actor: guest, payload: { type: 'guest.message_received', caseId: d.caseId,
      messageId: d.ids.next('message'), text: 'Water is on the floor.', via: 'voice', mediaIds: [] } }])
    expect(view().suggestion).toContain('still spreading')
    await d.engine.submit([{ actor: staff, payload: { type: 'staff.message_sent', staffId: d.staffId,
      caseId: d.caseId, messageId: d.ids.next('message'), text: 'I will send the maintenance team.' } }])
    expect(view().suggestion).toContain('update you next')
    await d.engine.submit([{ actor: guest, payload: { type: 'guest.message_received', caseId: d.caseId,
      messageId: d.ids.next('message'), text: 'Can I get a refund?', via: 'voice', mediaIds: [] } }])
    expect(view().suggestion).toContain('refund request')
    expect(view().situation.join(' ')).toContain('Dripping')
  })

  it('uses relevant pre-handoff context and clears it for a new question outside the recorded issues', async () => {
    const d = fixture()
    const say = (text: string) => d.engine.submit([{actor:{kind:'guest',reservationId:d.reservationId}, payload:{
      type:'guest.message_received',caseId:d.caseId,messageId:d.ids.next('message'),text,via:'chat',mediaIds:[]}}])
    const view = () => buildLiveCopilot(d.engine.world().cases[d.caseId], d.engine.eventsOfCase(d.caseId), d.directory, d.redactor.generic, 'staff')
    await say('I am locked out.')
    await d.engine.submit([{actor:{kind:'staff',staffId:d.staffId},payload:{type:'case.taken_over',caseId:d.caseId,staffId:d.staffId}}])
    await say('My phone battery is at 4% and check-in was an hour ago.')
    expect(view().suggestion).toMatch(/remaining phone battery/)
    await say('Can you store my violin somewhere secure?')
    expect(view().suggestion).toMatch(/most urgent issue/)
    expect(view().situation).toEqual([])
    expect(view().sources).toEqual([])
  })

  it('keeps the previous call and archived conversation out of a fresh takeover', async () => {
    const d = fixture()
    const c = d.engine.world().cases[d.caseId]
    const directory = {...d.directory, conversationHistory: () => [{at:c.openedAt, from:'guest' as const,
      channel:'chat',attachments:[],text:'I am locked out.'}]}
    const view = () => buildLiveCopilot(d.engine.world().cases[d.caseId], d.engine.eventsOfCase(d.caseId), directory, d.redactor.generic, 'staff')
    const say = (text: string) => ({actor:{kind:'guest' as const,reservationId:d.reservationId}, payload:{
      type:'guest.message_received' as const,caseId:d.caseId,messageId:d.ids.next('message'),text,via:'chat' as const,mediaIds:[]}})
    const actor = {kind:'staff' as const,staffId:d.staffId}
    await d.engine.submit([say('I am locked out.'),{actor,payload:{type:'case.taken_over',caseId:d.caseId,staffId:d.staffId}}])
    expect(view().suggestion).toMatch(/door/)
    await d.engine.submit([{actor,payload:{type:'case.returned_to_agent',caseId:d.caseId,staffId:d.staffId}}])
    await d.engine.submit([say('I want to speak to a person.'),{actor,payload:{type:'case.taken_over',caseId:d.caseId,staffId:d.staffId}}])
    expect(view().sources).toEqual([])
    expect(view().suggestion).toMatch(/most urgent issue/)
  })

  it('combines a concrete service concern with de-escalation and its confirmed appointment', () => {
    const d = fixture()
    const c = d.engine.world().cases[d.caseId], ticketId = asId<TicketId>('heating-visit')
    c.ticketIds = [ticketId]
    c.transcript.push({id:d.ids.next('message'),from:'guest',at:c.openedAt,text:'I am furious. The radiators are cold.',mediaIds:[]})
    const window = {from:isoTime(new Date('2026-11-29T10:00:00Z')),to:isoTime(new Date('2026-11-29T12:00:00Z'))}
    const ledger: EventEnvelope[] = [{id:d.ids.next('event'),at:c.openedAt,seq:1,actor:{kind:'system',component:'test'},
      payload:{type:'ticket.scheduled',ticketId,source:'contractor',window}}]
    const view = buildLiveCopilot(c,ledger,d.directory,d.redactor.generic,'staff')
    expect(view.suggestion).toMatch(/frustrating.*heating/i)
    expect(view.sources).toContainEqual({label:'Ticket history · confirmed visit',value:expect.stringContaining('10:00 UTC')})
  })

  it('waits after an operator sends the suggested reply and resumes for the next guest turn', () => {
    const d = fixture()
    const c = d.engine.world().cases[d.caseId]
    const view = () => buildLiveCopilot(c,[],d.directory,d.redactor.generic,'staff')
    c.transcript.push({id:d.ids.next('message'),from:'guest',at:c.openedAt,text:'I am locked out.',mediaIds:[]})
    const sent = view().suggestion!
    c.transcript.push({id:d.ids.next('message'),from:'staff',at:c.openedAt,text:sent,mediaIds:[]})
    expect(view()).toMatchObject({heard:{speaker:'staff',text:sent},tip:'Wait for the guest’s reply.'})
    expect(view().suggestion).toBeUndefined()
    c.transcript.push({id:d.ids.next('message'),from:'guest',at:c.openedAt,text:'My phone has 3% battery.',mediaIds:[]})
    expect(view().suggestion).toMatch(/remaining phone battery/)
  })

  it('marks empty records and unconfirmed arrival times explicitly in German', () => {
    const d = fixture('de')
    const c = d.engine.world().cases[d.caseId]
    c.transcript.push({ id: d.ids.next('message'), from: 'guest', at: c.openedAt, text: 'Wann kommt der Handwerker?', mediaIds: [] })
    const unknown = { getUnit: () => undefined, getReservation: () => undefined, nextCheckIn: () => undefined }
    const view = buildLiveCopilot(c, [], unknown, d.redactor.generic, 'waiting')
    expect(view.listening).toBe(false)
    expect(view.suggestion).toContain('noch kein bestätigter Termin')
    expect(view.sources).toContainEqual({ label: 'Wohnungsakte · Armatur', value: 'Nicht hinterlegt' })
    expect(view.sources).toContainEqual({ label: 'Buchungskalender · Nächster Check-in', value: 'Nicht hinterlegt' })
  })

  it('addresses the guest as du in the staff draft and keeps the guest’s original wording', () => {
    const d = fixture('de')
    const c = d.engine.world().cases[d.caseId]
    const say = (text: string) => {
      c.transcript.push({id:d.ids.next('message'), from:'guest', at:c.openedAt, text, mediaIds:[]})
      return buildLiveCopilot(c, [], d.directory, d.redactor.generic, 'staff')
    }
    expect(say('Wissen Sie, wann der Techniker kommt?')).toMatchObject({
      suggestion:expect.stringContaining('Wann wärst du für einen Besuch erreichbar?'),
      heard:{text:'Wissen Sie, wann der Techniker kommt?'},
    })
    expect(say('Ich bin ausgesperrt.').suggestion).toContain('Vor welcher Tür stehst du gerade?')
  })

  it('recommends secure verification and redacts every free-text value exposed to staff', () => {
    const d = fixture()
    const c = d.engine.world().cases[d.caseId]
    c.transcript.push({ id: d.ids.next('message'), from: 'guest', at: c.openedAt, text: 'My door code is 123456, I am at guest@example.test.', mediaIds: [] })
    c.selfHelp[0].stepId += ' guest@example.test'
    const u = d.directory.getUnit(c.unitId)!
    u.attributes['bathroom.tap.model'] = 'M2 guest@example.test'
    u.attributes['wifi.password'] = 'unlisted-secret'
    const view = buildLiveCopilot(c, [], { ...d.directory, getUnit: () => u }, d.redactor.generic, 'staff')
    expect(view.suggestion).toContain('secure verification')
    expect(view.sources).toHaveLength(0)
    const output = JSON.stringify(view)
    expect(output).toContain('[EMAIL]')
    expect(output).not.toMatch(/guest@example|123456|unlisted-secret/)
    c.transcript.pop()
    const equipment = buildLiveCopilot(c, [], { ...d.directory, getUnit: () => u }, d.redactor.generic, 'staff')
    expect(equipment.sources).toContainEqual({ label: 'Unit record · Fixture', value: 'M2 [EMAIL]' })
    expect(JSON.stringify(equipment)).not.toContain('unlisted-secret')
  })

  it('quotes only an active, explicitly confirmed visit window belonging to this case', () => {
    const d = fixture()
    const c = d.engine.world().cases[d.caseId]
    const ticketId = asId<TicketId>('ticket-a')
    c.ticketIds = [ticketId]
    const window = { from: isoTime(new Date('2026-11-29T10:00:00Z')), to: isoTime(new Date('2026-11-29T12:00:00Z')) }
    const ledger: EventEnvelope[] = []
    const append = (payload: EventPayload) => ledger.push({ payload, at: c.openedAt, seq: ledger.length + 1,
      id: d.ids.next('event'), actor: { kind: 'system', component: 'test' } })
    const view = () => buildLiveCopilot(c, ledger, d.directory, d.redactor.generic, 'staff')
    append({ type: 'guest.message_received', caseId: c.id, messageId: d.ids.next('message'), text: 'When will the plumber arrive?', via: 'voice', mediaIds: [] })
    append({ type: 'ticket.scheduled', ticketId: asId<TicketId>('other-ticket'), window, source: 'contractor' })
    append({ type: 'ticket.scheduled', ticketId, window, source: 'agent' })
    expect(view().suggestion).toContain('don’t have a confirmed appointment')
    append({ type: 'ticket.scheduled', ticketId, window, source: 'contractor' })
    expect(view().suggestion).toContain('10:00 UTC')
    append({ type: 'ticket.closed', ticketId, reason: 'cancelled' })
    expect(view().suggestion).toContain('don’t have a confirmed appointment')
  })
})

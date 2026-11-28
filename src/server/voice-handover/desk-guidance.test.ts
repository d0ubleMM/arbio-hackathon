import { describe, expect, it } from 'vitest'
import { loadArbioPack, loadArbioSnapshot } from '../../../data/arbio'
import { asId, isoTime, type CaseId, type ReservationId, type RedactedText } from '../../core/contracts'
import { stateApi } from '../../core/state'
import { createDirectory } from '../directory'
import { deskIntent, guestGuidance } from './desk-guidance'
import { lookupRecords } from './desk-records'

const redact = (text: string) => text as RedactedText

function setup(language: string) {
  const directory = createDirectory(loadArbioSnapshot())
  const scenario = loadArbioPack().situations.find(s => s.id === 'S02')!
  const stay = directory.getReservation(asId<ReservationId>(scenario.refs.reservationResourceIds[0]))!
  const unit = directory.getUnit(stay.unitId)!
  const caseId = asId<CaseId>('guidance-test')
  const at = isoTime(new Date('2026-11-28T12:00:00Z'))
  const world = stateApi.apply(stateApi.empty(), {id:asId('open'),seq:1,at,actor:{kind:'system',component:'test'},
    payload:{type:'case.opened',caseId,reservationId:stay.id,unitId:unit.id,buildingId:unit.buildingId,channel:'voice',language}})
  const c = world.cases[caseId]
  const advice = (text: string) => {
    const intent = deskIntent(text)
    return intent && guestGuidance(intent,c,directory,redact,at,text,false)
  }
  return {c,unit,directory,at,advice}
}

describe('desk guidance keeps records and wording tied to the reported problem', () => {
  it.each([
    ['Der Router ist angeschlossen und neu gestartet.', 'wifiRestart'],
    ['Die Waschmaschine ist angeschlossen, aber sie schleudert nicht.', 'appliance'],
    ['Der Router ist angeschlossen, aber das Internet fällt aus.', undefined],
    ['Der Laden ist geschlossen. Die Reparatur ist abgeschlossen.', undefined],
    ['Das Schloss klemmt und ich stehe vor der Tür.', 'lock'],
    ['The dishwasher door is stuck.', undefined],
    ['The dish washer is broken.', undefined],
    ['Die Spülmaschinentür geht nicht auf.', undefined],
    ['The dishwasher works but the washer is broken.', 'appliance'],
    ['The dishwasher is running but the apartment door will not open.', 'lock'],
    ['Die Waschmaschinentür geht nicht auf.', 'appliance'],
    ['Die Polizei hat meine Geldbörse gefunden.', undefined],
  ])('%s', (text, expected) => { expect(deskIntent(text!)).toBe(expected) })

  it.each(['en','DE-de'])('avoids assigning blame or inventing species, promises and calls (%s)', language => {
    const { advice } = setup(language)
    for (const [cue,expected,absent] of [
      ['My neighbours play loud music.', /noise|Lärm/, /terrace|Terrasse|keep.{0,20}quiet/],
      ['Can my cat stay?', /pets|Haustiere/, /dog|Hund/],
      ['I want a refund.', /refund|Erstattung/, /already promised|bisherigen Zusagen/],
      ['I restarted the router.', /provider status|Anbieterstatus/, /your call|Anruf/],
    ] as const) {
      const reply = advice(cue)?.suggestion
      expect(reply).toMatch(expected)
      expect(reply).not.toMatch(absent)
    }
  })

  it('keeps free-text key storage, device names and check-in instructions out of ordinary access records', () => {
    const {c,unit,directory,at,advice} = setup('en')
    const original = directory.listLockDevices(c.unitId)
    const secret = 'Synthetic backup in the ornamental planter'
    directory.getUnit = () => ({...unit,attributes:{...unit.attributes,'lock.backup.key_storage':secret},
      checkInSteps:unit.checkInSteps?.map(step => ({...step,title:secret,instructions:secret}))})
    directory.listLockDevices = () => original.map(device => ({...device,name:secret}))
    const records = lookupRecords(c,directory,'access',redact,at)
    expect(records.length).toBeGreaterThan(0)
    expect(JSON.stringify(records)).not.toContain(secret)
    expect(JSON.stringify(advice('I am locked out.'))).not.toContain(secret)
    expect(advice('The washer needs a repair.')?.sources.some(r => /lock|entry|key/i.test(r.label))).toBe(false)
  })
})

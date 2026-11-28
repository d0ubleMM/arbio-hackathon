import { describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { createPracticeDesk } from './call'
import { callers, type Scenario } from './guests'

const desk = createPracticeDesk()
describe('Operator rehearsals on the included Arbio cases', () => {
  it.each([
    ['S05','How many kits do you have?', 'party'], ['S05','What time is the game?', 'deadline'],
    ['S05','What does the sign say?', 'evidence'], ['S05','The washer will be fixed tomorrow.', 'promise'],
    ['S05','Could you try running another cycle again?', 'retry'], ['S05','What is your booking name?', 'details'],
    ['S09','Please restart the router.', 'retry'], ['S09','Which router do you have?', 'device'],
    ['S09','Which network do you see?', 'network'], ['S09','When is your client call?', 'deadline'],
    ['S09','It will be back online at ten.', 'promise'],
  ])('%s guest reacts to "%s"', (scenario, answer, expected) => {
    expect(desk(scenario as Scenario,[answer]).line).toBe(expected)
  })
  it('uses actual equipment records and respects what could be known at the time of the call', () => {
    expect(desk('S05',[]).records.equipment).toContainEqual({label:'Washing machine',value:'out of order'})
    const wifi = desk('S09',[])
    expect(wifi.coach.sources).toContainEqual(expect.objectContaining({label:'Router model',value:expect.stringMatching(/FRITZ/i)}))
    expect(wifi.coach.suggestion).toMatch(/check the provider/)
    expect(wifi.coach.sources.some(row=>row.label==='Provider status report')).toBe(false)
  })
  it.each(['S05','S09'] as const)('%s lets an operator use Layer 2 from pickup through an agreed follow-up', scenario => {
    const answers:string[] = []
    for (const line of ['opening','option','timing','channel']) {
      const view = desk(scenario,answers)
      expect(view.line).toBe(line)
      answers.push(view.coach.suggestion!)
    }
    const final = desk(scenario,answers)
    expect(final.line).toBe('accepted')
    expect(final.progress).toEqual({alternative:true,updateTime:true,bookingChat:true})
    expect(final.turns).toHaveLength(9)
    expect(desk(scenario,[...answers,'Hi again'])).toEqual(final)
    expect(desk(scenario,[]).turns).toHaveLength(1)
    for (const key of Object.keys(callers[scenario])) {
      expect(existsSync(new URL('../../../web/src/practice/audio/'+scenario+'-'+key+'.mp3',import.meta.url))).toBe(true)
    }
  })
  it('accepts a combined plan, but distinguishes refusals, questions and withdrawn offers', () => {
    const offer = 'I will check a laundry service nearby.'
    const update = 'I will update you in ten minutes in the booking chat.'
    expect(desk('S05',[offer+' '+update]).line).toBe('accepted')
    expect(desk('S05',[offer,'Can you update me in ten minutes in the booking chat?']).progress.updateTime).toBe(false)
    expect(desk('S05',[offer,'I cannot check the laundry after all.',update]).progress.alternative).toBe(false)
    expect(desk('S05',["I can't promise the repair, but I will find a laundromat.",update]).line).toBe('accepted')
    expect(desk('S05',["I won't check a laundry or give an update."]).line).not.toBe('accepted')
  })
})


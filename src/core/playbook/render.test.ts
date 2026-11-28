import { describe, expect, it } from 'vitest'
import type { UnitAttributeValue } from '@core/contracts'
import { playbookApi } from './index'
import { deepFreeze } from './test-fixtures'

const { renderInstruction } = playbookApi

describe('renderInstruction', () => {
  it('fills a unit placeholder from the attributes', () => {
    expect(renderInstruction('The router is {{unit.router.location}}.', { 'router.location': 'in the hallway cupboard' })).toEqual({
      text: 'The router is in the hallway cupboard.',
      missing: [],
    })
  })

  it('fills several placeholders and repeated ones', () => {
    const attributes = { 'fusebox.location': 'next to the door', 'heating.type': 'gas boiler' }
    const template = 'Fuse box: {{unit.fusebox.location}}. Heating: {{unit.heating.type}}. Again: {{unit.fusebox.location}}'
    expect(renderInstruction(template, attributes).text).toBe('Fuse box: next to the door. Heating: gas boiler. Again: next to the door')
  })

  it('accepts spaces inside the braces and keys with underscores and dashes', () => {
    const attributes = { 'water.main_valve_location': 'under the sink', 'lock.key-box': 'left of the door' }
    expect(renderInstruction('{{ unit.water.main_valve_location }} / {{unit.lock.key-box  }}', attributes)).toEqual({
      text: 'under the sink / left of the door',
      missing: [],
    })
  })

  it('takes whatever stands after "unit." as the key, so that nothing unusual slips through unfilled', () => {
    const attributes = { 'küche.tür': 'links', 'wifi/2.4ghz': 'channel 6' }
    expect(renderInstruction('{{unit.küche.tür}} | {{unit.wifi/2.4ghz}}', attributes)).toEqual({ text: 'links | channel 6', missing: [] })
    expect(renderInstruction('{{unit.router location}} {{unit.Boiler:Model }}', {})).toEqual({
      text: '{{unit.router location}} {{unit.Boiler:Model }}',
      missing: ['router location', 'Boiler:Model'],
    })
  })

  it('writes numbers and booleans as text', () => {
    expect(renderInstruction('Floor {{unit.floor}}, lift: {{unit.has_lift}}, steps: {{unit.steps}}', { floor: 3, has_lift: false, steps: 0 })).toEqual({
      text: 'Floor 3, lift: false, steps: 0',
      missing: [],
    })
  })

  it('leaves a placeholder it cannot fill in the text and reports its key once', () => {
    const result = renderInstruction('{{unit.router.location}} and {{unit.boiler.model}}, again {{unit.boiler.model}}', {
      'router.location': 'hallway',
    })
    expect(result).toEqual({ text: 'hallway and {{unit.boiler.model}}, again {{unit.boiler.model}}', missing: ['boiler.model'] })
  })

  it('reports missing keys in the order they appear', () => {
    expect(renderInstruction('{{unit.b}} {{unit.a}} {{unit.c}} {{unit.a}}', { c: 'x' }).missing).toEqual(['b', 'a'])
  })

  it('treats a blank attribute as missing rather than printing a gap', () => {
    expect(renderInstruction('Valve: {{unit.valve}}', { valve: '  ' })).toEqual({ text: 'Valve: {{unit.valve}}', missing: ['valve'] })
  })

  it('treats values that are not text, number or boolean as missing', () => {
    const broken = { a: null, b: undefined, c: Number.NaN, d: { nested: true } } as unknown as Record<string, UnitAttributeValue>
    expect(renderInstruction('{{unit.a}}{{unit.b}}{{unit.c}}{{unit.d}}', broken).missing).toEqual(['a', 'b', 'c', 'd'])
  })

  it('does not take members of Object.prototype for attributes', () => {
    expect(renderInstruction('{{unit.constructor}} {{unit.toString}}', {})).toEqual({
      text: '{{unit.constructor}} {{unit.toString}}',
      missing: ['constructor', 'toString'],
    })
  })

  it('leaves other placeholders and plain text alone', () => {
    expect(renderInstruction('The {{value}} tap, {{unit}} and {{ unit. }} stay; unit.router.location too.', { value: 'x', 'router.location': 'y' })).toEqual({
      text: 'The {{value}} tap, {{unit}} and {{ unit. }} stay; unit.router.location too.',
      missing: [],
    })
    expect(renderInstruction('', {})).toEqual({ text: '', missing: [] })
  })

  it('inserts values literally and does not expand placeholders inside them', () => {
    const attributes = { a: 'costs $& and $1', b: '{{unit.a}}' }
    expect(renderInstruction('{{unit.a}} | {{unit.b}}', attributes)).toEqual({ text: 'costs $& and $1 | {{unit.a}}', missing: [] })
  })

  it('leaves the attributes untouched and gives the same result every time', () => {
    const attributes = deepFreeze({ 'router.location': 'hallway' })
    const first = renderInstruction('{{unit.router.location}} {{unit.x}}', attributes)
    expect(renderInstruction('{{unit.router.location}} {{unit.x}}', attributes)).toEqual(first)
    expect(first).toEqual({ text: 'hallway {{unit.x}}', missing: ['x'] })
  })
})

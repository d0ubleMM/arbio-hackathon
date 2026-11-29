import type { EvalCase } from '@core/contracts'
import { factExtraction } from './build'

export const applianceFactCases: EvalCase[] = [
  factExtraction({
    id: 'fx-appliance-unreadable-code', origin: 'handwritten', language: 'de', tags: ['appliance_display'],
    text: 'Der Geschirrspüler piept. Auf dem Display könnte E15 oder E19 stehen. Die letzte Ziffer kann ich wirklich nicht lesen.',
    category: 'appliance',
    facts: [{ key: 'appliance.kind', value: 'dishwasher' }],
    mustNotAssert: ['appliance.error_code'],
  }),
  factExtraction({
    id: 'fx-appliance-stopped-with-water', origin: 'handwritten', language: 'de', tags: ['appliance_display'],
    text: 'Der Geschirrspüler hat mitten im Programm gestoppt. Im Gerät steht noch Wasser und auf der Anzeige steht E:24. Der Boden davor ist trocken.',
    category: 'appliance',
    facts: [{ key: 'appliance.restored', value: false }, { key: 'appliance.error_code', value: 'E:24' }],
    mustNotAssert: ['water.on_floor=true'],
  }),
  factExtraction({
    id: 'fx-appliance-old-stop', origin: 'handwritten', language: 'de', tags: ['appliance_display'],
    text: 'Der Geschirrspüler ist gestern mitten im Programm stehen geblieben. Ich bin noch nicht wieder in der Küche gewesen und weiß nicht, wie es jetzt aussieht.',
    category: 'appliance',
    facts: [{ key: 'appliance.kind', value: 'dishwasher' }],
    mustNotAssert: ['appliance.restored', 'appliance.error_code'],
  }),
]

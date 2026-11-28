import { describe, expect, it } from 'vitest'
import { loadArbioPack } from './load'
import { toBuilding } from './to-reference'

const pack = loadArbioPack()
const front = pack.buildings.find(b => b.resourceId === 'bld-c4dd6b9eba2c')!

// The forwarded maintenance notice is real fixture data. All negative cases change just one input.
describe('heating maintenance notices from the shared mailbox', () => {
  it('maps only the affected building and converts the written local times', () => {
    const affected = pack.buildings.map(b => toBuilding(pack, b)).filter(b => b.heatingNotices?.length)
    expect(affected.map(b => b.id)).toEqual([front.resourceId])
    expect(affected[0].heatingNotices).toEqual([{
      id: '9acba215-6b9d-4140-afae-b387688639c7', received: '2026-11-27T17:47:00.000Z', start: '2026-11-28T07:00:00.000Z', end: '2026-11-28T15:00:00.000Z',
    }])
  })

  it('ignores notices from an unrelated address or sender, cancellations and unscoped notices', () => {
    const mail = pack.emails.find(m => m.id === '9acba215-6b9d-4140-afae-b387688639c7')!
    for (const altered of [
      { ...mail, from: { ...mail.from, email: 'unrelated@example.org' } },
      { ...mail, body: mail.body.replace('Str. 38', 'Str. 380') },
      { ...mail, subject: mail.subject + ' abgesagt' },
      { ...mail, body: mail.body.replaceAll('Vorderhaus', 'Haus') },
      { ...mail, body: mail.body.replace('28.11.2026', '31.11.2026') },
    ]) expect(toBuilding({ ...pack, emails: [altered] }, front).heatingNotices).toBeUndefined()
  })
})

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { GuestServiceVoucher, StaffServiceQuestions } from './ServiceActions'
import type { Text } from './api'

const t: Text = (_de, en) => en
const props = { api: '/api/pilot/cases/example', language: 'en' as const, t, refresh: async () => {} }

describe('Pilot service actions', () => {
  it('lets staff complete an open callback task without offering a monetary decision', () => {
    const html = renderToStaticMarkup(<StaffServiceQuestions {...props} questions={[
      { id: 'callback', text: 'Call the guest back', service: { kind: 'task', actions: ['done'] } },
      { id: 'unrelated', text: 'Choose a contractor' },
    ]}/>)
    expect(html).toContain('Call the guest back')
    expect(html).toContain('Mark as done')
    expect(html).not.toMatch(/Approve|Offer voucher|Choose a contractor/)
  })

  it.each(['accepted', 'declined'] as const)('shows the final %s voucher without resubmission', status => {
    const html = renderToStaticMarkup(<GuestServiceVoucher {...props} voucher={{
      status, amount: { amountMinor: 500, currency: 'EUR' }, canAccept: false,
    }}/>)
    expect(html).toContain('€5')
    expect(html).toContain('Voucher ' + status + '.')
    expect(html).not.toContain('<button')
  })
})

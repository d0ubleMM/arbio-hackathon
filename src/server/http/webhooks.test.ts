import { expect, it } from 'vitest'
import { createHarness } from './test-support'

it.each(['inbound','status'])('retires the Vonage Messages %s route even with Verify configured', async route => {
  const h = createHarness({env:{VONAGE_API_KEY:'fixture',VONAGE_API_SECRET:'fixture-secret'}})
  const response = await h.app.fetch(new Request('http://localhost/webhooks/vonage/'+route,{method:'POST'}))
  expect(response.status).toBe(404)
  expect(h.engine.calls).toEqual([])
})

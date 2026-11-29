// Run with Node 24 and Playwright Chromium. PLAYWRIGHT_MODULE can point to an existing installation.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { createServer } from 'vite'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const streams = new Set()
let snapshot
const server = await createServer({
  configFile: new URL('../web/vite.config.ts', import.meta.url).pathname,
  server: { host: '127.0.0.1', port: 0 },
  plugins: [{ name: 'ticket-artwork-inbox', configureServer(vite) {
    vite.middlewares.use((req, res, next) => {
      if (req.url !== '/api/staff/stream') return next()
      streams.add(res)
      res.on('close', () => streams.delete(res))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': connected\n\n')
    })
  } }],
})

let browser
try {
  await server.listen()
  const { staffInbox } = await server.ssrLoadModule('/src/fixtures/staff.ts')
  const ticket = staffInbox.tickets[0]
  const changeTicket = (title, category, question) => {
    const row = { ...ticket, title, category, caseIds: [],
      ...(question && { owner: 'staff', actionTeam: question.team, nextQuestionId: question.questionId }) }
    snapshot = { ...staffInbox, questions: question ? [question] : [], tickets: [row],
      updatedAt: new Date().toISOString() }
    for (const stream of streams) stream.write('event: inbox\ndata: ' + JSON.stringify(snapshot) + '\n\n')
  }
  changeTicket('A wireless router has no signal', 'wifi')
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE })
  const page = await browser.newPage({ serviceWorkers: 'block' })
  const json = (route, data) => route.fulfill({ json: data })
  await page.route('**/api/staff/me', r => json(r, { staffId: 'operator', name: 'Operator' }))
  await page.route('**/api/staff/inbox', r => json(r, snapshot))
  await page.route('**/api/staff/ticket-desk**', r => json(r, {}))
  let release
  const first = page.waitForRequest(r => r.url().includes('/api/staff/ticket-artwork/') && r.method() === 'POST')
  const delayed = new Promise(resolve => { release = resolve })
  let count = 0
  await page.route('**/api/staff/ticket-artwork/*', async route => {
    assert.equal(route.request().method(), 'POST')
    assert.equal(route.request().postData(), null)
    assert.equal(route.request().headers()['x-requested-with'], 'backoffice')
    count++
    if (count === 1) {
      await delayed
      return json(route, { kind: 'motif', motif: 'wifi' }).catch(() => {})
    }
    if (count === 2) return route.fulfill({ status: 429, headers: { 'retry-after': '1' } })
    if (count === 3 || count === 4) return json(route, { kind: 'image', version: 'synthetic-version' })
    return json(route, { kind: 'unavailable' })
  })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP/wAAAAASUVORK5CYII=', 'base64')
  let thumbnailAvailable = false
  await page.route('**/image?cached=1&v=*', route => thumbnailAvailable
    ? route.fulfill({ contentType: 'image/png', body: png })
    : route.fulfill({ status: 204 }))
  await page.route('**/image?version=synthetic-version', r => r.fulfill({ status: 404 }))
  await page.route('**/image?version=synthetic-version&retry=1', r => {
    thumbnailAvailable = true
    return r.fulfill({ contentType: 'image/png', body: png })
  })
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  await page.goto(origin + '/staff/tickets')
  await page.locator('.tw-art-object[data-motif="wifi"]').waitFor()
  await first
  changeTicket('A balcony awning crank is jammed', 'other')
  await page.waitForFunction(() => document.querySelector('.tw-art-generated')?.naturalWidth === 1)
  release()
  await page.waitForTimeout(100)
  assert.equal(await page.locator('.tw-art-generated').count(), 1)
  const card = page.locator('.tw-context')
  await card.getByRole('button').click()
  await page.waitForURL(u => u.searchParams.get('ticket') === ticket.ticketId)
  await page.getByRole('dialog').waitFor()
  await page.waitForFunction(() => document.querySelector('.tw-detail-head .ticket__symbol-img')?.naturalWidth === 1)
  assert.equal(count, 4)
  await page.keyboard.press('Escape')
  await page.waitForURL(u => !u.searchParams.has('ticket'))
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  const approval = { ...staffInbox.questions[0], ticketId: ticket.ticketId, team: 'maintenance', kind: 'approval',
    afterHoursCallOut: true, amount: { currency: 'EUR', amountMinor: 5930 } }
  changeTicket('A leaking pipe elbow', 'water_leak', approval)
  await page.locator('.tw-art-object[data-motif="water_leak"]').waitFor()
  assert.equal(await page.locator('.tw-art-generated').count(), 0)
  assert.match(await card.locator('h3').innerText(), /(?:59[,.]30).*(?:freigeben|call-out)/)
  assert.equal(await card.locator('.tw-context-subject').innerText(), 'A leaking pipe elbow')
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await card.evaluate(el => el.scrollWidth <= el.clientWidth), true)
  await page.waitForTimeout(300)
  assert.equal(count, 5)
  const optionalErrors = []
  page.on('console', message => {
    if (message.type() === 'error' && message.location().url.includes('/ticket-artwork/')) optionalErrors.push(message.text())
  })
  thumbnailAvailable = false
  changeTicket('Reinigungspartner meldet: kein Warmwasser', 'cleanliness')
  await page.locator('.tw-art-object[data-motif="hot_water"]').waitFor()
  await page.waitForFunction(() => !document.querySelector('.ticket__symbol-img'))
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height })
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme })
      const tile = page.locator('.ticket__symbol').first()
      const palette = await tile.evaluate(el => ({
        paper: getComputedStyle(el.querySelector('svg > rect')).fill,
        tile: getComputedStyle(el).backgroundColor,
        ink: getComputedStyle(el.querySelector('svg [fill*="--ink"]')).fill,
      }))
      assert.equal(palette.tile, palette.paper)
      const brightness = rgb => rgb.match(/\d+/g).map(Number).reduce((a, b) => a + b, 0) / 3
      assert.ok(scheme === 'dark' ? brightness(palette.paper) < 80 : brightness(palette.paper) > 210)
      assert.ok(Math.abs(brightness(palette.ink) - brightness(palette.paper)) > 150)
      assert.equal(await card.evaluate(el => el.scrollWidth <= el.clientWidth), true)
      if (process.env.ARTWORK_SCREENSHOTS) {
        await page.screenshot({ path: join(process.env.ARTWORK_SCREENSHOTS, `desk-${width}-${scheme}.png`) })
      }
    }
  }
  assert.deepEqual(optionalErrors, [])
  await page.waitForTimeout(300)
  assert.equal(count, 6)
  // A browser that knows it lost connectivity should request no optional ticket artwork.
  const requests = []
  page.on('request', request => { if (request.url().includes('/ticket-artwork/')) requests.push(request.url()) })
  await page.context().setOffline(true)
  await page.waitForFunction(() => !navigator.onLine)
  await card.getByRole('button').click()
  await page.getByRole('dialog').waitFor()
  assert.equal(await page.locator('.tw-detail-head .ticket__symbol-svg').count(), 1)
  assert.equal(await page.locator('.tw-detail-head .ticket__symbol-img').count(), 0)
  assert.deepEqual(requests, [])
  console.log('Desk artwork: current subject, retry, cache-only drawer, thermal fallback, light/dark desktop and mobile, offline drawer.')
} finally {
  await browser?.close()
  for (const stream of streams) stream.end()
  await server.close()
}

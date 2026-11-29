// Run with Node 24: node --import tsx tests/staff-voice-nav/staff-shell.engine.browser.mjs
// Requires Playwright Chromium. PLAYWRIGHT_MODULE may point to an external installation.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { getRequestListener } from '@hono/node-server'
import { createServer } from 'vite'
import { createMemoryAnalytics, createMemorySink } from '../../src/adapters/mock/index.ts'
import { seedReference } from '../../data/seed/index.ts'
import { visibilityApi } from '../../src/core/visibility/index.ts'
import { loadConfig } from '../../src/server/config.ts'
import { createEngine } from '../../src/server/engine/index.ts'
import { fakeCore, testDeps, inHouseReservation } from '../../src/server/engine/test-support.ts'
import { createApp } from '../../src/server/http/app.ts'
import { createRateLimiter, createTokenService } from '../../src/server/security/index.ts'
import { createStaffVoiceNavRoutes } from '../../src/server/staff-voice-nav/routes.ts'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const prefix = '/api/staff/voice-nav'
const fixtureLogin = 'browser-fixture-login'
let dispatchApi
const web = await createServer({
  configFile: new URL('../../web/vite.config.ts', import.meta.url).pathname,
  server: { host: '127.0.0.1', port: 0, strictPort: true },
  plugins: [{
    name: 'staff-shell-real-engine',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.startsWith('/api/') && dispatchApi) {
          dispatchApi(request, response)
        } else next()
      })
    },
  }],
})

let browser
try {
  await web.listen()
  const origin = `http://127.0.0.1:${web.httpServer.address().port}`
  const core = fakeCore()
  core.visibility = visibilityApi
  const { deps, clock } = testDeps({ core })
  const appSecret = 'synthetic-browser-fixture-app-secret-0000'
  deps.security.tokens = createTokenService({
    appSecret,
    staffPasscode: fixtureLogin,
    clock,
    directory: deps.directory,
  })
  const engine = createEngine(deps)
  await engine.start()
  const reservation = inHouseReservation(deps)
  const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web', language: 'en' })
  const initialOwner = engine.world().cases[caseId].owner
  assert.equal(initialOwner.kind, 'agent')
  const unrelatedReservation = deps.directory.listReservations().find(item => item.id !== reservation.id && item.status !== 'cancelled')
  assert.ok(unrelatedReservation)
  const unrelatedCaseId = await engine.openCase({ reservationId: unrelatedReservation.id, channel: 'web', language: 'en' })
  const ticketId = deps.ids.next('ticket')
  const { buildingId, unitId } = engine.world().cases[caseId]
  const ticketTitle = 'Fixture heating repair'
  await engine.submit([{
    actor: { kind: 'system', component: 'sim' },
    payload: { type: 'ticket.created', ticketId, caseIds: [caseId], scope: { level: 'unit', buildingId, unitId },
      team: 'maintenance', skill: 'heating', category: 'heating', title: ticketTitle, guestLabel: ticketTitle,
      priority: 'high', needsAccess: false,
      brief: { problem: [], tried: [], equipment: [], evidence: [], access: { mode: 'unknown' }, missingEquipment: [], likelyParts: [] },
      derivedFrom: { playbookId: 'heating', playbookVersion: 1, workRuleId: 'repair_boiler_urgent' }, dedupeKey: ticketId },
  }])

  const config = loadConfig({
    DEMO_MODE: '1',
    STAFF_PASSCODE: fixtureLogin,
    APP_SECRET: appSecret,
    PSEUDONYM_SECRET: 'synthetic-browser-fixture-pseudonym-secret-0000',
    PUBLIC_BASE_URL: origin,
  })
  const httpDeps = {
    engine,
    config,
    clock,
    ids: deps.ids,
    media: deps.media,
    logger: deps.logger,
    directory: deps.directory,
    playbooks: deps.playbooks,
    policyRules: deps.policyRules,
    staff: seedReference.staff,
    tokens: deps.security.tokens,
    uploadValidator: deps.security.uploadValidator,
    core: { visibility: core.visibility, knowledge: core.knowledge },
    contractorChannel: deps.channels.contractor,
    analytics: createMemoryAnalytics(createMemorySink()),
    rateLimiter: createRateLimiter({ capacity: 10_000, refillPerSecond: 0, clock }),
  }
  const voiceRoutes = createStaffVoiceNavRoutes(httpDeps, deps.security.redactor, {
    securityClock: { now: () => new Date() },
  })
  const app = createApp({
    ...httpDeps,
    mount: [{ path: prefix, app: voiceRoutes }],
  }, { webDistDir: '/unused-staff-browser-fixture-web-dist' })
  dispatchApi = getRequestListener(app.fetch)

  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  page.setDefaultTimeout(7_000)
  await page.addInitScript(() => localStorage.setItem('arbio-lang', 'en'))
  const browserErrors = []
  page.on('pageerror', (error) => browserErrors.push(error.message))
  await page.goto(`${origin}/staff`)
  const capabilitiesWithoutSession = await page.request.get(`${origin}${prefix}/capabilities`)
  assert.equal(capabilitiesWithoutSession.status(), 401)
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor()
  const dock = page.getByTestId('staff-voice-dock')
  assert.equal(await dock.count(), 0)
  await page.locator('input[type=password]').fill(fixtureLogin)
  const loginResponse = page.waitForResponse((response) => response.url().endsWith('/api/staff/login'))
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  assert.equal((await loginResponse).status(), 200)
  await dock.waitFor()

  const command = async (text) => {
    const posted = page.waitForResponse((response) => response.url().endsWith(`${prefix}/command`))
    await dock.getByRole('textbox', { name: 'Command', exact: true }).fill(text)
    await dock.getByRole('button', { name: 'Run', exact: true }).click()
    const response = await posted
    assert.equal(response.status(), 200)
    return response.json()
  }

  const read = await command('Read brief')
  assert.equal(read.kind, 'ui_action')
  assert.equal(read.action.type, 'read_brief')
  assert.ok(read.action.text.length > 10)
  await dock.getByText(read.action.text, { exact: true }).waitFor()
  assert.equal(engine.world().cases[caseId].owner.kind, 'agent')

  await dock.evaluate(element => { element.dataset.browserFixture = 'persistent' })
  await page.locator('.rail-nav a[href="/staff/tickets"]').click()
  await page.getByRole('button', { name: /^Cases / }).click()
  await page.locator(`main a[href="/staff/case/${caseId}"]`).waitFor()
  await page.getByRole('button', { name: /^Tickets /, exact: false }).click()
  await page.locator(`button[data-ticket="${ticketId}"]`).click()
  await page.waitForURL(url => url.searchParams.get('ticket') === ticketId)
  const drawer = page.getByRole('dialog', { name: ticketTitle })
  await drawer.getByTestId('staff-voice-dock').waitFor()
  assert.equal(await drawer.getByTestId('staff-voice-dock').getAttribute('data-browser-fixture'), 'persistent')
  const sent = page.waitForRequest(request => request.url().endsWith(`${prefix}/command`))
  const stage = await command('Take over')
  const { uiContext } = (await sent).postDataJSON()
  assert.equal(uiContext.activeTab, 'tickets')
  assert.equal(uiContext.teamFilter, 'all')
  assert.deepEqual(uiContext.focused, { kind: 'ticket', id: ticketId })
  assert.equal(stage.kind, 'stage_confirmation')
  assert.equal(stage.effectPreview.affectedCases, 1)
  assert.equal(stage.requiresSecondFactor, false)
  assert.equal(engine.world().cases[caseId].owner.kind, 'agent')
  const dialog = dock.getByRole('alertdialog')
  await dialog.getByText(stage.summary, { exact: true }).waitFor()
  const confirmation = page.waitForResponse((response) => response.url().endsWith(`${prefix}/confirm`))
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  const confirmed = await confirmation
  assert.equal(confirmed.status(), 200)
  const receipt = await confirmed.json()
  assert.equal(receipt.status, 'committed')
  assert.deepEqual(receipt.committedEventTypes, ['case.taken_over'])
  assert.equal(engine.world().cases[caseId].owner.kind, 'staff')
  assert.equal(engine.world().cases[unrelatedCaseId].owner.kind, 'agent')
  assert.equal(engine.eventsOfCase(caseId).filter(({ payload }) => payload.type === 'case.taken_over').length, 1)
  await drawer.getByRole('button', { name: 'Dismiss' }).click()
  await drawer.waitFor({ state: 'hidden' })
  assert.equal(await dock.getAttribute('data-browser-fixture'), 'persistent')
  await page.getByRole('button', { name: /^Cases / }).click()
  await page.locator(`main a[href="/staff/case/${caseId}"]`).click()
  await page.getByRole('button', { name: 'Hand back to the assistant', exact: true }).waitFor()
  assert.deepEqual(browserErrors, [])
  console.log('Staff shell browser regression passed against mounted routes and real engine')
} finally {
  await browser?.close()
  await web.close()
}

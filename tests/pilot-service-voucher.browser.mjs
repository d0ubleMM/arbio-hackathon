// Run from the root with Node 24 and Playwright Chromium. PLAYWRIGHT_MODULE may be an absolute path.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { createServer } from 'vite'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const money = { currency: 'EUR', amountMinor: 500 }
const staffCookie = 'pilot-browser-fixture=staff'
const cases = new Map()
const mutations = []
for (const shell of ['integrated', 'standalone']) {
  for (const purpose of ['accept', 'decline', 'disabled', 'transferred', 'no-code', 'direct']) {
    const id = `${shell}-${purpose}`
    cases.set(id, { id, purpose, language: shell === 'integrated' ? 'en' : 'de', phase: 'assistant', status: 'resolved',
      headline: `Voucher fixture ${id}`, unitLabel: 'Fixture studio', decisions: [], starts: 0, checks: 0 })
  }
}

function reply(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function body(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString())
}

function voucher(item) {
  if (!item.voucher) return undefined
  return { amount: money, status: item.voucher, canAccept: item.purpose === 'direct' && item.voucher === 'offered',
    verificationAvailable: !['disabled', 'direct'].includes(item.purpose) }
}

const standalone = '<!doctype html><html><body><div id="app"></div><script type="module" src="/src/pilot-browser-fixture.tsx"></script></body></html>'
const standaloneEntry = `
  import { StrictMode } from 'react';
  import { createRoot } from 'react-dom/client';
  import { App } from '/src/pilot/App.tsx';
  createRoot(document.getElementById('app')).render(<StrictMode><App /></StrictMode>);
`

const web = await createServer({
  configFile: new URL('../web/vite.config.ts', import.meta.url).pathname,
  server: { host: '127.0.0.1', port: 0, strictPort: true },
  plugins: [{
    name: 'pilot-service-browser-fixture',
    resolveId(id) {
      if (id === '/src/pilot-browser-fixture.tsx') return id
    },
    load(id) {
      if (id === '/src/pilot-browser-fixture.tsx') return standaloneEntry
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        void handle(req, res, next).catch(next)
      })
      async function handle(req, res, next) {
        const path = new URL(req.url, 'http://fixture.invalid').pathname
        if (req.headers['x-fixture-shell'] === 'standalone' && req.headers.accept?.includes('text/html')) {
          res.setHeader('content-type', 'text/html')
          return res.end(await server.transformIndexHtml(path, standalone))
        }
        if (path.startsWith('/api/staff/')) return reply(res, { error: { code: 'unauthorized' } }, 401)
        if (!path.startsWith('/api/pilot/')) return next()
        const isStaff = Boolean(req.headers.cookie?.includes(staffCookie))
        if (path === '/api/pilot/me') return reply(res, { authenticated: isStaff })
        if (path === '/api/pilot/login') {
          assert.equal(req.headers['x-requested-with'], 'backoffice')
          assert.equal((await body(req)).passcode, 'browser-fixture')
          res.setHeader('set-cookie', staffCookie + '; Path=/api/pilot; HttpOnly; SameSite=Strict')
          return reply(res, { authenticated: true })
        }
        if (path === '/api/pilot/desk') {
          if (!isStaff) return reply(res, {}, 401)
          return reply(res, { reservations: [], cases: [...cases.values()] })
        }
        const staff = /^\/api\/pilot\/cases\/([^/]+)(\/.*)?$/.exec(path)
        if (staff) {
          if (!isStaff) return reply(res, {}, 401)
          const item = cases.get(staff[1])
          if (!item) return reply(res, {}, 404)
          if (!staff[2]) {
            const question = item.decisions.length === 0 ? { id: 'approval', text: 'Approve the fixture voucher', service: {
              kind: 'voucher_approval', actions: ['approve', 'reject'], amount: money,
            } } : item.decisions.length === 1 ? { id: 'delivery', text: 'Deliver the fixture voucher', service: {
              kind: 'voucher_delivery', actions: ['offer'], amount: money,
            } } : undefined
            return reply(res, { ...item, transcript: [], jobs: [], questions: question ? [question] : [],
              ...(item.purpose === 'transferred' ? {
                mainCaseId: 'canonical-fictional-case',
                mainCaseUrl: `http://${req.headers.host}/staff/case/canonical-fictional-case`,
              } : {}) })
          }
          if (req.method === 'POST' && staff[2].startsWith('/service/questions/')) {
            assert.equal(req.headers['x-requested-with'], 'backoffice')
            assert.equal(req.headers.origin, `http://${req.headers.host}`)
            const { action } = await body(req)
            assert.equal(action, item.decisions.length === 0 ? 'approve' : 'offer')
            item.decisions.push(action)
            if (action === 'offer') item.voucher = 'offered'
            return reply(res, { ok: true })
          }
          if (staff[2].startsWith('/call')) return reply(res, { phase: 'assistant' })
        }
        const guest = /^\/api\/pilot\/g\/fixture-token\/cases\/([^/]+)(\/.*)$/.exec(path)
        if (guest) {
          assert.equal(req.headers.cookie, undefined, 'guest requests omit the staff cookie')
          const item = cases.get(guest[1])
          if (!item) return reply(res, {}, 404)
          const messages = item.purpose === 'accept' ? Array.from({ length: 30 }, (_, index) => ({
            id: 'fixture-message-' + index, seq: index, from: 'assistant', text: 'A previous fictional conversation message.',
          })) : []
          const view = () => ({ language: item.language, headline: item.headline, unitLabel: item.unitLabel,
            status: 'resolved', handledBy: 'team', messages, tasks: [], speechAvailable: false, serviceVoucher: voucher(item),
            handedToMain: item.purpose === 'transferred' })
          if (guest[2] === '/pilot') return reply(res, view())
          if (guest[2] === '/call') return reply(res, { phase: 'assistant' })
          assert.equal(req.headers.origin, `http://${req.headers.host}`)
          const data = await body(req)
          mutations.push([item.id, guest[2], data])
          const base = '/service/voucher'
          if (guest[2] === base + '/verification/start') {
            item.starts++
            item.challengeId = randomUUID()
            const expiresAt = new Date(Date.now() + (item.purpose === 'no-code' ? 1500 : 300_000)).toISOString()
            return reply(res, { challengeId: item.challengeId, expiresAt })
          }
          if (guest[2] === base + '/verification/check') {
            item.checks++
            assert.equal(data.challengeId, item.challengeId)
            if (data.code === '111111') return reply(res, { error: 'wrong_code' }, 403)
            if (data.code === '555555') return reply(res, { error: 'verification_busy' }, 409)
            if (data.code === '444444') return reply(res, { error: 'invalid_challenge' }, 403)
            if (data.code === '222222') return reply(res, { error: 'challenge_expired' }, 410)
            assert.equal(data.code, '333333')
            item.voucher = 'accepted'
            return reply(res, view())
          }
          if (guest[2] === base) {
            assert.deepEqual(data, { accepted: item.purpose === 'direct' })
            item.voucher = data.accepted ? 'accepted' : 'declined'
            return reply(res, view())
          }
        }
        return reply(res, {}, 404)
      }
    },
  }],
})

let browser
try {
  await web.listen()
  const origin = `http://127.0.0.1:${web.httpServer.address().port}`
  browser = await chromium.launch({ headless: true })
  for (const shell of ['integrated', 'standalone']) {
    const en = shell === 'integrated'
    const t = (english, german) => en ? english : german
    const prefix = en ? '/pilot' : ''
    const context = await browser.newContext({ extraHTTPHeaders: { 'x-fixture-shell': shell } })
    await context.addInitScript(locale => localStorage.setItem('arbio-pilot-language', locale), t('en', 'de'))
    const page = await context.newPage()
    page.setDefaultTimeout(8_000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(origin + (prefix || '/'))
    await page.locator('input[type=password]').fill('browser-fixture')
    await page.getByRole('button', { name: t('Sign in', 'Anmelden'), exact: true }).click()
    for (const outcome of ['accept', 'decline']) {
      const id = `${shell}-${outcome}`
      const item = cases.get(id)
      await page.getByRole('link', { name: new RegExp(item.headline) }).click()
      await page.waitForURL(url => url.pathname === prefix + '/staff/' + id)
      const service = page.locator('section').filter({ has: page.getByRole('heading', {
        name: t('Open service tasks', 'Offene Serviceaufgaben'),
      }) })
      await service.getByRole('button', { name: t('Approve', 'Freigeben'), exact: true }).waitFor()
      assert.equal(await page.getByText('Approve the fixture voucher', { exact: true }).count(), 1)
      await service.getByRole('button', { name: t('Approve', 'Freigeben'), exact: true }).click()
      const guest = outcome === 'accept' ? await context.newPage() : page
      const guestUrl = origin + prefix + '/g/fixture-token/' + id
      if (guest !== page) {
        guest.setDefaultTimeout(8_000)
        guest.on('pageerror', error => errors.push(error.message))
        await guest.goto(guestUrl)
        await guest.waitForFunction(() => {
          const thread = document.querySelector('.gc-thread')
          return !!thread && thread.scrollHeight > thread.clientHeight && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 15
        })
      }
      await service.getByRole('button', { name: t('Offer voucher', 'Gutschein anbieten'), exact: true }).click()
      await service.waitFor({ state: 'hidden' })
      assert.deepEqual(item.decisions, ['approve', 'offer'])

      if (guest === page) await guest.goto(guestUrl)
      else await guest.bringToFront()
      const heading = guest.getByRole('heading', { name: new RegExp(t('Your voucher', 'Dein Gutschein')) })
      await heading.waitFor({ state: 'attached' })
      assert.match(await heading.innerText(), t(/€5(?:\.00)?/, /5(?:,00)?\s*€/))
      if (outcome === 'accept') {
        assert.equal(await heading.evaluate(element => {
          const thread = element.closest('.gc-thread').getBoundingClientRect()
          const rect = element.getBoundingClientRect()
          return rect.top >= thread.top && rect.bottom <= thread.bottom
        }), true, 'a voucher must appear within a thread already pinned to its latest message')
        const requestCode = guest.getByRole('button', { name: t('Request verification code', 'Bestätigungscode anfordern'), exact: true })
        await requestCode.click()
        const code = guest.getByRole('textbox', { name: t('Code for this booking', 'Code für diese Buchung') })
        const verify = guest.getByRole('button', { name: t('Verify code and accept voucher', 'Code bestätigen und Gutschein annehmen') })
        await code.fill('123')
        assert.equal(await verify.isDisabled(), true)
        assert.equal(await requestCode.count(), 0)
        await code.fill('111111')
        await verify.click()
        await guest.getByRole('alert').filter({ hasText: t(/wrong|incorrect|does not match/i, /falsch|stimmt nicht/i) }).waitFor()
        assert.equal(await code.isVisible(), true)
        await code.fill('555555')
        await verify.click()
        await guest.getByRole('alert').filter({ hasText: t(/verification is in progress/i, /prüfung läuft/i) }).waitFor()
        assert.equal(await code.inputValue(), '555555')
        await code.fill('444444')
        await verify.click()
        await code.waitFor({ state: 'hidden' })
        await requestCode.click()
        await code.fill('222222')
        await verify.click()
        await code.waitFor({ state: 'hidden' })
        await requestCode.click()
        await code.fill('333333')
        await verify.click()
        await guest.getByText(t('Voucher accepted.', 'Gutschein angenommen.'), { exact: true }).waitFor()
        assert.equal(item.starts, 3)
        assert.equal(item.checks, 5)
        await guest.close()
      } else {
        await guest.getByRole('button', { name: t('Decline voucher', 'Gutschein ablehnen'), exact: true }).click()
        await guest.getByText(t('Voucher declined.', 'Gutschein abgelehnt.'), { exact: true }).waitFor()
        assert.equal(item.starts, 0)
      }
      await page.goto(origin + (prefix || '/'))
    }
    for (const purpose of ['disabled', 'transferred']) {
      const item = cases.get(`${shell}-${purpose}`)
      item.voucher = 'offered'
      await page.goto(origin + prefix + '/g/fixture-token/' + item.id)
      await page.getByRole('heading', { name: t('Arbio Guest Service', 'Arbio Gästeservice') }).waitFor()
      assert.equal(await page.getByRole('button', { name: t('Accept voucher', 'Gutschein annehmen'), exact: true }).count(), 0)
      assert.equal(await page.getByRole('button', { name: t('Request verification code', 'Bestätigungscode anfordern'), exact: true }).count(), 0)
      assert.equal(await page.getByRole('button', { name: t('Decline voucher', 'Gutschein ablehnen'), exact: true }).count(), purpose === 'disabled' ? 1 : 0)
    }
    const missingCode = cases.get(`${shell}-no-code`)
    missingCode.voucher = 'offered'
    await page.goto(origin + prefix + '/g/fixture-token/' + missingCode.id)
    const requestAfterExpiry = page.getByRole('button', { name: t('Request verification code', 'Bestätigungscode anfordern'), exact: true })
    const codeInput = page.getByRole('textbox', { name: t('Code for this booking', 'Code für diese Buchung') })
    await requestAfterExpiry.click()
    await codeInput.waitFor()
    await codeInput.waitFor({ state: 'hidden' })
    await requestAfterExpiry.click()
    await codeInput.waitFor()
    assert.equal(missingCode.starts, 2)
    assert.equal(missingCode.checks, 0, 'a guest without an SMS can request a new code without sending a guess')

    const direct = cases.get(`${shell}-direct`)
    direct.voucher = 'offered'
    await page.goto(origin + prefix + '/g/fixture-token/' + direct.id)
    await page.getByRole('button', { name: t('Accept voucher', 'Gutschein annehmen'), exact: true }).click()
    await page.getByText(t('Voucher accepted.', 'Gutschein angenommen.'), { exact: true }).waitFor()
    assert.equal(direct.starts, 0)
    if (en) {
      await page.goto(origin + prefix + '/staff/integrated-transferred')
      const transfer = page.getByRole('link', { name: /^Open main case/ })
      await transfer.waitFor()
      assert.equal(await page.getByRole('heading', { name: 'Open service tasks' }).count(), 0)
      await transfer.click()
      await page.waitForURL(url => url.pathname === '/staff/case/canonical-fictional-case')
    }
    assert.deepEqual(errors, [])
    await context.close()
  }
  assert.equal(mutations.filter(([, path, data]) => path === '/service/voucher' && data.accepted === false).length, 2)
  assert.equal(mutations.filter(([, path, data]) => path === '/service/voucher' && data.accepted === true).length, 2)
  console.log('Pilot browser voucher approval, offer, verification recovery and decline passed on both entry paths')
} finally {
  await browser?.close()
  await web.close()
}

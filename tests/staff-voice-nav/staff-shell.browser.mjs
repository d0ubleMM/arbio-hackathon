// Run from the repository root with Node 24 and Playwright Chromium installed.
// Set PLAYWRIGHT_MODULE to a Playwright module path if it is not installed in this workspace.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { createServer } from 'vite'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const streams = new Set()
const commands = []
const confirms = []
const answers = []
const interpretations = []
let dictations = 0
let questionSequence = 0
let inboxReads = 0
let caseReads = 0
let knowledgeReads = 0
let openedStreams = 0
let capabilityChecks = 0
let staffEndpointRequests = 0
let commandsAvailable = true
let quoteRequests = 0
let refreshQuoteAt = 0
let uploads = 0
let signedIn = true
let stage = 0
let inbox
let caseView
let knowledge
let question
let ticket
let issue
let notice
let rule

const telemetry = {
  model: 'mock-decisions', latencyMs: 10, outputTokens: 0,
  intent: 'focus_item', intentProb: 0.99, intentMargin: 0.98,
  target: 'current', targetProb: 0.99, targetMargin: 0.98,
  hasFreeformProb: 0, cascadedToModelFast: false,
}
const scope = { level: 'case' }
const quote = {
  label: 'Fixture partner quote',
  window: { from: new Date(Date.now() + 60_000).toISOString(), to: new Date(Date.now() + 120_000).toISOString() },
  cost: { amountMinor: 6500, currency: 'EUR' },
}
function focus(itemKind, id, history) {
  return { type: 'focus_item', itemKind, id, key: `${itemKind[0]}:${id}`, history }
}
function send(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
async function json(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString())
}
function changeQuestion(update) {
  const currentId = question.questionId
  if (inbox.questions.some((item) => item.questionId === currentId)) {
    question = { ...question, ...update }
    inbox.questions = inbox.questions.map((item) => item.questionId === currentId ? question : item)
  } else {
    question = { ...question, questionId: `q-fixture-${++questionSequence}`, ...update }
    inbox.questions = [...inbox.questions, question]
  }
  inbox.updatedAt = new Date().toISOString()
}
async function fixtureApi(req, res, next) {
  const { pathname } = new URL(req.url, 'http://fixture.invalid')
  if (!pathname.startsWith('/api/staff/')) return next()
  staffEndpointRequests++
  if (pathname === '/api/staff/login') {
    assert.equal(typeof (await json(req)).passcode, 'string')
    signedIn = true
    return send(res, { ok: true })
  }
  if (pathname === '/api/staff/voice-nav/capabilities') capabilityChecks++
  if (!signedIn) return send(res, { error: { code: 'unauthorized' } }, 401)
  if (pathname === '/api/staff/logout') {
    signedIn = false
    return send(res, { ok: true })
  }
  if (pathname === '/api/staff/me') return send(res, { staffId: 'test-staff', name: 'Test operator' })
  if (pathname === '/api/staff/voice-nav/capabilities') return send(res, { localSttAvailable: true, commandsAvailable })
  if (pathname === '/api/staff/stream') {
    openedStreams++
    streams.add(res)
    res.on('close', () => streams.delete(res))
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    res.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
    return
  }
  if (pathname === '/api/staff/inbox') {
    inboxReads++
    if (refreshQuoteAt && refreshQuoteAt <= Date.now()) {
      refreshQuoteAt = 0
      changeQuestion({ canRequestQuote: true })
    }
    return send(res, inbox)
  }
  if (pathname === '/api/staff/knowledge') {
    knowledgeReads++
    return send(res, knowledge)
  }
  if (pathname === '/api/staff/crew') return send(res, [])
  if (pathname === `/api/staff/ticket-desk/${ticket.ticketId}`) {
    return send(res, { ticket, refundReview: false, linkableCaseIds: [] })
  }
  if (pathname === `/api/staff/cases/${caseView.caseId}`) {
    caseReads++
    return send(res, caseView)
  }
  if (pathname === '/api/staff/dictation') {
    assert.equal(req.method, 'POST')
    assert.equal(req.headers['x-requested-with'], 'backoffice')
    assert.match(req.headers['content-type'] ?? '', /^audio\//)
    for await (const _ of req) { /* Consume the local audio upload. */ }
    dictations++
    return send(res, { text: 'Original dictation' })
  }
  if (pathname === `/api/staff/questions/${question.questionId}/interpret`) {
    const body = await json(req)
    interpretations.push(body)
    return send(res, { answerText: body.text, understoodAs: body.text, suggestedStore: { as: 'none', scopeLevel: 'case' } })
  }
  if (pathname === `/api/staff/questions/${question.questionId}/request-quote`) {
    assert.equal(req.method, 'POST')
    assert.equal(req.headers['x-requested-with'], 'backoffice')
    quoteRequests++
    changeQuestion({ canRequestQuote: false, awaitingOffer: true })
    return send(res, { ok: true })
  }
  if (pathname === `/api/staff/questions/${question.questionId}/answer`) {
    answers.push(await json(req))
    inbox.questions = inbox.questions.filter((item) => item.questionId !== question.questionId)
    inbox.updatedAt = new Date().toISOString()
    return send(res, { ok: true })
  }
  if (pathname === '/api/staff/voice-nav/brief-speech') {
    res.writeHead(200, { 'content-type': 'audio/wav' })
    res.end('fixture audio')
    return
  }
  if (pathname === '/api/staff/voice-nav/confirm') {
    const body = await json(req)
    confirms.push(body)
    if (body.secondFactorPasscode === '111111') {
      return send(res, { ok: false, reason: 'invalid_passcode', message: 'Invalid code' }, 422)
    }
    const status = body.decision === 'cancel' ? 'cancelled' : 'committed'
    return send(res, { ok: true, pendingActionId: body.pendingActionId, status, summary: status, committedEventTypes: ['case.taken_over'] })
  }
  if (pathname === '/api/staff/voice-nav/command') {
    if (req.headers['content-type']?.startsWith('multipart/form-data')) {
      for await (const _ of req) { /* Consume the captured audio. */ }
      uploads++
      return send(res, { kind: 'no_op', transcript: 'Captured', reason: 'unclear', message: 'Captured' })
    }
    const body = await json(req)
    const { text } = body
    commands.push(body)
    if (text === 'deny voice only') return send(res, { error: { code: 'forbidden' } }, 403)
    if (text === 'deny') {
      signedIn = false
      return send(res, { error: { code: 'forbidden' } }, 403)
    }
    if (['stage', 'stage secure', 'stage expiring'].includes(text)) {
      const secure = text !== 'stage'
      return send(res, {
        kind: 'stage_confirmation', pendingActionId: `stage-${++stage}`,
        transcript: text, expiresAt: new Date(Date.now() + (text === 'stage expiring' ? 2_400 : 30_000)).toISOString(), summary: 'Review fixture action',
        effectPreview: {
          actionLabel: 'Review fixture action', affectedCases: 2, amount: { amountMinor: 6500, currency: 'EUR' },
          approvalTotal: { amountMinor: 13000, currency: 'EUR' }, storeAs: 'precedent', storeScope: 'building', scopeLabel: 'Fixture building',
        },
        requiresSecondFactor: secure, requiresTapOnly: secure, telemetry,
      })
    }
    const actions = {
      question: focus('question', question.questionId),
      ticket: focus('ticket', ticket.ticketId),
      issue: focus('issue', issue.issueKey),
      notice: focus('notice', notice.id),
      rule: focus('rule', rule.ruleProposalId),
      case: focus('case', caseView.caseId),
      cases: { type: 'switch_tab', tab: 'cases' },
      previous: focus('notice', notice.id, 'back'),
      filter: { type: 'filter_team', team: 'maintenance' },
      brief: { type: 'read_brief', text: 'Fictional briefing', itemKind: 'question', id: question.questionId },
    }
    if (actions[text]) return send(res, { kind: 'ui_action', transcript: text, action: actions[text], telemetry })
    return send(res, { kind: 'no_op', transcript: text, reason: 'unclear', message: 'Command received' })
  }
  return send(res, { error: { code: 'not_found' } }, 404)
}

const web = await createServer({
  configFile: new URL('../../web/vite.config.ts', import.meta.url).pathname,
  server: { host: '127.0.0.1', port: 0, strictPort: true },
  plugins: [{
    name: 'staff-shell-synthetic-api',
    configureServer(server) {
      server.middlewares.use((req, res, next) => void fixtureApi(req, res, next).catch(next))
    },
  }],
})
let browser
try {
  await web.listen()
  const { staffInbox, staffCaseHeating, staffKnowledge } = await web.ssrLoadModule('/src/fixtures/staff.ts')
  inbox = structuredClone(staffInbox)
  caseView = staffCaseHeating
  knowledge = staffKnowledge
  question = inbox.questions.find((item) => item.kind === 'approval' && item.proposal)
  ticket = inbox.tickets.find((item) => item.status !== 'closed')
  issue = inbox.issues.find((item) => item.status === 'open')
  notice = inbox.notices[0]
  rule = inbox.ruleProposals[0]
  assert.ok(question && ticket && issue && notice && rule)
  changeQuestion({ canRequestQuote: true })
  inbox.calls = [{ caseId: caseView.caseId, unitLabel: 'Fixture unit', buildingName: 'Fixture building',
    kind: 'browser', state: 'waiting', since: inbox.updatedAt, joinPath: `/staff/case/${caseView.caseId}#call` }]
  Object.assign(inbox.cases[0], { chat: { guestName: 'Fixture Resident', from: 'guest',
    preview: 'Synthetic resident message', at: inbox.updatedAt } })

  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  page.setDefaultTimeout(7_000)
  await page.addInitScript(() => {
    localStorage.setItem('arbio-lang', 'en')
    window.voiceTest = { played: 0, paused: 0, requested: 0, stopped: 0 }
    window.Audio = class {
      play() { window.voiceTest.played++; return Promise.resolve() }
      pause() { window.voiceTest.paused++ }
      removeAttribute() {}
    }
    for (const api of ['SpeechRecognition', 'webkitSpeechRecognition']) {
      Object.defineProperty(window, api, { get() { throw new Error('Browser speech recognition was accessed') } })
    }
    Object.defineProperty(window, 'speechSynthesis', { get() { throw new Error('Browser speech synthesis was accessed') } })
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: () => {
      window.voiceTest.requested++
      return new Promise((resolve) => {
        window.voiceTest.grant = () => resolve({ getTracks: () => [{ stop: () => window.voiceTest.stopped++ }] })
      })
    } })
    window.MediaRecorder = class {
      static isTypeSupported() { return true }
      mimeType = 'audio/webm'
      state = 'inactive'
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        queueMicrotask(() => {
          this.ondataavailable?.({ data: new Blob(['audio'], { type: 'audio/webm' }) })
          this.onstop?.()
        })
      }
    }
  })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const base = `http://127.0.0.1:${web.httpServer.address().port}`
  await page.goto(`${base}/staff`)
  const dock = page.getByTestId('staff-voice-dock')
  const command = async (text) => {
    await dock.getByRole('textbox', { name: 'Command', exact: true }).fill(text)
    await dock.getByRole('button', { name: 'Run', exact: true }).click()
    await dock.locator('.staff-voice-status-text').waitFor()
    await page.waitForFunction(() => !document.querySelector('.staff-voice-form button')?.disabled)
  }
  const highlighted = (kind, id) => page.locator(`[data-${kind}="${id}"][data-voice-focus="true"]`)
  const track = () => page.evaluate(() => ({ ...window.voiceTest, grant: undefined }))
  const expectPath = (path) => page.waitForURL((url) => url.pathname === path)
  const dialog = page.getByRole('alertdialog', { name: 'Review fixture action' })
  const mic = dock.getByRole('button', { name: 'Hold to talk' })
  const clickTab = (path) => page.locator(`.rail-nav a[href="${path}"]`).click()

  await dock.waitFor()
  await page.waitForFunction(() => document.querySelector('.staff-voice-mic:not(:disabled)'))
  await clickTab('/staff/calls')
  await page.getByRole('link', { name: 'Join now' }).waitFor()
  await dock.waitFor()
  await clickTab('/staff/chats')
  const chatSearch = page.getByRole('searchbox')
  await chatSearch.fill('fixture resident')
  await page.getByText('Synthetic resident message').waitFor()
  await chatSearch.fill('unmatched fixture')
  await page.getByText('Synthetic resident message').waitFor({ state: 'hidden' })
  await dock.waitFor()
  await clickTab('/staff')
  assert.equal(openedStreams, 1)
  const initialQuestion = await page.locator('[data-question][aria-current="true"]').getAttribute('data-question')
  await command('inspect')
  assert.deepEqual(commands.at(-1).uiContext.focused, { kind: 'question', id: initialQuestion })
  const manualQuestion = inbox.questions.find((item) => item.questionId !== initialQuestion)
  await page.locator(`[data-question="${manualQuestion.questionId}"]`).click()
  await command('inspect')
  assert.deepEqual(commands.at(-1).uiContext.focused, { kind: 'question', id: manualQuestion.questionId })
  assert.equal(commands.at(-1).uiContext.recentItemKeys.at(-1), 'q:' + manualQuestion.questionId)
  await page.evaluate(() => document.activeElement?.blur())
  await page.keyboard.press('Space')
  assert.equal((await track()).requested, 0)
  await command('ticket')
  await expectPath('/staff/tickets')
  await page.waitForURL((url) => url.searchParams.get('ticket') === ticket.ticketId)
  const ticketDrawer = page.getByRole('dialog')
  await ticketDrawer.getByRole('heading', { name: ticket.title, exact: true }).waitFor()
  await ticketDrawer.getByRole('button', { name: 'Dismiss' }).click()
  await ticketDrawer.waitFor({ state: 'hidden' })
  await page.waitForURL((url) => !url.searchParams.has('ticket'))
  await command('cases')
  await page.getByRole('button', { name: /^Cases /, pressed: true }).waitFor()
  await command('inspect')
  assert.equal(commands.at(-1).uiContext.activeTab, 'cases')
  await command('question')
  await expectPath('/staff')
  await highlighted('question', question.questionId).waitFor()
  assert.equal(await page.locator(`[data-question="${question.questionId}"]`).getAttribute('aria-current'), 'true')

  await command('stage')
  await dialog.waitFor()
  await page.evaluate(() => document.activeElement?.blur())
  await page.keyboard.press('j')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  assert.equal(await page.locator('.restate').count(), 0)
  assert.equal(await page.locator(`[data-question="${question.questionId}"]`).getAttribute('aria-current'), 'true')
  assert.deepEqual(answers, [])
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await dialog.waitFor({ state: 'detached' })

  const dictate = page.getByRole('button', { name: 'Dictate answer' })
  await dictate.focus()
  await page.keyboard.press('Space')
  await page.evaluate(() => window.voiceTest.grant())
  await page.getByText('Tap again to review the transcript', { exact: true }).waitFor()
  await page.waitForTimeout(650)
  await page.keyboard.press('Space')
  const transcript = page.getByRole('textbox', { name: 'Transcript' })
  await transcript.waitFor()
  assert.equal(await transcript.inputValue(), 'Original dictation')
  assert.deepEqual(answers, [])
  assert.deepEqual(interpretations, [])
  await transcript.fill('Edited dictation')
  await page.getByRole('button', { name: 'Review answer' }).click()
  await page.locator('.restate').getByText(/Edited dictation/).waitFor()
  assert.deepEqual(interpretations, [{ text: 'Edited dictation' }])
  assert.equal(dictations, 1)
  assert.deepEqual(answers, [])
  await page.getByRole('button', { name: /^Edit transcript/ }).click()
  assert.equal(await transcript.inputValue(), 'Edited dictation')
  await page.getByRole('button', { name: /^Cancel/ }).click()
  await page.evaluate(() => { window.voiceTest.requested = 0; window.voiceTest.stopped = 0 })

  // A held Enter must not activate approval and confirmation after opening a proposal.
  await page.getByRole('button', { name: /^Review proposal/ }).scrollIntoViewIfNeeded()
  await page.evaluate(() => document.activeElement?.blur())
  await page.keyboard.down('Enter')
  await page.locator('.restate').waitFor()
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  assert.deepEqual(answers, [])

  // The proposal does not select a financial decision. Requesting a quote leaves the question open.
  assert.equal(await page.getByRole('radio', { checked: true, name: /approve/i }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Confirm', exact: false }).isDisabled(), true)
  await page.getByRole('button', { name: /^Back/ }).click()
  await page.getByRole('button', { name: 'Request quote and availability' }).click()
  await page.getByText(/Waiting for a quote and availability/).waitFor()
  assert.equal(quoteRequests, 1)
  assert.deepEqual(answers, [])
  assert.equal(await page.getByRole('button', { name: 'Use proposal' }).count(), 0)

  changeQuestion({ canRequestQuote: true, awaitingOffer: false, quoteOptions: [] })
  for (const stream of streams) stream.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
  await page.getByText('A confirmed time window is still pending.').waitFor()
  await page.getByRole('button', { name: 'Request quote and availability' }).click()
  await page.getByText(/Waiting for a quote and availability/).waitFor()
  assert.equal(quoteRequests, 2)
  assert.deepEqual(answers, [])

  changeQuestion({ awaitingOffer: false, quoteOptions: [quote] })
  for (const stream of streams) stream.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
  await page.getByRole('button', { name: /Fixture partner quote/ }).click()
  const quoteConfirm = page.locator('.restate').getByRole('button', { name: /^Confirm/ })
  changeQuestion({ quoteOptions: [{ ...quote, cost: { ...quote.cost, amountMinor: 6700 } }] })
  for (const stream of streams) stream.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
  await quoteConfirm.waitFor({ state: 'detached' })
  await page.getByText('The quote has changed. Review its current details.', { exact: true }).waitFor()
  changeQuestion({ quoteOptions: undefined })
  for (const stream of streams) stream.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
  await quoteConfirm.waitFor({ state: 'detached' })
  assert.deepEqual(answers, [])
  changeQuestion({ quoteOptions: [quote] })
  for (const stream of streams) stream.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
  await page.getByRole('button', { name: /Fixture partner quote/ }).click()
  await quoteConfirm.click()
  await page.locator('.restate').waitFor({ state: 'detached' })
  assert.deepEqual(answers.map(({ answerText, amount, store, decision }) => ({ answerText, amount, store, decision })), [
    { answerText: quote.label, amount: quote.cost, store: { as: 'none', scope }, decision: 'approve' },
  ])

  const immediate = 'Now with the EUR 180 call-out fee'
  const regular = 'Next regular appointment at normal rate'
  const callOut = {
    afterHoursCallOut: true, canRequestQuote: false, awaitingOffer: false, quoteOptions: undefined,
    options: [immediate, regular], amount: { amountMinor: 18000, currency: 'EUR' },
    proposal: { answer: immediate, basis: 'Fixture answer' },
  }
  const restatement = page.locator('.restate')
  const chooseCallOut = async (option) => {
    changeQuestion(callOut)
    for (const stream of streams) stream.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
    await page.locator(`[data-question="${question.questionId}"]`).waitFor()
    await command('question')
    await page.getByRole('button', { name: option, exact: true }).click()
    await restatement.waitFor()
  }
  await chooseCallOut(regular)
  assert.equal(await page.locator('.detail__amount').count(), 0)
  await restatement.getByRole('button', { name: /^Confirm/ }).click()
  await restatement.waitFor({ state: 'detached' })
  assert.equal(answers.at(-1).answerText, regular)
  assert.equal(answers.at(-1).decision, 'approve')
  assert.equal(answers.at(-1).amount, undefined)
  await chooseCallOut(immediate)
  assert.match(await page.locator('.detail__amount').innerText(), /180/)
  await restatement.getByRole('button', { name: /^Confirm/ }).click()
  await restatement.waitFor({ state: 'detached' })
  assert.equal(answers.at(-1).answerText, immediate)
  assert.equal(answers.at(-1).decision, 'approve')
  assert.deepEqual(answers.at(-1).amount, callOut.amount)

  changeQuestion({ ...callOut, afterHoursCallOut: undefined, canRequestQuote: true, awaitingOffer: true })
  for (const stream of streams) stream.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
  await page.locator(`[data-question="${question.questionId}"]`).waitFor()
  await command('question')
  await page.getByText('A quote is still needed. You can ask the partner again.').waitFor()
  assert.equal(await page.getByRole('button', { name: 'Request quote and availability' }).isEnabled(), true)
  await page.getByRole('button', { name: 'Decline this request' }).click()
  await restatement.getByText('Only this case', { exact: true }).waitFor()
  await restatement.getByRole('button', { name: /^Confirm/ }).click()
  await restatement.waitFor({ state: 'detached' })
  assert.deepEqual(answers.at(-1), {
    via: 'tap', answerText: 'Decline this request', understoodAs: 'Decline this request',
    decision: 'reject', store: { as: 'none', scope },
  })

  changeQuestion({ canRequestQuote: false, awaitingOffer: false, quoteOptions: [quote] })
  for (const stream of streams) stream.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
  await page.locator(`[data-question="${question.questionId}"]`).waitFor()
  await command('question')
  await page.getByRole('heading', { name: 'Quotes received' }).waitFor()
  await page.getByRole('button', { name: 'Decline this request' }).click()
  await restatement.getByRole('button', { name: /^Confirm/ }).click()
  await restatement.waitFor({ state: 'detached' })
  assert.equal(answers.at(-1).decision, 'reject')

  const phoneOffer = 'Ich hole telefonisch ein aktuelles Angebot ein'
  const otherFirm = 'Ich beauftrage einen anderen Betrieb'
  changeQuestion({ amount: undefined, quoteOptions: [], options: [phoneOffer, otherFirm] })
  for (const stream of streams) stream.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
  await page.locator(`[data-question="${question.questionId}"]`).waitFor()
  await command('question')
  await page.getByRole('button', { name: otherFirm, exact: true }).waitFor()
  await page.getByRole('button', { name: phoneOffer, exact: true }).click()
  await restatement.getByRole('button', { name: /^Confirm/ }).click()
  await restatement.waitFor({ state: 'detached' })
  assert.deepEqual(answers.at(-1), {
    via: 'tap', answerText: phoneOffer, understoodAs: phoneOffer,
    store: { as: 'none', scope },
  })

  refreshQuoteAt = Date.now() + 2_000
  changeQuestion({
    canRequestQuote: false,
    quoteOptions: [{ ...quote, window: {
      from: new Date(refreshQuoteAt).toISOString(), to: new Date(refreshQuoteAt + 60_000).toISOString(),
    } }],
  })
  for (const stream of streams) stream.write(`event: inbox\ndata: ${JSON.stringify(inbox)}\n\n`)
  await page.locator(`[data-question="${question.questionId}"]`).waitFor()
  await command('question')
  await page.getByRole('button', { name: /Fixture partner quote/ }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Request quote and availability' }).count(), 0)
  // The server adds retry eligibility on the normal inbox poll, with no new SSE event.
  await page.getByText('The offered time slots have expired.', { exact: true }).waitFor({ timeout: 12_000 })
  assert.equal(await page.getByRole('button', { name: /Fixture partner quote/ }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Request quote and availability' }).isEnabled(), true)
  assert.equal(answers.at(-1).amount, undefined)
  assert.deepEqual(answers.at(-1).store, { as: 'none', scope })

  await command('filter')
  assert.equal(await page.getByRole('combobox', { name: 'Filter by team' }).inputValue(), 'maintenance')
  await command('inspect')
  assert.equal(commands.at(-1).uiContext.teamFilter, 'maintenance')
  assert.deepEqual(commands.at(-1).uiContext.visibleIds.questions, [])
  await command('issue')
  await highlighted('issue', issue.issueKey).waitFor()
  await command('notice')
  await highlighted('notice', notice.id).waitFor()
  await command('rule')
  await expectPath('/staff/knowledge')
  await highlighted('rule', rule.ruleProposalId).waitFor()
  await command('previous')
  await expectPath('/staff')
  await highlighted('notice', notice.id).waitFor()
  await command('inspect')
  assert.equal(commands.at(-1).uiContext.activeTab, 'notices')
  assert.equal(commands.at(-1).uiContext.recentItemKeys.at(-1), `n:${notice.id}`)
  assert.equal(commands.at(-1).uiContext.recentItemKeys.includes(`r:${rule.ruleProposalId}`), false)

  await command('brief')
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor()
  await clickTab('/staff/tickets')
  await expectPath('/staff/tickets')
  assert.deepEqual(await track(), { played: 1, paused: 0, requested: 0, stopped: 0, grant: undefined })

  // A release before microphone permission resolves disposes the late track and sends nothing.
  await mic.focus()
  await page.keyboard.down('Space')
  await page.keyboard.up('Space')
  await page.evaluate(() => window.voiceTest.grant())
  await page.waitForFunction(() => window.voiceTest.stopped === 1)
  assert.equal(uploads, 0)

  // Repeated keydown while holding Space starts one capture. Upload happens on release.
  await mic.focus()
  await page.keyboard.down('Space')
  await page.keyboard.down('Space')
  await page.evaluate(() => window.voiceTest.grant())
  await page.getByRole('button', { name: 'Listening…' }).waitFor()
  await page.keyboard.up('Space')
  await page.getByText('Captured', { exact: true }).waitFor()
  assert.equal(uploads, 1)
  assert.equal((await track()).requested, 2)

  await dock.getByRole('checkbox', { name: 'Read confirmations' }).check()
  await command('stage secure')
  const securePendingId = `stage-${stage}`
  await dialog.waitFor()
  await dock.getByRole('button', { name: 'Stop', exact: true }).waitFor()
  assert.match(await dialog.innerText(), /2 cases.*Approval total.*130.*Save as a precedent · Fixture building/s)
  await clickTab('/staff/knowledge')
  await expectPath('/staff/knowledge')
  assert.equal(await dialog.count(), 1)
  assert.equal((await track()).paused, 1)
  await clickTab('/staff/crew')
  await expectPath('/staff/crew')
  await page.getByRole('heading', { name: 'Partnerzugang' }).waitFor()
  assert.equal(await dialog.count(), 1)
  await clickTab('/staff/knowledge')
  await expectPath('/staff/knowledge')
  await command('case')
  assert.equal(new URL(page.url()).pathname, '/staff/knowledge')
  assert.equal(commands.at(-1).uiContext.pendingActionId, securePendingId)
  const code = dialog.getByLabel('Authenticator code', { exact: true })
  await code.fill('111111')
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await dock.getByText('Invalid code', { exact: true }).waitFor()
  assert.equal(await code.inputValue(), '')
  await code.fill('654321')
  const knowledgeRefresh = page.waitForResponse((response) => response.url().endsWith('/api/staff/knowledge'))
  const inboxRefresh = page.waitForResponse((response) => response.url().endsWith('/api/staff/inbox'))
  const previousKnowledgeReads = knowledgeReads
  const previousInboxReads = inboxReads
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
  await Promise.all([knowledgeRefresh, inboxRefresh])
  assert.ok(knowledgeReads > previousKnowledgeReads)
  assert.ok(inboxReads > previousInboxReads)

  await command('case')
  await expectPath(`/staff/case/${caseView.caseId}`)
  await command('stage')
  assert.equal(commands.at(-1).uiContext.teamFilter, 'all')
  const beforeCaseRefresh = caseReads
  const caseRefresh = page.waitForResponse((response) => response.url().endsWith(`/api/staff/cases/${caseView.caseId}`))
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await caseRefresh
  assert.ok(caseReads > beforeCaseRefresh)
  await clickTab('/staff/tickets')
  await expectPath('/staff/tickets')
  await command('inspect')
  assert.equal(commands.at(-1).uiContext.activeTab, 'tickets')
  await command('case')
  await expectPath(`/staff/case/${caseView.caseId}`)
  await command('stage')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).press('Enter')
  await dialog.waitFor({ state: 'detached' })
  assert.equal(confirms.at(-1).decision, 'cancel')
  await command('stage expiring')
  const confirmationsBeforeExpiry = confirms.length
  await code.fill('444444')
  await dialog.waitFor({ state: 'detached' })
  assert.equal(confirms.length, confirmationsBeforeExpiry)
  await command('stage secure')
  assert.equal(await code.inputValue(), '')
  await code.fill('222222')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
  await command('stage secure')
  assert.equal(await code.inputValue(), '')

  await command('stage')
  const meAfterVoice403 = page.waitForResponse((response) => response.url().endsWith('/api/staff/me'))
  await dock.getByRole('textbox', { name: 'Command', exact: true }).fill('deny voice only')
  await dock.getByRole('button', { name: 'Run', exact: true }).click()
  assert.equal((await meAfterVoice403).status(), 200)
  await dialog.waitFor({ state: 'detached' })
  await dock.waitFor()
  assert.equal(openedStreams, 1)
  assert.equal(streams.size, 1)
  await command('stage')
  await dock.getByRole('textbox', { name: 'Command', exact: true }).fill('deny')
  await dock.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor()
  await dock.waitFor({ state: 'detached' })
  assert.equal(await dialog.count(), 0)
  for (const stream of streams) await once(stream, 'close')

  await page.locator('input[type=password]').fill('fixture code')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await dock.waitFor()
  await command('inspect')
  assert.equal(commands.at(-1).uiContext.pendingActionId, undefined)
  assert.equal(commands.at(-1).uiContext.teamFilter, 'all')
  assert.equal(commands.at(-1).uiContext.recentItemKeys.length, 1)
  await mic.focus()
  await page.keyboard.down('Space')
  const priorStoppedTracks = (await track()).stopped
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await dock.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor()

  await page.evaluate(() => window.voiceTest.grant())
  await page.waitForFunction((previous) => window.voiceTest.stopped > previous, priorStoppedTracks)
  await page.keyboard.up('Space')
  assert.equal(uploads, 1)

  for (const liveSession of [false, true]) {
    signedIn = liveSession
    const requestsBeforeFixture = staffEndpointRequests
    await page.goto(`${base}/demo/staff?demo=staff-inbox-evening`)
    await page.locator('.qcard').first().waitFor()
    assert.equal(await dock.count(), 0)
    await page.locator('.rail-nav a[href="/demo/staff/tickets?demo=staff-tickets"]').click()
    await expectPath('/demo/staff/tickets')
    await page.getByRole('heading', { name: 'Next action' }).waitFor()
    assert.equal(await dock.count(), 0)
    for (const [example, name] of [
      ['/demo/staff/knowledge?demo=staff-knowledge', /^Knowledge/],
      ['/demo/staff/analytics?demo=staff-analytics', /^Reports/],
      ['/demo/staff/case/cas-heat-31?demo=staff-case-heating', /Heating/i],
    ]) {
      await page.goto(base + example)
      await page.getByRole('heading', { level: 1, name }).waitFor()
      assert.equal(await dock.count(), 0)
    }
    await page.goto(`${base}/demo/staff/crew?demo=staff-inbox`)
    await expectPath('/demo')
    assert.equal(await dock.count(), 0)
    assert.equal(staffEndpointRequests, requestsBeforeFixture)
    assert.equal(openedStreams, 2)
  }
  signedIn = false

  // Only the example route can render a fixture, including when the corresponding live path is signed out.
  const checksBeforeLeavingFixture = capabilityChecks
  await page.goto(`${base}/staff?demo=staff-inbox-evening`)
  await page.waitForURL((url) => !url.searchParams.has('demo'))
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor()
  assert.equal(capabilityChecks, checksBeforeLeavingFixture)
  assert.equal(await dock.count(), 0)

  commandsAvailable = false
  signedIn = true
  const disabled = page.waitForResponse((response) => response.url().endsWith('/api/staff/voice-nav/capabilities'))
  await page.goto(`${base}/staff`)
  await disabled
  await page.locator('.rail-nav').waitFor()
  assert.equal(await dock.count(), 0)
  assert.deepEqual(errors, [])
  console.log('Staff shell browser integration passed')
} finally {
  await browser?.close()
  for (const stream of streams) stream.end()
  await web.close()
}

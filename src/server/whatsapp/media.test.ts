import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { CLEAN_TINY_JPEG } from '@adapters/gemini/media-samples'
import { isoTime, type CoreModules } from '@core/contracts'
import { reconcilerApi } from '@core/reconciler'
import { createEngineWithIo } from '../engine/engine'
import { createEngineIo } from '../engine/io'
import { fakeCore, someReservation, testDeps } from '../engine/test-support'
import { createSqliteEventStore } from '../store'
import { createWhatsAppMedia, type WhatsAppMediaMessage } from './media'
import type { WhatsAppConfig } from './provider'

const cfg: WhatsAppConfig = {
  applicationId: '',
  privateKeyPath: '',
  sandbox: true,
  whatsappNumber: '491555550193',
}
const url = 'https://api-eu.nexmo.com/v3/media/' + randomUUID()
const paired = () => true
function inbound(type: 'image' | 'video' | 'audio' = 'image', source = url): WhatsAppMediaMessage {
  return { message_uuid: randomUUID(), message_type: type, [type]: { url: source } }
}
function image() {
  return new Response(Buffer.from(CLEAN_TINY_JPEG), { headers: { 'content-type': 'image/jpeg' } })
}

async function fixture({ limit, core }: { limit?: number; core?: CoreModules } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-wa-media-'))
  const { deps } = testDeps({ core })
  if (limit)
    deps.policyRules = { ...deps.policyRules, media: { ...deps.policyRules.media, maxUploadBytes: limit } }
  function start() {
    deps.store = createSqliteEventStore({ path: join(dir, 'ledger.sqlite'), ids: deps.ids })
    return createEngineWithIo(deps, createEngineIo(deps))
  }
  let engine = start()
  onTestFinished(async () => {
    await engine.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  await engine.start()
  const caseId = await engine.openCase({ channel: 'whatsapp', reservationId: someReservation(deps).id })
  function service(request: typeof fetch, config = cfg) {
    return createWhatsAppMedia(
      { ...deps, engine, uploadValidator: deps.security.uploadValidator },
      config,
      request,
    )
  }
  return {
    caseId,
    deps,
    dir,
    engine: () => engine,
    service,
    async restart() {
      await engine.stop()
      engine = start()
      await engine.start()
    },
  }
}

it('writes exactly one scoped photo and analysis for concurrent duplicate callbacks, then replays the receipt from disk without downloading', async () => {
  const f = await fixture()
  const request = vi.fn(async () => image())
  const message = inbound()
  const attach = f.service(request)
  const results = await Promise.all([attach(f.caseId, message, paired), attach(f.caseId, message, paired)])
  expect(results[0]).toMatchObject({ status: 'attached' })
  expect(results[1]).toEqual(results[0])
  const saved = f.engine().world().cases[f.caseId].media
  expect(saved).toHaveLength(1)
  expect(saved[0]).toMatchObject({ kind: 'photo', capturedLive: false })
  expect((await f.deps.media.read(saved[0].mediaId))?.length).toBeGreaterThan(0)
  expect(
    f
      .engine()
      .eventsOfCase(f.caseId)
      .filter((e) => e.payload.type === 'media.analyzed'),
  ).toHaveLength(1)
  const before = request.mock.calls.length
  await f.restart()
  expect(await f.service(request)(f.caseId, message, paired)).toEqual(results[0])
  expect(await f.service(request)(f.caseId, message, () => false)).toEqual({ status: 'rejected' })
  expect(request).toHaveBeenCalledTimes(before)
  expect(JSON.stringify(f.engine().eventsOfCase(f.caseId))).not.toContain(message.message_uuid)
})

it('keeps the WhatsApp photo and its hygiene finding on the cleaning ticket after the guest confirms the plan', async () => {
  const f = await fixture({ core: fakeCore({ reconcile: reconcilerApi.reconcile }) })
  const { caseId, deps } = f
  const engine = f.engine()
  const guest = { kind: 'guest' as const, reservationId: engine.world().cases[caseId].reservationId }
  const agent = { kind: 'agent' as const, component: 'perception' as const }
  const spot = 'Haare im Waschbecken'
  vi.spyOn(deps.models.perception, 'analyzeMedia').mockImplementation(async ({ submitted }) => ({
    verdict: 'significant', sameRoom: null, openPoints: [], facts: [], suspectedManipulation: false,
    findings: [{ label: spot, severity: 'hygiene', mediaId: submitted[0].mediaId, alsoInReference: null }],
  }))
  await engine.submit([
    { actor: agent, payload: { type: 'case.classified', caseId, playbookId: 'cleanliness', category: 'cleanliness', confidence: 1, model: deps.models.perception.ref } },
    { actor: guest, payload: { type: 'facts.asserted', caseId, source: 'guest_answer', assertions: [
      { key: 'cleanliness.issue', value: 'bathroom_dirty', provenance: 'guest_confirmed', at: isoTime(deps.clock.now()) },
    ] } },
  ])

  const photo = await f.service(async () => image())(caseId, inbound('image'), paired)
  expect(photo.status).toBe('attached')
  if (photo.status !== 'attached') throw Error('Expected a stored WhatsApp photo')
  expect(engine.world().cases[caseId].media).toMatchObject([{ mediaId: photo.mediaId, kind: 'photo' }])
  expect(Object.values(engine.world().tickets)).toHaveLength(0)

  const planId = deps.ids.next('plan')
  const rule = 'cleaning_partner_decides'
  await engine.submit([
    { actor: agent, payload: {
      type: 'plan.proposed', caseId, planId, version: 1, understanding: [spot], asks: [],
      steps: [{ id: 'ask-cleaners', kind: 'follow_up', workRuleId: rule, label: 'Reinigung anfragen' }],
      basedOnFacts: ['cleanliness.issue'], findingMediaIds: [photo.mediaId],
    } },
    { actor: guest, payload: { type: 'plan.confirmed', caseId, planId, version: 1, answers: {} } },
  ])
  const cleaningJobs = Object.values(engine.world().tickets).filter(job => job.team === 'cleaning')
  expect(cleaningJobs).toMatchObject([{
    caseIds: [caseId], derivedFrom: { workRuleId: rule },
    brief: { evidence: [{ mediaId: photo.mediaId, label: spot }] },
  }])
})

it('bounds downloads before and during streaming, sniffs actual media, and distinguishes a retry from a rejected file', async () => {
  const f = await fixture({ limit: 1024 })
  let cancelled = false
  const chunks = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(768))
    },
    cancel() {
      cancelled = true
    },
  })
  const request = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(Error('temporary network issue'))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 410 }))
    .mockResolvedValueOnce(new Response(null, { headers: { 'content-length': '1025' } }))
    .mockResolvedValueOnce(new Response(chunks))
    .mockResolvedValueOnce(new Response('not an image', { headers: { 'content-type': 'image/jpeg' } }))
    .mockResolvedValueOnce(new Response(CLEAN_TINY_JPEG, { headers: { 'content-type': 'video/mp4' } }))
    .mockResolvedValueOnce(image())
  const message = inbound()
  const attach = f.service(request)
  for (const status of [
    'retry',
    'retry',
    'rejected',
    'rejected',
    'rejected',
    'rejected',
    'rejected',
    'attached',
  ]) {
    expect(await attach(f.caseId, message, paired)).toMatchObject({ status })
  }
  expect(cancelled).toBe(true)
  expect(f.engine().world().cases[f.caseId].media).toHaveLength(1)
})

it('sends an application JWT only to approved HTTPS regional media paths and checks every redirect and binding change', async () => {
  const f = await fixture()
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  })
  const local = { ...cfg, applicationId: randomUUID(), privateKeyPath: join(f.dir, 'test.pem') }
  writeFileSync(local.privateKeyPath, key)
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'https://localhost/internal' } }),
    )
    .mockResolvedValueOnce(
      new Response(null, { status: 307, headers: { location: url.replace('api-eu', 'api-us') } }),
    )
    .mockResolvedValueOnce(image())
  const att = f.service(request, local)
  for (const target of [
    'http://api-us.nexmo.com/v3/media/' + randomUUID(),
    url.replace('api-eu.nexmo.com', 'api-eu.nexmo.com.evil.invalid'),
    url.replace('api-eu', 'unused@api-eu'),
    url + '?token=x',
    url + '#extra',
    url.replace('/v3/media/', '/v1/messages/'),
    url.replace('.com/', '.com:444/'),
  ]) {
    expect(await att(f.caseId, inbound('image', target), paired)).toEqual({ status: 'rejected' })
  }
  expect(request).not.toHaveBeenCalled()
  const msg = inbound()
  expect(await att(f.caseId, msg, paired)).toEqual({ status: 'rejected' })
  expect(request).toHaveBeenCalledTimes(1)
  expect(await att(f.caseId, msg, paired)).toMatchObject({ status: 'attached' })
  const verifiedHeader = new Headers(request.mock.calls[1][1]?.headers).get('authorization')!
  expect(JSON.parse(Buffer.from(verifiedHeader.split('.')[1], 'base64url').toString())).toMatchObject({
    application_id: local.applicationId,
  })
  expect(request.mock.calls.every(([, o]) => o?.redirect === 'manual')).toBe(true)
  let linked = true
  request.mockImplementationOnce(async () => {
    linked = false
    return image()
  })
  expect(await att(f.caseId, inbound(), () => linked)).toEqual({ status: 'rejected' })
  expect(f.engine().world().cases[f.caseId].media).toHaveLength(1)
})

it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0)(
  'stores genuine WhatsApp-style Opus and MP4 media and links the resulting voice transcript to its attachment',
  async () => {
    const f = await fixture()
    function render(name: string, args: string[]) {
      const target = join(f.dir, name)
      execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...args, target])
      return readFileSync(target)
    }
    const ogg = render('voice.ogg', ['-f', 'lavfi', '-i', 'sine=f=440:d=0.4', '-c:a', 'libopus'])
    const mp4 = render('clip.mp4', ['-f', 'lavfi', '-i', 'color=c=blue:s=32x32:d=0.4', '-c:v', 'mpeg4'])
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(ogg, { headers: { 'content-type': 'audio/ogg; codecs=opus' } }))
      .mockResolvedValueOnce(new Response(mp4, { headers: { 'content-type': 'video/mp4' } }))
    const att = f.service(request)
    const voice = await att(f.caseId, inbound('audio'), paired)
    expect(voice.status).toBe('attached')
    expect(await att(f.caseId, inbound('video'), paired)).toMatchObject({ status: 'attached' })
    expect(
      f
        .engine()
        .world()
        .cases[f.caseId].media.map((m) => m.kind),
    ).toEqual(['audio', 'video'])
    const messages = f
      .engine()
      .eventsOfCase(f.caseId)
      .map((e) => e.payload)
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'guest.message_received',
        via: 'voice',
        mediaIds: [voice.status === 'attached' && voice.mediaId],
      }),
    )
  },
)

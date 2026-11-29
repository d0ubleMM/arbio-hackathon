import { expect, test, vi } from 'vitest'
import { encodeWav } from '@adapters/gradium/audio'
import { localVoiceEmotion } from '@adapters/voice-emotion'
import { heldOutDfa, heldOutGerman, publicEvaluationAudio, publicGermanEvaluationAudio } from '@adapters/voice-emotion/test-support'
import type { StaffId, VoiceEmotionRecognizer } from '@core/contracts'
import { asId } from '@core/contracts'
import { decisionApi } from '@core/decision'
import { createEngineWithIo } from '../engine'
import { createEngineIoWith } from './index'
import { createHarness, S01 } from './test-support'

async function upload(wave: Uint8Array, voiceEmotion: VoiceEmotionRecognizer, transcript?: string,
  { repeatAfterTakeover = false, language = 'en' } = {}) {
  const h = createHarness()
  h.deps.core.decision = { ...h.deps.core.decision, react: decisionApi.react }
  const networkSpeech = vi.fn(async () => { throw Error('Guest audio must never reach remote STT') })
  h.deps.models.speechToText = { ...h.deps.models.speechToText, transcribe: networkSpeech }
  h.deps.models.voiceEmotion = voiceEmotion
  h.deps.models.localSpeechToText = transcript === undefined ? undefined : {
    ...h.deps.models.speechToText,
    transcribe: async () => ({ text: transcript, language: 'en', confidence: 1 }),
  }
  const engine = createEngineWithIo(h.deps, createEngineIoWith(h.deps, {
    // The held-out path uses the production decoder before the trained model.
    ...(voiceEmotion === localVoiceEmotion ? {} : { mediaTools: h.tools }),
  }))
  await engine.start()
  try {
    const caseId = await engine.openCase({ reservationId: S01.reservationId, channel: 'web', language })
    const send = () => engine.ingestGuestMedia({ caseId, bytes: wave, kind: 'audio', declaredMime: 'audio/wav', capturedLive: true })
    expect(await send()).toMatchObject({ ok: true })
    if (repeatAfterTakeover) {
      expect(await send()).toMatchObject({ ok: true })
      const staffId = asId<StaffId>('voice-fixture-staff')
      await engine.submit([{ actor: { kind: 'staff', staffId }, payload: { type: 'case.taken_over', caseId, staffId } }])
      expect(await send()).toMatchObject({ ok: true })
      expect(engine.world().cases[caseId].owner).toMatchObject({ kind: 'staff', staffId })
    }
    expect(networkSpeech).not.toHaveBeenCalled()
    return { ledger: engine.eventsOfCase(caseId), tone: engine.world().cases[caseId].tone }
  } finally {
    await engine.stop()
  }
}

test('guest audio survives unavailable local STT and leads to one acoustic handover', async () => {
  const wave = encodeWav(new Uint8Array(32_000), 16_000)
  const voiceEmotion = { label: 'upset', confidence: 0.93, model: 'fixture' } as const
  const recognize = vi.fn(() => voiceEmotion)
  const { ledger, tone } = await upload(wave, { recognize })
  expect(recognize).toHaveBeenCalledExactlyOnceWith(wave, 'en')
  expect(ledger.filter(e => e.payload.type === 'guest.message_received')).toMatchObject([{
    actor: { kind: 'guest', reservationId: S01.reservationId }, payload: { type: 'guest.message_received', text: '', voiceEmotion, via: 'voice' },
  }])
  expect(ledger.filter(e => e.payload.type === 'case.handed_over')).toMatchObject([{ payload: { reason: 'guest_distress' } }])
  expect(ledger.filter(e => e.payload.type === 'signal.raised')).toMatchObject([{ payload: { signal: 'negative_tone' } }])
  expect(tone).toBe('distressed')
})

test.skipIf(!publicEvaluationAudio)('guest voice-note handover follows real acoustics even when the words are neutral', async () => {
  const text = 'I see the display.'
  const { ledger: angry, tone } = await upload(heldOutDfa('ANG'), localVoiceEmotion, text)
  const { ledger: neutral } = await upload(heldOutDfa('NEU'), localVoiceEmotion, text)
  expect(angry.find(e => e.payload.type === 'guest.message_received')?.payload).toMatchObject({ text, voiceEmotion: { label: 'upset' } })
  expect(angry.filter(e => e.payload.type === 'case.handed_over')).toMatchObject([{ payload: { reason: 'guest_distress' } }])
  expect(angry.filter(e => e.payload.type === 'signal.raised')).toMatchObject([{ payload: { signal: 'negative_tone' } }])
  expect(tone).toBe('distressed')
  expect(neutral.find(e => e.payload.type === 'guest.message_received')?.payload).toMatchObject({ text })
  expect(neutral.filter(e => e.payload.type === 'case.handed_over' && e.payload.reason === 'guest_distress')).toHaveLength(0)
})

test('an explicit human request and acoustic distress share one handover, even when more notes arrive', async () => {
  const wave = encodeWav(new Uint8Array(32_000), 16_000)
  const { ledger } = await upload(wave, { recognize: () => ({ label: 'upset', confidence: 0.93, model: 'fixture' }) },
    'I want to speak to a person.', { repeatAfterTakeover: true })
  expect(ledger.filter(e => e.payload.type === 'guest.message_received')).toHaveLength(3)
  expect(ledger.filter(e => e.payload.type === 'case.handed_over')).toMatchObject([{ payload: { reason: 'guest_requested' } }])
  expect(ledger.filter(e => e.payload.type === 'signal.raised')).toMatchObject([{ payload: { signal: 'negative_tone' } }])
})

test('a weak acoustic label does not stand in for a missing transcript', async () => {
  const wave = encodeWav(new Uint8Array(32_000), 16_000)
  const { ledger } = await upload(wave, { recognize: () => ({ label: 'upset', confidence: 0.7, model: 'fixture' }) })
  expect(ledger.filter(e => e.payload.type === 'guest.message_received' || e.payload.type === 'case.handed_over')).toEqual([])
})

test('a native note remains playable when a successful transcript contains no speech', async () => {
  const wave = encodeWav(new Uint8Array(32_000), 16_000)
  const recognize = vi.fn(() => ({ label: 'upset', confidence: 0.99, model: 'fixture' } as const))
  const { ledger } = await upload(wave, { recognize }, '[BLANK_AUDIO]')
  expect(ledger.some(e => e.payload.type === 'guest.media_received')).toBe(true)
  expect(ledger.filter(e => e.payload.type === 'guest.message_received' || e.payload.type === 'case.handed_over')).toEqual([])
  expect(recognize).not.toHaveBeenCalled()
})

test('the first upset note still classifies the incident and retains facts for service recovery', async () => {
  const wave = encodeWav(new Uint8Array(32_000), 16_000)
  const { ledger, tone } = await upload(wave, { recognize: () => ({ label: 'upset', confidence: 0.93, model: 'fixture' }) },
    'The wifi is down and I have an important call at 11.')
  expect(ledger.find(e => e.payload.type === 'case.classified')?.payload).toMatchObject({ category: 'wifi' })
  expect(ledger.find(e => e.payload.type === 'facts.asserted')?.payload).toMatchObject({
    tone: 'distressed', acousticTone: true,
    assertions: expect.arrayContaining([expect.objectContaining({ key: 'wifi.status', value: 'no_internet' })]),
  })
  expect(ledger.filter(e => e.payload.type === 'case.handed_over')).toMatchObject([{ payload: { reason: 'guest_distress' } }])
  expect(ledger.filter(e => e.payload.type === 'question.asked' && e.payload.bundleKey.startsWith('service/make-right/'))).toHaveLength(1)
  expect(tone).toBe('distressed')
})

test.each(['Please call me back tomorrow.', "Please don't call me.", 'No thanks.'])(
  'a distressed voice note respects the guest contact preference in %s', async text => {
    const wave = encodeWav(new Uint8Array(32_000), 16_000)
    const { ledger } = await upload(wave, { recognize: () => ({ label: 'upset', confidence: 0.93, model: 'fixture' }) }, text)
    expect(ledger.filter(e => e.payload.type === 'question.asked' && e.payload.bundleKey.startsWith('service/make-right/'))).toHaveLength(0)
  },
)

test.skipIf(!publicGermanEvaluationAudio)('the engine preserves the German acoustic indication and German incident transcript', async () => {
  const { ledger, tone } = await upload(heldOutGerman('anger'), localVoiceEmotion, 'Das WLAN geht seit heute Morgen nicht.', { language: 'de' })
  expect(ledger.find(e => e.payload.type === 'case.classified')?.payload).toMatchObject({ category: 'wifi' })
  expect(ledger.find(e => e.payload.type === 'guest.message_received')?.payload)
    .toMatchObject({ voiceEmotion: { label: 'upset', model: 'emodb-acoustic-v1' } })
  expect(ledger.filter(e => e.payload.type === 'case.handed_over')).toMatchObject([{ payload: { reason: 'guest_distress' } }])
  expect(tone).toBe('distressed')
})

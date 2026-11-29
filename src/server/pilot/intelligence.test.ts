import { describe, expect, it, vi } from 'vitest'
import { createVoiceHandoverDemo } from '../voice-handover/demo-engine'
import { fakeLogger } from '../../adapters/gemini/testkit'
import type { GeminiConfig } from '../../core/contracts/config'
import { createPilotIntelligence } from './intelligence'
import { createPilotPerception, type Feature } from './perception-bridge'

const config: GeminiConfig = { apiKey: 'test-only', modelFast: 'models/gemini-example', modelStrong: 'unused' }
const outcome = (text: string, finishReason = 'STOP') => Response.json({ candidates: [{ finishReason, content: { parts: [{ text }] } }] })
function setup(language: 'de' | 'en' = 'en', fetch?: typeof globalThis.fetch) {
  const d = createVoiceHandoverDemo({ language })
  const c = d.engine.world().cases[d.caseId]
  c.selfHelp = []
  c.category = null
  const redact = d.redactor.forReservation(c.reservationId)
  const logger = fakeLogger()
  const pilot = createPilotIntelligence({ directory: d.directory, redactor: d.redactor, config: fetch ? config : undefined, logger }, { fetch, timeoutMs: 500 })
  return { c, logger, assess: (text: string) => pilot.assess(c, redact(text)) }
}

describe('private pilot intelligence', () => {
  it('makes a real bounded selection from locally derived evidence; no transcript or identifying data can leave', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => outcome('wifi_lights'))
    const { assess, c, logger } = setup('en', fetch)
    c.guestSummary = ['Full history from Secret Guest']
    const result = await assess('Quincy Ozim at 18 Fictional Lane here. My laptop loses the WiFi. Email extra@example.test.')
    expect(result).toMatchObject({ source: 'gemini', kind: 'wifi', action: 'instruct_guest', stepId: 'wifi_lights' })
    expect(result.staffTip).toContain('router lights')
    expect(fetch.mock.calls).toHaveLength(1)
    const [url, options] = fetch.mock.calls[0]
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-example:generateContent')
    const body = JSON.parse(String(options?.body))
    expect(JSON.parse(body.contents[0].parts[0].text)).toEqual({ evidence: ['network', 'device'], allowed: ['wifi_devices', 'wifi_lights', 'clarify'] })
    const external = JSON.stringify([body, logger.lines])
    for (const privateText of ['Quincy', 'Ozim', 'Fictional Lane', 'extra@example', 'Secret Guest', c.id, c.reservationId, c.unitId]) expect(external).not.toContain(privateText)
    expect(body.generationConfig.responseSchema.enum).toEqual(['wifi_devices', 'wifi_lights', 'clarify'])
  })

  it('lets Gemini select between two evidence-backed case types but rejects an invented plan or unsafe instruction', async () => {
    const valid = setup('en', async () => outcome('hot_water_scope'))
    expect(await valid.assess('The bathroom tap drips and the shower is cold.')).toMatchObject({ source: 'gemini', kind: 'hot_water', action: 'ask_guest' })
    for (const raw of ['tap_room', 'issue_refund', 'wifi_lights plus enter the apartment']) {
      const d = setup('en', async () => outcome(raw))
      expect(await d.assess('My wifi drops.')).toMatchObject({ source: 'local', kind: 'wifi', action: 'instruct_guest' })
    }
    const blocked = setup('en', async () => outcome('wifi_lights', 'SAFETY'))
    expect((await blocked.assess('WiFi offline')).source).toBe('local')
    const german = setup('de', async () => outcome('wifi_lights'))
    for (const name of ['WLAN', 'W-LAN', 'W-Lan', 'W L A N', 'Wi Fi', 'VLAN', 'V-LAN']) {
      expect(await german.assess('Das ' + name + ' auf meinem Laptop funktioniert nicht.')).toMatchObject({
        source:'local', kind:'wifi', action:'instruct_guest', stepId:'wifi_reconnect',
      })
    }
    const prompt = vi.fn<typeof globalThis.fetch>(async () => outcome('wifi_lights'))
    const select = createPilotPerception(config, fakeLogger(), { fetch: prompt })
    expect(await select(['any arbitrary private content' as Feature], ['wifi_lights', 'clarify'])).toBeUndefined()
    expect(prompt).not.toHaveBeenCalled()
  })

  it('keeps hazards, human requests, distress, access and payment handling on-device', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    const d = setup('de', fetch)
    for (const [text, why] of [
      ['Wasser läuft auf den Boden.', 'safety'],
      ['Im Bad riecht es nach Gas.', 'safety'],
      ['Das WLAN ist ausgefallen. Es brennt in der Wohnung.', 'safety'],
      ['Ich möchte mit einem Menschen sprechen.', 'guest_requested'],
      ['Ich bin total wütend.', 'guest_distress'],
      ['Mein Türcode ist 123456, ich komme nicht rein.', 'policy_block'],
      ['Ich will eine Rückerstattung.', 'policy_block'],
      ['Wie lautet das WLAN-Passwort?', 'policy_block'],
    ]) {
      const r = await d.assess(text)
      expect(r).toMatchObject({ source: 'local', escalation: why, action: 'handover' })
      if (why === 'guest_distress') expect(r.tone).toBe('distressed')
      expect(r.reply).not.toContain('123456')
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('uses prior context for failed attempts and explicit fixes, with reversible confirmed plans', async () => {
    const { assess, c } = setup('de')
    c.category = 'tap'
    expect(await assess('Das Wasser bleibt im Becken.')).toMatchObject({ action: 'instruct_guest', kind: 'tap', stepId: 'tap_close_once' })
    expect(await assess('Ich habe das schon probiert. Es tropft weiter.')).toMatchObject({ kind: 'tap', action: 'propose_plan', plan: { team: 'maintenance' } })
    expect(await assess('Das funktioniert wieder.')).toMatchObject({ kind: 'tap', action: 'check_resolution' })
    expect(await assess('Das Bettlaken ist schmutzig.')).toMatchObject({ kind: 'cleanliness', plan: { team: 'cleaning' } })
    expect(await assess('Nebenan spielt jemand Geige.')).toMatchObject({ kind: 'unsupported', action: 'ask_guest' })
    expect(await assess('Kein Wasser auf dem Boden, aber Wasser läuft auf den Boden im Flur.')).toMatchObject({ escalation: 'safety' })
  })

  it('falls back locally on quota errors or abort and supports offline hot-water triage', async () => {
    const offline = setup()
    expect(await offline.assess('The shower is cold.')).toMatchObject({ kind: 'hot_water', action: 'ask_guest', source: 'local' })
    expect(await offline.assess('No hot water at all the taps.')).toMatchObject({ kind: 'hot_water', action: 'propose_plan', plan: { team: 'maintenance' } })
    const limited = setup('en', async () => new Response(null, { status: 429 }))
    expect(await limited.assess('WiFi is offline')).toMatchObject({ source: 'local', stepId: 'wifi_reconnect' })
    const timeout = setup('en', async (_url, opts) => new Promise((_resolve, reject) => opts!.signal!.addEventListener('abort', () => reject(Error('timeout')), { once: true })))
    expect((await timeout.assess('WiFi is offline')).source).toBe('local')
  })
})

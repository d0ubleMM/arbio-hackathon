import { z } from 'zod'
import type { GeminiConfig } from '../../core/contracts/config'
import type { Logger } from '../../core/contracts/security'


const feature = z.enum(['network', 'offline', 'router', 'device', 'light', 'fixture', 'drip', 'floor_dry', 'water_on_floor',
  'hot_water', 'cold', 'shower', 'basin', 'bathroom', 'dirty', 'linen', 'booking_access', 'failed_attempt',
  'all_devices', 'all_fixtures', 'unit_router_listed', 'unit_boiler_listed'])
export type Feature = z.infer<typeof feature>
const cue = z.enum(['wifi_lights', 'wifi_devices', 'wifi_reconnect', 'tap_extent', 'tap_room', 'tap_close_once', 'hot_water_scope', 'clean_area', 'clarify'])
export type PilotCue = z.infer<typeof cue>

export interface PilotTransport { fetch?: typeof fetch; timeoutMs?: number }
const answer = z.object({ candidates: z.tuple([z.object({ finishReason: z.literal('STOP'),
  content: z.object({ parts: z.array(z.object({ text: z.string().optional(), thought: z.boolean().optional() })) }) })]) })
const instruction = 'Choose the most useful next guest-service step from the menu. Input is a set of locally detected concepts. If devices were checked, ask about router lights. If the light is known, check other devices. Distinguish cold showers from dripping taps. Choose clarify if the issue is unclear. Return only one allowed enum value.'

/** Provider boundary. No API here accepts a case object, media, address, IDs, or a string from a conversation. */
export function createPilotPerception(config: GeminiConfig, logger: Logger, overrides: PilotTransport = {}) {
  const model = config.modelFast.replace(/^models\//, '')
  const send = overrides.fetch ?? fetch
  return async (features: Feature[], allowed: PilotCue[]): Promise<PilotCue | undefined> => {
    const evidence = z.array(feature).max(feature.options.length).safeParse(features)
    const menu = z.array(cue).min(2).max(cue.options.length).safeParse(allowed)
    if (!evidence.success || !menu.success || !/^gemini-[a-z0-9.-]+$/.test(model)) return undefined
    try {
      const result = await send('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(overrides.timeoutMs ?? 4500),
        headers: { 'content-type': 'application/json', 'x-goog-api-key': config.apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: instruction }] },
          contents: [{ role: 'user', parts: [{ text: JSON.stringify({ evidence: evidence.data, allowed: menu.data }) }] }],
          generationConfig: { responseMimeType: 'text/x.enum', responseSchema: { type: 'STRING', enum: menu.data } },
        }),
      })
      if (!result.ok) {
        await result.body?.cancel()
        logger.warn('Pilot Gemini unavailable', { status: result.status })
        return undefined
      }
      const parsed = answer.safeParse(await result.json())
      const output = parsed.success ? parsed.data.candidates[0].content.parts.filter(p => !p.thought).map(p => p.text ?? '').join('').trim() : ''
      const selected = cue.safeParse(output)
      if (selected.success && menu.data.includes(selected.data)) return selected.data
      logger.warn('Pilot Gemini selection rejected')
    } catch {
      logger.warn('Pilot Gemini request interrupted')
    }
    return undefined
  }
}

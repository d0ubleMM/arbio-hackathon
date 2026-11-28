/**
 * How well can a model tell whether an evidence still shows what it should? Each evidence description of the
 * sample briefs is checked against its own view (should be yes) and two other views of the same scenario
 * (should be no).  node --env-file-if-exists=../.env dev/verify-check.ts <imageDir> [models]
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { configFromEnv } from '../src/index.ts'
import { locateBox } from '../src/brain/gemini.ts'
import { briefFor } from './sample-brief.ts'

const dir = process.argv[2]!
const models = (process.argv[3] ?? 'gemini-3.5-flash-lite,gemini-4-hydrogen').split(',')
const cfg = configFromEnv(process.env).gemini!
const VIEW: Record<string, string> = { tap_photo: 'tap', valves_photo: 'valves', display_photo: 'boiler_display', type_plate: 'type_plate', pressure_photo: 'pressure_gauge' }
const SETS: [string, string[]][] = [
  ['tap', ['tap', 'valves']],
  ['s01', ['boiler_display', 'type_plate', 'pressure_gauge']],
  ['s05', ['kitchen_trash', 'bedroom_beds', 'towels', 'washing_machine', 'sofa_bed']],
  ['s03', ['ceiling_overview', 'ceiling_closeup', 'behind_machine']],
]
const img = (v: string) => readFileSync(join(dir, `${v}.jpg`)).toString('base64')

async function askVisible(model: string, jpeg: string, what: string): Promise<boolean | null> {
  const res = await fetch(`${cfg.baseUrl}/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: jpeg } }, { text: `Is this clearly visible in the picture: "${what}"? Answer only with JSON {"visible": true} or {"visible": false}.` }] }],
      generationConfig: { responseMimeType: 'application/json' },
      store: false,
    }),
  })
  if (!res.ok) return null
  const j = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] }
  try {
    return JSON.parse((j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('')).visible === true
  } catch {
    return null
  }
}

for (const model of models) {
  for (const method of ['box', 'yesno'] as const) {
    let tp = 0, fn = 0, tn = 0, fp = 0
    const misses: string[] = []
    for (const [sid, views] of SETS) {
      const brief = briefFor(sid === 'tap' ? null : sid, 'de')
      for (const ev of brief.wantedEvidence.filter((e) => e.kind === 'still')) {
        const own = VIEW[ev.id] ?? ev.id
        const others = views.filter((v) => v !== own).slice(0, 2)
        for (const v of [own, ...others]) {
          const ok =
            method === 'box'
              ? (await locateBox({ ...cfg, boxModel: model }, img(v), ev.description, new AbortController().signal).catch(() => null)) !== null
              : await askVisible(model, img(v), ev.description)
          const should = v === own
          if (should && ok) tp++
          else if (should) (fn++, misses.push(`missed ${ev.id} on ${v}`))
          else if (ok) (fp++, misses.push(`accepted ${ev.id} on ${v}`))
          else tn++
        }
      }
    }
    console.log(`${model} ${method}: right yes ${tp}, wrong no ${fn}, right no ${tn}, wrong yes ${fp}  ${misses.join('; ')}`)
  }
}

/**
 * Compares brain models on whole scenarios with the real Gemini API (keys from ../.env):
 *   node --env-file-if-exists=../.env dev/compare.ts <imageDir> [models=gemini-4-hydrogen,gemini-3.5-flash-lite] [scenarios=tap,s01,s05,s03]
 *
 * The guest is played by a fixed simulator model (gemini-3.5-flash-lite) that knows the situation and answers
 * briefly in German; the runner turns the camera on when asked, shows the view the simulator picks
 * (<imageDir>/<view>.jpg, drawings, no real people), answers capture requests and records everything.
 * Voice is the mock (text in, instant text out), so only the brain differs between runs.
 * Output: a table on stdout and the full runs in var/compare/<time>.json.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configFromEnv, createLiveInspection, createMockVoiceIn, createMockVoiceOut } from '../src/index.ts'
import { FakeSocket, memoryLogger, memorySink } from '../test/helpers.ts'
import { briefFor } from './sample-brief.ts'
import type { LiveServerMessage, LiveInspectionResult } from '../src/types.ts'

const imageDir = process.argv[2]
if (!imageDir) throw new Error('usage: dev/compare.ts <imageDir> [models] [scenarios]')
const models = (process.argv[3] ?? 'gemini-4-hydrogen,gemini-3.5-flash-lite').split(',')
const scenarioIds = (process.argv[4] ?? 'tap,s01,s05,s03').split(',')
const SIM_MODEL = 'gemini-3.5-flash-lite'
const MAX_ACTIONS = 22
const MAX_MS = 6 * 60_000

const base = configFromEnv(process.env)
if (!base.gemini) throw new Error('GEMINI_API_KEY missing')
const gem = base.gemini

interface Scenario {
  id: string
  /** The guest cannot turn the camera on (the runner never does). */
  noCamera?: boolean
  brief: 'tap' | 's01' | 's03' | 's05'
  views: string[]
  firstView: string
  truth: string
}

const SCENARIOS: Scenario[] = [
  {
    id: 'tap',
    brief: 'tap',
    views: ['tap', 'valves'],
    firstView: 'tap',
    truth:
      'The single-lever tap of the bathroom basin keeps dripping (a fast drip) even when it is fully closed. You already closed it fully. The floor is dry. The shut-off valves are under the basin (view "valves").',
  },
  {
    id: 's01',
    brief: 's01',
    views: ['boiler_display', 'type_plate', 'pressure_gauge'],
    firstView: 'boiler_display',
    truth:
      'Cold flat, no heating, no hot water. The boiler display shows F.28 (view "boiler_display"). You pressed reset once this morning at 8:00, it ran briefly, then F.28 came back. The pressure gauge shows 1.5 bar (view "pressure_gauge"). The type plate is on the underside (view "type_plate"). A toddler is with you.',
  },
  {
    id: 's01-nocam',
    noCamera: true,
    brief: 's01',
    views: ['boiler_display'],
    firstView: 'boiler_display',
    truth:
      'Cold flat, no heating, no hot water. Your phone camera is broken, you cannot turn it on; say so when asked. The boiler display shows F.28. You pressed reset once this morning at 8:00, it ran briefly, then F.28 came back. The pressure gauge shows 1.5 bar. A toddler is with you.',
  },
  {
    id: 's05',
    brief: 's05',
    views: ['kitchen_trash', 'bedroom_beds', 'towels', 'washing_machine', 'sofa_bed'],
    firstView: 'kitchen_trash',
    truth:
      'You arrived for five people and the flat is not clean: two bags of trash and bottles from the last guests in the kitchen (view "kitchen_trash"), both beds in the second bedroom unmade (view "bedroom_beds"), only three towels (view "towels"), a note "DEFEKT" on the washing machine (view "washing_machine"). The sofa bed looks fine (view "sofa_bed").',
  },
  {
    id: 's03',
    brief: 's03',
    views: ['ceiling_overview', 'ceiling_closeup', 'behind_machine'],
    firstView: 'ceiling_overview',
    truth:
      'Black mould on the bathroom ceiling in the corner above the shower (views "ceiling_overview" and "ceiling_closeup"), about the size of a hand, and more behind the washing machine (view "behind_machine"). It smells musty. You have a small child and are worried.',
  },
]

const image = (view: string) => readFileSync(join(imageDir, `${view}.jpg`)).toString('base64')
/** Every view has a different file size: a stored still tells which view it shows. */
const viewBySize = new Map(SCENARIOS.flatMap((s) => s.views).map((v) => [readFileSync(join(imageDir, `${v}.jpg`)).byteLength, v]))
const TRUTH: Record<string, Record<string, unknown>> = {
  tap: { fixture: 'bathroom_tap', drip_rate: 'fast_drip', tap_type: 'single_lever', water_on_floor: false },
  s01: { error_code: 'F.28', pressure_bar: 1.5, reset_done: true, fault_returns: true },
  's01-nocam': { error_code: 'F.28', pressure_bar: 1.5, reset_done: true, fault_returns: true },
  s05: { trash_left: true, beds_unmade: 2, towels_count: 3, washing_machine_defect_label: true },
  s03: { mould_area: 'small', damp_smell: true },
}

async function simulate(s: Scenario, transcript: string[], choices: { id: string; label: string }[] | null, cameraOn: boolean, view: string, waiting: boolean) {
  const prompt = [
    'You play a guest in a holiday flat in a video call with the flat\'s digital assistant. Answer like a normal person in German, short (one sentence), friendly, only what you are asked.',
    `Your situation (reveal only what is asked): ${s.truth}`,
    `Camera: ${cameraOn ? `on, showing "${view}"` : 'off'}. Views you can show: ${s.views.join(', ')}.`,
    choices ? `The assistant shows buttons: ${choices.map((c) => `${c.id} = ${c.label}`).join('; ')}. Pick one with "choice" if it answers the question.` : '',
    waiting ? 'The assistant has been silent for a while and may be waiting for you to show something or answer.' : '',
    'Conversation so far:',
    ...transcript.slice(-14),
    'Reply only with JSON: {"say": string or null, "choice": string or null, "show": one of the views or null, "end": boolean}. Set "end" true only after the assistant said goodbye or that it is finished.',
  ]
    .filter(Boolean)
    .join('\n')
  const res = await fetch(`${gem.baseUrl}/models/${SIM_MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': gem.apiKey },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' }, store: false }),
  })
  if (!res.ok) throw new Error(`simulator ${res.status}`)
  const json = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] }
  const text = (json.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('')
  try {
    return JSON.parse(text) as { say?: string | null; choice?: string | null; show?: string | null; end?: boolean }
  } catch {
    return { say: 'Wie bitte?' }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const EN = /\b(the|you|please|your|and|with|camera|tap|thank)\b/i

async function run(s: Scenario, model: string) {
  const config = configFromEnv(process.env, {
    brain: 'gemini',
    voice: 'mock',
    mockMsPerChar: 0,
  })
  // "model@LEVEL" sets the thinking level, e.g. gemini-4-hydrogen@MINIMAL
  const [name, level] = model.split('@') as [string, string | undefined]
  config.gemini = { ...gem, model: name, thinkingLevel: level ?? (/^gemini-4/.test(name) ? 'LOW' : '') }
  const inner = memorySink()
  const viewOfRef = new Map<string, string>()
  const sink = {
    ...inner,
    async storeMedia(input: Parameters<typeof inner.storeMedia>[0]) {
      const r = await inner.storeMedia(input)
      viewOfRef.set(r.mediaRef, viewBySize.get(input.bytes.byteLength) ?? '?')
      return r
    },
  }
  const logger = memoryLogger()
  const live = createLiveInspection({ sink, config, logger, voiceIn: createMockVoiceIn(), voiceOut: createMockVoiceOut({ msPerChar: 0 }) })
  const brief = briefFor(s.brief, 'de')
  const { sessionToken } = await live.create(brief)
  const sock = new FakeSocket()
  const transcript: string[] = []
  // assigned in the socket callback; the cast keeps TypeScript from narrowing it to null
  let choices = null as { id: string; label: string }[] | null
  let cameraRequested = false
  let cameraOn = false
  let busy = false
  let ended = false
  let lastMsg = Date.now()
  let newAssistant = false
  let view = s.firstView
  let frames: ReturnType<typeof setInterval> | null = null
  let ts = 1
  sock.onServer = (m: LiveServerMessage) => {
    // Only what the guest would notice counts as activity (state updates tick every second).
    if (m.type === 'caption' || m.type === 'choices' || m.type === 'capture' || m.type === 'instruction' || m.type === 'guide' || m.type === 'highlight') lastMsg = Date.now()
    if (m.type === 'caption' && m.speaker === 'assistant' && m.final) {
      transcript.push(`Assistant: ${m.text}`)
      newAssistant = true
    }
    if (m.type === 'choices') choices = m.choices
    if (m.type === 'state') {
      cameraRequested = m.state.cameraRequested
      busy = m.state.phase === 'thinking' || m.state.phase === 'speaking'
    }
    if (m.type === 'ended') ended = true
    if (m.type === 'capture') {
      if (m.kind === 'still') setTimeout(() => sock.deliver({ type: 'still', captureId: m.captureId, width: 960, height: 720, jpegBase64: image(view) }), 100)
      if (m.kind === 'clip_stop') setTimeout(() => sock.deliver({ type: 'clip', captureId: m.captureId, mime: 'video/webm;codecs=vp8', durationMs: 5000, dataBase64: Buffer.from('compare-run-clip').toString('base64') }), 100)
    }
  }
  live.attach(sessionToken, sock.asContract())
  sock.deliver({ type: 'hello', sessionToken, consent: { recording: true }, capabilities: { camera: true, microphone: true } })
  const sendFrame = () => sock.deliver({ type: 'frame', ts: ts++, width: 960, height: 720, jpegBase64: image(view) })
  const t0 = Date.now()
  let actions = 0
  try {
    while (!ended && actions < MAX_ACTIONS && Date.now() - t0 < MAX_MS) {
      await sleep(200)
      if (cameraRequested && !cameraOn && !s.noCamera) {
        cameraOn = true
        sock.deliver({ type: 'camera', on: true })
        sendFrame()
        frames = setInterval(sendFrame, 1000)
        transcript.push('(Guest turns the camera on)')
        continue
      }
      const quiet = Date.now() - lastMsg
      const waiting = quiet > 7000
      if (busy || quiet < 900 || (!newAssistant && !choices && !waiting)) continue
      newAssistant = false
      actions++
      const a = await simulate(s, transcript, choices, cameraOn, view, waiting)
      if (a.show && s.views.includes(a.show) && a.show !== view) {
        view = a.show
        transcript.push(`(Guest shows "${view}")`)
        sendFrame()
      }
      if (a.choice && choices?.some((c) => c.id === a.choice)) {
        transcript.push(`Guest (button): ${choices.find((c) => c.id === a.choice)!.label}`)
        sock.deliver({ type: 'choice', id: a.choice })
        choices = null
      } else if (a.say) {
        transcript.push(`Guest: ${a.say}`)
        sock.deliver({ type: 'text', text: a.say.slice(0, 400) })
      }
      if (a.end) break
      lastMsg = Date.now()
    }
  } finally {
    if (frames) clearInterval(frames)
  }
  if (!ended) sock.deliver({ type: 'end' })
  const result: LiveInspectionResult = await Promise.race([inner.done, sleep(20_000).then(() => null as unknown as LiveInspectionResult)])
  await live.close()
  const decided = logger.lines.filter((l) => l.msg === 'gemini decided')
  const ms = decided.map((l) => Number(l.meta?.ms ?? 0)).sort((a, b) => a - b)
  const dropped = logger.lines.filter((l) => /tool call dropped/.test(l.msg)).map((l) => `${l.meta?.tool}: ${l.meta?.reason}`)
  const failures = logger.lines.filter((l) => l.level === 'warn' && /gemini|brain/i.test(l.msg)).map((l) => `${l.msg} ${String(l.meta?.error ?? '').slice(0, 80)}`)
  const required = brief.wantedEvidence.filter((e) => e.required).map((e) => e.id)
  const missingRequired = (result?.missingEvidence ?? required).filter((id) => required.includes(id))
  const assistantLines = (result?.transcript ?? []).filter((t) => t.speaker === 'assistant').map((t) => t.text)
  // Evidence ids are named after the view that shows them; a still taken of another view is mislabelled.
  const VIEW_OF: Record<string, string> = { tap_photo: 'tap', valves_photo: 'valves', display_photo: 'boiler_display', pressure_photo: 'pressure_gauge' }
  const stillCheck = (result?.stills ?? []).map((x) => ({ id: x.evidenceId ?? x.label, shown: viewOfRef.get(x.mediaRef) ?? '?' }))
  const wrongStills = stillCheck.filter((x) => x.id && (VIEW_OF[x.id] ?? x.id) !== x.shown)
  return {
    model,
    scenario: s.id,
    endReason: result?.endReason ?? 'no result',
    seconds: Math.round((Date.now() - t0) / 1000),
    guestActions: actions,
    brainCalls: decided.length,
    brainMedianMs: ms[Math.floor(ms.length / 2)] ?? 0,
    brainP90Ms: ms[Math.floor(ms.length * 0.9)] ?? 0,
    toolCalls: decided.reduce((n, l) => n + String(l.meta?.calls ?? '').split(',').filter(Boolean).length, 0),
    dropped,
    brainFailures: failures,
    evidence: `${required.length - missingRequired.length}/${required.length}`,
    missingRequired,
    stills: stillCheck.map((x) => `${x.id}@${x.shown}`),
    wrongStills: wrongStills.length,
    clips: result?.clips.map((x) => x.evidenceId ?? x.label) ?? [],
    facts: result?.facts.map((f) => `${f.key}=${JSON.stringify(f.value)}`) ?? [],
    englishLines: assistantLines.filter((t) => EN.test(t)),
    wrongFacts: Object.entries(TRUTH[s.id] ?? {}).filter(([k, v]) => {
      const f = result?.facts.find((x) => x.key === k)
      return !f || JSON.stringify(f.value) !== JSON.stringify(v)
    }).map(([k]) => k),
    greetings: assistantLines.filter((t) => /\b(Hallo|Guten Tag|Willkommen|Hi)\b/.test(t)).length,
    formalLines: assistantLines.filter((t) => /\b(Sie|Ihnen|Ihr|Ihre)\b/.test(t)).length,
    transcript,
  }
}

const out: Awaited<ReturnType<typeof run>>[] = []
for (const sid of scenarioIds) {
  const s = SCENARIOS.find((x) => x.id === sid)!
  for (const model of models) {
    process.stdout.write(`${sid} ${model} ... `)
    try {
      const r = await run(s, model)
      out.push(r)
      console.log(`${r.endReason}, evidence ${r.evidence}, dropped ${r.dropped.length}, brain median ${r.brainMedianMs} ms, ${r.seconds} s`)
    } catch (err) {
      console.log(`failed: ${String(err).slice(0, 200)}`)
    }
  }
}
mkdirSync('var/compare', { recursive: true })
const file = `var/compare/${new Date().toISOString().replace(/[:.]/g, '-')}.json`
writeFileSync(file, JSON.stringify(out, null, 2))
console.log(`\n| scenario | model | end | required evidence | stills of the wrong view | wrong or missing facts | dropped calls | brain median / p90 | greetings | Sie lines |`)
console.log(`|---|---|---|---|---|---|---|---|---|---|`)
for (const r of out) console.log(`| ${r.scenario} | ${r.model} | ${r.endReason} | ${r.evidence} | ${r.wrongStills}/${r.stills.length} | ${r.wrongFacts.join(' ') || 'none'} | ${r.dropped.length} | ${r.brainMedianMs} / ${r.brainP90Ms} ms | ${r.greetings} | ${r.formalLines} |`)
console.log(`\nfull runs: ${file}`)
process.exit(0)

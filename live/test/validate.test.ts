import { test } from 'node:test'
import assert from 'node:assert/strict'
import { briefSchema, checkToolCall, clientMessageSchema, parseClientMessage } from '../src/validate.ts'
import { redactPersonalData, looksPersonal } from '../src/privacy.ts'
import { box2dToLiveBox, contextText, locateBoxPrompt, mapCall } from '../src/brain/gemini.ts'
import { originAllowed } from '../src/ws.ts'
import { defaultConfig } from '../src/config.ts'
import { drippingTapBrief } from '../dev/sample-brief.ts'

const brief = drippingTapBrief('de')
test('accepts the longest case reference supported by the booking HTTP API', () => {
  const caseRef = 'case:legacy.'.padEnd(128,'a')
  assert.equal(briefSchema.safeParse({...brief,caseRef}).success,true)
  assert.equal(briefSchema.safeParse({...brief,caseRef:caseRef+'a'}).success,false)
})

const ctx = (instructed: string[] = []) => ({ brief, instructedSteps: new Set(instructed) })

test('valid tool calls pass', () => {
  for (const call of [
    { tool: 'say', text: 'Hallo' },
    { tool: 'guide', instruction: 'closer' },
    { tool: 'highlight', box: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, label: 'Auslauf' },
    { tool: 'report_fact', key: 'drip_rate', value: 'fast_drip', confidence: 0.7 },
    { tool: 'report_fact', key: 'water_on_floor', value: false, confidence: 0.9 },
    { tool: 'capture_still', label: 'Hahn', evidenceId: 'tap_photo' },
    { tool: 'start_clip', label: 'Tropfen', evidenceId: 'drip_clip' },
    { tool: 'instruct_step', stepId: 'close_fully' },
    { tool: 'offer_choices', prompt: 'Zu?', choices: [{ id: 'a', label: 'Ja' }, { id: 'b', label: 'Nein' }] },
    { tool: 'finish', summary: ['Tropft weiter.'], reason: 'complete' },
  ]) {
    const r = checkToolCall(call, ctx())
    assert.equal(r.ok, true, `${call.tool}: ${!r.ok ? r.reason : ''}`)
  }
})

test('invalid tool calls are dropped', () => {
  const bad: [unknown, string][] = [
    [{ tool: 'delete_case' }, 'unknown tool'],
    [{ tool: 'say', text: 'x', voice: 'loud' }, 'extra field'],
    [{ tool: 'say', text: '' }, 'empty text'],
    ['say hello', 'not an object'],
    [{ tool: 'guide', instruction: 'jump' }, 'unknown guidance'],
    [{ tool: 'highlight', box: { x: 0.8, y: 0.1, w: 0.5, h: 0.2 }, label: 'x' }, 'box leaves frame'],
    [{ tool: 'report_fact', key: 'guest_phone', value: '0170', confidence: 1 }, 'key not in brief'],
    [{ tool: 'report_fact', key: 'drip_rate', value: 'tsunami', confidence: 0.5 }, 'enum value not allowed'],
    [{ tool: 'report_fact', key: 'water_on_floor', value: 'yes', confidence: 0.5 }, 'boolean expected'],
    [{ tool: 'report_fact', key: 'drip_rate', value: 'none', confidence: 2 }, 'confidence > 1'],
    [{ tool: 'instruct_step', stepId: 'open_the_mains' }, 'step not in brief'],
    [{ tool: 'report_step_result', stepId: 'close_fully', worked: true, observation: 'ok' }, 'not instructed yet'],
    [{ tool: 'capture_still', label: 'x', evidenceId: 'drip_clip' }, 'evidence kind mismatch'],
    [{ tool: 'start_clip', label: 'x', evidenceId: 'nope' }, 'unknown evidence'],
    [{ tool: 'offer_choices', prompt: 'x', choices: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }, 'duplicate ids'],
    [{ tool: 'finish', summary: ['x'], reason: 'refund_granted' }, 'bad reason'],
  ]
  for (const [call, why] of bad) assert.equal(checkToolCall(call, ctx()).ok, false, why)
})

test('report_step_result needs a previous instruct_step', () => {
  const call = { tool: 'report_step_result', stepId: 'close_fully', worked: null, observation: 'unklar' }
  assert.equal(checkToolCall(call, ctx()).ok, false)
  assert.equal(checkToolCall(call, ctx(['close_fully'])).ok, true)
})

test('client messages are schema-checked', () => {
  const schema = clientMessageSchema(defaultConfig().limits)
  assert.equal(parseClientMessage({ type: 'hello', sessionToken: 'x'.repeat(40), consent: { recording: true }, capabilities: { camera: true, microphone: true } }, schema).ok, true)
  assert.equal(parseClientMessage({ type: 'frame', ts: 1, width: 640, height: 480, jpegBase64: 'not base64!' }, schema).ok, false)
  const frame = { type:'frame', ts:1, width:640, height:480, jpegBase64:'AAAA' }
  const box = {x:.7,y:.3,w:.1,h:.1}
  assert.equal(parseClientMessage({...frame, detail:{box,jpegBase64:'AAAA'}}, schema).ok, true)
  assert.equal(parseClientMessage({...frame, detail:{box:{...box,x:1},jpegBase64:'AAAA'}}, schema).ok, false)
  assert.equal(parseClientMessage({...frame, detail:{box,jpegBase64:'A'.repeat(70_000)}}, schema).ok, false)
  assert.equal(parseClientMessage({ type: 'text', text: 'x'.repeat(600) }, schema).ok, false)
  assert.equal(parseClientMessage({ type: 'set_tools', tools: [] }, schema).ok, false)
  assert.equal(parseClientMessage({ type: 'end', extra: 1 }, schema).ok, false)
  assert.equal(parseClientMessage({ type: 'turn_end' }, schema).ok, true)
  assert.equal(
    parseClientMessage({ type: 'point', mode: 'point', source: 'hand', x: 0.4, y: 0.6, ts: 12, width: 640, height: 480, jpegBase64: 'AAAA' }, schema).ok,
    true,
  )
  assert.equal(
    parseClientMessage(
      {
        type: 'point',
        mode: 'circle',
        source: 'pointer',
        x: 0.5,
        y: 0.5,
        box: { x: 0.3, y: 0.3, w: 0.4, h: 0.4 },
        ts: 13,
        width: 640,
        height: 480,
        jpegBase64: 'AAAA',
      },
      schema,
    ).ok,
    true,
  )
  assert.equal(
    parseClientMessage({ type: 'point', mode: 'point', source: 'hand', x: 1.5, y: 0.5, ts: 14, width: 640, height: 480, jpegBase64: 'AAAA' }, schema).ok,
    false,
  )
  assert.equal(
    parseClientMessage(
      { type: 'point', mode: 'circle', source: 'hand', x: 0.5, y: 0.5, box: { x: 0.8, y: 0.8, w: 0.4, h: 0.4 }, ts: 15, width: 640, height: 480, jpegBase64: 'AAAA' },
      schema,
    ).ok,
    false,
  )
})

test('personal data is redacted before it can reach a model', () => {
  assert.equal(redactPersonalData('Schreib mir an max@example.com'), 'Schreib mir an [E-Mail]')
  assert.equal(redactPersonalData('Ruf an: +49 170 1234567'), 'Ruf an: [Nummer]')
  assert.equal(redactPersonalData('Der Türcode ist 4711'), 'Der Türcode ist [Code]')
  assert.equal(redactPersonalData('Es tropft etwa 2 mal pro Sekunde'), 'Es tropft etwa 2 mal pro Sekunde')
  assert.equal(looksPersonal('{"caseRef":"c1","openPoints":["call +49 170 1234567"]}'), true)
  assert.equal(looksPersonal(JSON.stringify(brief)), false)
})

test('gemini box_2d (0..1000, y first) becomes a 0..1 LiveBox', () => {
  assert.deepEqual(box2dToLiveBox([100, 200, 500, 600]), { x: 0.2, y: 0.1, w: 0.4, h: 0.4 })
  assert.equal(box2dToLiveBox([1, 2, 3]), null)
  assert.equal(box2dToLiveBox(['a', 0, 0, 0]), null)
})

test('gemini calls are mapped to contract shapes', () => {
  assert.deepEqual(mapCall(brief, 'report_fact', { key: 'water_on_floor', value: 'false', confidence: 0.8 }), { tool: 'report_fact', key: 'water_on_floor', value: false, confidence: 0.8 })
  assert.deepEqual(mapCall(brief, 'report_step_result', { stepId: 'close_fully', worked: 'unclear', observation: 'x' }), { tool: 'report_step_result', stepId: 'close_fully', worked: null, observation: 'x' })
  assert.equal(mapCall(brief, 'wait', {}), null)
})

test('gemini prompts anchor pointing and circling onto the object rather than the hand', () => {
  const ptPrompt = locateBoxPrompt('the shut-off valve', { mode: 'point', x: 0.62, y: 0.38 })
  assert.match(ptPrompt, /y=380, x=620/)
  assert.match(ptPrompt, /not the guest's hand/)

  const circlePrompt = locateBoxPrompt('the dripping spout', { mode: 'circle', x: 0.5, y: 0.5, box: { x: 0.2, y: 0.1, w: 0.4, h: 0.3 } })
  assert.match(circlePrompt, /\[100,200,400,600\]/)
  assert.match(circlePrompt, /not the guest's hand/)

  const ctx = {
    brief,
    state: { phase: 'inspecting' as const, cameraRequested: true, cameraOn: true, recording: false, evidence: [], steps: [], secondsLeft: 200 },
    facts: [],
    instructedSteps: [],
    stepResults: [],
    capturedEvidence: [],
    stillsTaken: 0,
    clipActive: false,
    choices: null,
    history: [],
    frame: { jpegBase64: 'AAAA', ts: 99, width: 640, height: 480, ageMs: 0 },
    elapsedSeconds: 10,
    secondsLeft: 200,
    recordingConsent: true,
  }
  const text = contextText(
    { kind: 'point', mode: 'circle', source: 'hand', x: 0.4, y: 0.3, box: { x: 0.2, y: 0.1, w: 0.4, h: 0.4 }, frame: ctx.frame },
    ctx,
  )
  assert.match(text, /circled an area with their hand/)
  assert.match(text, /\[100, 200, 500, 600\]/)
})

test('websocket origin allow-list', () => {
  const allowed = ['http://localhost:8796', 'https://*.trycloudflare.com']
  assert.equal(originAllowed('http://localhost:8796', allowed), true)
  assert.equal(originAllowed('https://abc-def.trycloudflare.com', allowed), true)
  assert.equal(originAllowed('https://trycloudflare.com.evil.example', allowed), false)
  assert.equal(originAllowed('http://abc.trycloudflare.com', allowed), false)
  assert.equal(originAllowed(undefined, allowed), false)
})

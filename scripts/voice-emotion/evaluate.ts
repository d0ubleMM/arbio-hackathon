import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { hasNegativeVoiceEmotion, type VoiceEmotionLabel } from '../../src/core/contracts/voice-emotion'
import { localVoiceEmotion } from '../../src/adapters/voice-emotion'
import english from '../../src/adapters/voice-emotion/crema-d-acoustic-v1.json'
import german from '../../src/adapters/voice-emotion/emodb-acoustic-v1.json'

const [dataset, folder, ...options] = process.argv.slice(2)
const override = options.find(value => value === 'en' || value === 'de')
const heldOutOnly = options.includes('--held-out-only')
if (!folder || (dataset !== 'crema' && dataset !== 'emodb') || options.some(value => !['en', 'de', '--held-out-only'].includes(value)))
  throw new Error('Usage: evaluate.ts <crema|emodb> <extracted WAV folder> [en|de] [--held-out-only]')
const artifact = dataset === 'crema' ? english : german
const sourceLanguage = dataset === 'crema' ? 'en' : 'de'
const language = override ?? sourceLanguage
const crema = { ANG: 'upset', DIS: 'unknown', FEA: 'stressed', HAP: 'positive', NEU: 'calm', SAD: 'unknown' } as const
const emodb = { W: 'upset', L: 'unknown', E: 'unknown', A: 'stressed', F: 'positive', T: 'unknown', N: 'calm' } as const
const types: Readonly<Record<string, VoiceEmotionLabel>> = dataset === 'crema' ? crema : emodb
const expected = (name: string) => dataset === 'crema'
  ? /^(\d{4})_(?:DFA|IOM|ITH|ITS|IWL|MTI|TAI|TIE)_(ANG|DIS|FEA|HAP|NEU|SAD)_XX\.wav$/.exec(name)
  : /^(\d{2})[ab]\d{2}([WLEAFTN])\w\.wav$/i.exec(name)
const clips = readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && expected(entry.name))
  .map(entry => join(entry.parentPath, entry.name)).sort()
const manifest = createHash('sha256')
const stats = new Map<VoiceEmotionLabel, { source: number; emitted: number; correct: number; handoff: number; correctHandoff: number }>()
let evaluatedClips = 0, nonDistressClips = 0, nonDistressHandoffs = 0
for (const label of new Set(Object.values(types))) stats.set(label, { source: 0, emitted: 0, correct: 0, handoff: 0, correctHandoff: 0 })
for (const file of clips) {
  const [, speaker, code] = expected(file.split('/').at(-1)!)!
  const audio = readFileSync(file)
  // The training manifest covers all selected source files, including clips rejected by the feature gate.
  manifest.update(relative(folder, file)).update('\0').update(createHash('sha256').update(audio).digest()).update('\n')
  if (!artifact.evaluation.heldOutSpeakers.includes(Number(speaker))) continue
  evaluatedClips++
  const label = types[code.toUpperCase()]
  const result = localVoiceEmotion.recognize(audio, language)
  const nonDistress = label !== 'upset' && label !== 'stressed'
  if (nonDistress) nonDistressClips++
  stats.get(label)!.source++
  const predicted = stats.get(result.label)!
  predicted.emitted++
  if (result.label === label) predicted.correct++
  if (hasNegativeVoiceEmotion(result)) {
    if (nonDistress) nonDistressHandoffs++
    predicted.handoff++
    if (result.label === label) predicted.correctHandoff++
  }
}
if (evaluatedClips !== artifact.evaluation.heldOut.recordings || (heldOutOnly && evaluatedClips !== clips.length))
  throw new Error('Expected every held-out recording from the selected speaker split')
const manifestSha256 = manifest.digest('hex')
if (!heldOutOnly && manifestSha256 !== artifact.training.sourceManifestSha256)
  throw new Error('Source files differ from the pinned training manifest')
for (const [code, label] of language === sourceLanguage ? Object.entries(crema) : []) {
  if (label === 'unknown') continue
  const actual = stats.get(label)!
  const published = artifact.evaluation.heldOut.labels[code as keyof typeof artifact.evaluation.heldOut.labels]
  if (actual.emitted !== published.accepted || actual.correct !== published.correct || actual.source !== published.ofClass)
    throw new Error(`Runtime predictions for ${label} differ from the artifact evaluation`)
}
console.log(JSON.stringify({ dataset, language, files: clips.length, evaluatedClips, heldOutOnly, manifestSha256, nonDistressClips, nonDistressHandoffs,
  outcomes: Object.fromEntries(stats) }, null, 2))

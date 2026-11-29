import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { voiceFeatures } from '../../src/adapters/voice-emotion/features'

const [folder, output, dataset = 'crema'] = process.argv.slice(2)
if (!folder || !output || (dataset !== 'crema' && dataset !== 'emodb'))
  throw new Error('Usage: extract.ts <WAV folder> <features.json> [crema|emodb]')
const german = { W: 'ANG', L: 'BOR', E: 'DIS', A: 'FEA', F: 'HAP', N: 'NEU', T: 'SAD' } as const
const rows = []
const manifest = createHash('sha256')
let sourceFiles = 0
for (const filename of readdirSync(folder).sort()) {
  const match = dataset === 'crema' ? /^(10\d{2})_(?:DFA|IOM|ITH|ITS|IWL|MTI|TAI|TIE)_(ANG|DIS|FEA|HAP|NEU|SAD)_XX\.wav$/.exec(filename) :
    /^(\d{2})[ab]\d{2}([WLEAFTN])\w\.wav$/.exec(filename)
  if (!match) continue
  const audio = readFileSync(join(folder, filename))
  manifest.update(filename).update('\0').update(createHash('sha256').update(audio).digest()).update('\n')
  sourceFiles++
  const features = voiceFeatures(audio)
  const emotion = dataset === 'crema' ? match[2] : german[match[2] as keyof typeof german]
  if (features) rows.push({ filename, speaker: Number(match[1]), emotion, features })
}
writeFileSync(output, JSON.stringify({ dataset, sourceFiles, sourceManifestSha256: manifest.digest('hex'), rows }))
process.stdout.write(`Extracted acoustic features for ${rows.length} recordings.\n`)

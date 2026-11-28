import { execFileSync } from 'node:child_process'
import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { callers, type Scenario } from '../src/server/practice/guests'

const output = fileURLToPath(new URL('../web/src/practice/audio/', import.meta.url))
const requested = process.argv[2]
if (requested && !Object.hasOwn(callers, requested)) throw Error('Choose S05 or S09')
const temp = mkdtempSync(join(output,'.render-'))
try {
  for (const scenario of Object.keys(callers) as Scenario[]) {
    if (requested && requested !== scenario) continue
    for (const [key, line] of Object.entries(callers[scenario])) {
      const voice = scenario === 'S05' ? 'Daniel' : 'Alex'
      const wav = join(temp,'speech.aiff'), clip = scenario+'-'+key+'.mp3'
      execFileSync('say',['-v',voice,'-r','178','-o',wav,line])
      execFileSync('ffmpeg',['-y','-loglevel','error','-i',wav,'-af','silenceremove=start_periods=1:start_threshold=-55dB','-ar','24000','-ac','1','-b:a','48k',join(temp,clip)])
      renameSync(join(temp,clip),join(output,clip))
    }
  }
} finally {
  rmSync(temp,{recursive:true,force:true})
}


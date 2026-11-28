import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { sanitizePilotMedia } from './media-sanitize'
import { extractRepairDraft, processRepairVideo, repairPartLabel, repairWorkIds } from './repair-video'

const empty = { workPerformed: '', failureReason: '', part: '', nextAction: '', result: 'unknown' }

test('projects failed work, actual cause, needed part and follow-up into German report fields', () => {
  const draft = extractRepairDraft('Ich habe die Dichtung getauscht. Der Hahn tropft immer noch. Die Kartusche ist gerissen. Wir brauchen eine neue Kartusche. Bitte die Ersatzkartusche mitbringen.', 'de-DE')
  expect(draft).toMatchObject({ workPerformed: 'Dichtung ausgetauscht', part: 'Kartusche', result: 'needs_part', nextAction: 'Ersatzteil mitbringen' })
  expect(draft.failureReason).toContain('Bauteil beschädigt oder verschlissen')
  expect(draft.failureReason).toContain('Undichtigkeit besteht weiterhin')
  expect(repairWorkIds(draft.workPerformed)).toEqual(['replace_seal'])
  expect(repairPartLabel(draft.part)).toEqual({ de: 'Kartusche', en: 'Cartridge' })
})

test('uses an English report and drops identifying or unfamiliar narration', () => {
  const text = "I'm Jo Example in Apartment 104 on Private Street. I checked the router and restarted the router. It works again. Password 827461."
  const draft = extractRepairDraft(text)
  expect(draft.result).toBe('fixed')
  expect(repairWorkIds(draft.workPerformed)).toEqual(['restart_router', 'inspect_equipment'])
  expect(draft.part).toBe('Router')
  expect(JSON.stringify(draft)).not.toMatch(/827461|Jo Example|104|Private Street|password/i)
  expect(repairWorkIds('Replaced the seal\nPrivate Street')).toEqual(['replace_seal'])
  expect(repairWorkIds('Possibly replaced the seal')).toEqual([])
  expect(repairPartLabel('Cartridge from Apartment 104')).toBeUndefined()
  expect(extractRepairDraft('The guest is leaving on Tuesday with Alice.')).toEqual(empty)
})

test('keeps planned, conditional and attributed work out of completed repairs', () => {
  for (const text of [
    'I will replace the seal tomorrow. It should work again.',
    'Der Gast hat den Router neu gestartet. Morgen muss die Dichtung ersetzt werden.',
    "I didn't replace the cartridge. I'm not sure if it works again.",
    'If the issue is resolved tomorrow, the guest will call.',
    'Ich weiß nicht, ob das Problem behoben ist.',
    'I tried to restart the router. It is not fixed.',
  ]) {
    const draft = extractRepairDraft(text)
    expect(draft.workPerformed, text).not.toMatch(/^(?:Restarted|Replaced|Dichtung ausgetauscht|Router neu gestartet)/)
    expect(draft.result, text).not.toBe('fixed')
  }
  expect(extractRepairDraft('Please replace the seal.').nextAction).toBe('Install the replacement part')
  expect(extractRepairDraft("Don't order a new cartridge.")).not.toMatchObject({ result: 'needs_part' })
})

test('distinguishes an attempted installation from a completed or planned installation', () => {
  const en = extractRepairDraft('I tried to replace the seal, but the replacement seal did not fit. I will bring the correct seal.')
  expect(en).toMatchObject({ workPerformed: 'Tried to replace the seal', failureReason: 'Replacement part does not fit', part: 'Seal', result: 'needs_part' })
  const de = extractRepairDraft('Ich habe versucht, die Dichtung auszutauschen. Die Dichtung hat nicht gepasst.', 'de')
  expect(de).toMatchObject({ workPerformed: 'Austausch der Dichtung versucht', failureReason: 'Ersatzteil passt nicht', part: 'Dichtung', result: 'needs_part' })
  for (const text of ['I plan to replace the seal tomorrow.', 'Ich wollte die Dichtung tauschen.']) {
    expect(extractRepairDraft(text).workPerformed).toBe('')
  }
})

test.each([
  ['I could not enter the apartment. Please arrange access.', 'no_access'],
  ['Der Zutritt wurde verweigert. Problem nicht behoben.', 'no_access'],
  ['Temporary fix. Please return tomorrow.', 'partial'],
  ['Die Armatur wurde provisorisch abgedichtet.', 'partial'],
  ["The replacement cartridge does not fit. It is not fixed.", 'needs_part'],
  ['Die Dichtung hat nicht gepasst.', 'needs_part'],
  ['The replacement seal did not fit.', 'needs_part'],
  ['Der Router funktioniert immer noch nicht.', 'not_fixed'],
  ['The tap still leaks.', 'not_fixed'],
  ['Der Hahn tropft nicht mehr.', 'fixed'],
  ['I inspected the thermostat.', 'unknown'],
  ['I was unable to confirm the problem is fixed.', 'unknown'],
])('reports an explicit or undetermined outcome for "%s"', (text, result) => {
  expect(extractRepairDraft(text).result).toBe(result)
})

test('rejects invalid, oversized or aborted input before processing', async () => {
  await expect(processRepairVideo({ bytes: Buffer.from('not video'), mime: 'video/webm' })).rejects.toMatchObject({ status: 415 })
  await expect(processRepairVideo({ bytes: new Uint8Array(16 * 1024 * 1024 + 1), mime: 'video/mp4' })).rejects.toMatchObject({ status: 413 })
  await expect(processRepairVideo({ bytes: Buffer.alloc(0), mime: 'video/mp4', signal: AbortSignal.abort() })).rejects.toMatchObject({ status: 408 })
})

const toolsInstalled = ['ffmpeg', 'ffprobe'].every(bin => spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0)
const scratch: string[] = []
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'repair-video-test-'))
  scratch.push(dir)
  return dir
}
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const video = ['-f','lavfi','-i','color=c=gray:s=48x48:r=8']
function render(filename: string, args: string[]) {
  const output = join(workspace(), filename)
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args, output], { timeout: 15_000 })
  return readFileSync(output)
}

test.skipIf(!toolsInstalled)('checks video streams and packet duration and returns an editable empty report without speech', async () => {
  const bytes = render('silent.mp4', [...video, '-t','1','-c:v','libx264'])
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('A private clip must stay on device') }))
  const analysis = await processRepairVideo({ bytes, mime: 'video/mp4' })
  expect(analysis).toMatchObject({ narration: 'no_audio', draft: empty })
  expect(analysis.durationSeconds).toBeCloseTo(1)
  const muted = render('muted.webm', [...video, '-f','lavfi','-i','anullsrc=r=16000:cl=mono','-t','1','-c:v','libvpx-vp9','-c:a','libopus'])
  expect((await processRepairVideo({ bytes: muted, mime: 'video/webm;codecs=vp9,opus' })).narration).toBe('no_audio')
  const long = render('long.mp4', [...video, '-t','31','-c:v','libx264'])
  const audio = render('audio.webm', ['-f','lavfi','-i','sine=frequency=440','-t','1','-c:a','libopus'])
  for (const [rejected, mime] of [[bytes, 'video/webm'], [long, 'video/mp4'], [audio, 'video/webm']] as const) {
    await expect(processRepairVideo({ bytes: rejected, mime })).rejects.toMatchObject({ status: 415 })
  }
  expect(fetch).not.toHaveBeenCalled()
})

test.skipIf(!toolsInstalled)('keeps a valid clip reviewable when local speech recognition is unavailable', async () => {
  vi.stubEnv('LOCAL_WHISPER_MODEL', '')
  vi.stubGlobal('fetch', vi.fn())
  const bytes = render('sound.mp4', [...video, '-f','lavfi','-i','sine=frequency=440','-t','1','-c:v','libx264','-c:a','aac'])
  expect(await processRepairVideo({ bytes, mime:'video/mp4' })).toMatchObject({ narration: 'unavailable', draft: empty })
  expect(fetch).not.toHaveBeenCalled()
})

// Optional hardware QA: two locally synthesized narrators, real video codecs, and the installed Whisper model.
const asrAvailable = toolsInstalled && process.platform === 'darwin' && Boolean(process.env.LOCAL_WHISPER_MODEL)
test.skipIf(!asrAvailable).each([
  { lang: 'de', voice: 'Anna', text: 'Ich habe die Dichtung ausgetauscht. Der Wasserhahn tropft immer noch. Die Kartusche ist gerissen. Wir brauchen eine neue Kartusche. Bitte die Ersatzkartusche mitbringen.', work: 'replace_seal', result: 'needs_part' },
  { lang: 'en', voice: 'Samantha', text: 'I restarted the router. I tested it. It works again.', work: 'restart_router', result: 'fixed' },
  { lang: 'de', voice: 'Anna', text: 'Ich habe versucht, die Dichtung auszutauschen. Die Dichtung hat nicht gepasst. Ich werde eine neue Dichtung mitbringen.', work: 'try_seal_replacement', result: 'needs_part' },
  { lang: 'en', voice: 'Samantha', text: 'I tried to replace the seal. The replacement seal did not fit. I will bring the correct seal.', work: 'try_seal_replacement', result: 'needs_part' },
])('extracts a report from a real $lang narrated repair video', async ({ lang, voice, text, work, result }) => {
  const voicePath = join(workspace(), 'voice.aiff')
  execFileSync('say', ['-v', voice, '-r', '150', '-o', voicePath, text], { timeout: 12_000 })
  const bytes = render('visit.mp4', [...video, '-i', voicePath, '-shortest', '-c:v','libx264','-c:a','aac'])
  vi.stubGlobal('fetch', vi.fn())
  const stored = await sanitizePilotMedia(bytes, 'video/mp4', new AbortController().signal)
  const analysis = await processRepairVideo({ bytes: stored, mime: 'video/mp4', language: lang })
  expect(analysis.narration).toBe('extracted')
  expect(analysis.draft.result).toBe(result)
  expect(repairWorkIds(analysis.draft.workPerformed)).toContain(work)
  expect(fetch).not.toHaveBeenCalled()
}, 120_000)

test.skipIf(!asrAvailable)('reads a real spoken report from the end of a three-minute camera recording', async () => {
  const path = join(workspace(), 'last-words.aiff')
  execFileSync('say', ['-v', 'Samantha', '-r', '145', '-o', path, 'I restarted the router. I tested it. It works again.'])
  const bytes = render('long.mp4', ['-f', 'lavfi', '-i', 'color=c=gray:s=96x64:r=4:d=180', '-i', path,
    '-af', 'adelay=173000:all=1,apad=whole_dur=180', '-c:v', 'libx264', '-c:a', 'aac', '-t', '180'])
  const result = await processRepairVideo({ bytes, mime: 'video/mp4', durationSeconds: 180, language: 'en' })
  expect(result).toMatchObject({ durationSeconds: 180, narration: 'extracted', draft: { result: 'fixed', part: 'Router' } })
  expect(repairWorkIds(result.draft.workPerformed)).toContain('restart_router')
}, 120_000)

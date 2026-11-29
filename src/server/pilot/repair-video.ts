import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { CrewEvidencePhase } from '../../core/contracts/crew-evidence'
import { encodeWav } from '../../adapters/gradium/audio'
import { convert, createFfmpegRunner, pcmArgs, type InputMode } from '../../adapters/gradium/ffmpeg'
import { repairImportMaxSeconds } from '../../shared/repair-import'
import type { RepairVisualContext, RepairVisualReader } from './repair-visual'
import { createUploadValidator } from '../security/upload-validator'
import { clipDuration, InvalidMedia } from './media'

export interface RepairVideoDraft {
  workPerformed: string
  failureReason: string
  part: string
  nextAction: string
  result: 'fixed' | 'not_fixed' | 'needs_part' | 'no_access' | 'partial' | 'unknown'
}

export interface RepairVideoAnalysis {
  durationSeconds: number
  narration: 'extracted' | 'no_audio' | 'unavailable' | 'unrecognized'
  draft: RepairVideoDraft
  visual?: RepairVisualContext
}

export class RepairVideoError extends Error {
  constructor(readonly status: 408 | 413 | 415 | 503) { super('Repair video could not be processed') }
}

export const repairWorkLabels = {
  try_router_restart: { en: 'Tried to restart the router', de: 'Neustart des Routers versucht' },
  try_seal_replacement: { en: 'Tried to replace the seal', de: 'Austausch der Dichtung versucht' },
  try_cartridge_replacement: { en: 'Tried to replace the cartridge', de: 'Austausch der Kartusche versucht' },
  restart_router: { en: 'Restarted the router', de: 'Router neu gestartet' },
  replace_seal: { en: 'Replaced the seal', de: 'Dichtung ausgetauscht' },
  replace_cartridge: { en: 'Replaced the cartridge', de: 'Kartusche ausgetauscht' },
  tighten_connection: { en: 'Tightened the connection', de: 'Verbindung nachgezogen' },
  clean_filter: { en: 'Cleaned the filter', de: 'Filter gereinigt' },
  reset_boiler: { en: 'Reset the water heater', de: 'Warmwasserbereiter zurückgesetzt' },
  replace_battery: { en: 'Replaced the battery', de: 'Batterie ausgetauscht' },
  inspect_equipment: { en: 'Inspected the equipment', de: 'Ausstattung überprüft' },
  test_equipment: { en: 'Tested operation', de: 'Funktion getestet' },
  replace_component: { en: 'Replaced a component', de: 'Bauteil ausgetauscht' },
  clean_equipment: { en: 'Cleaned the equipment', de: 'Ausstattung gereinigt' },
} as const
export type RepairWorkId = keyof typeof repairWorkLabels
type Language = 'de' | 'en'
const workIds = Object.keys(repairWorkLabels) as RepairWorkId[]

/** Only exact catalogue labels can be reused as a learning signal after human review. */
export function repairWorkIds(workPerformed: string): RepairWorkId[] {
  const lines = new Set(workPerformed.split('\n').map(s => s.trim()))
  return workIds.filter(id => lines.has(repairWorkLabels[id].de) || lines.has(repairWorkLabels[id].en))
}

const maxBytes = 16 * 1024 * 1024
const validator = createUploadValidator({ maxUploadBytes: maxBytes })
const ffmpeg = createFfmpegRunner()
const runWhisper = promisify(execFile)
const emptyDraft = (): RepairVideoDraft => ({ workPerformed: '', failureReason: '', part: '', nextAction: '', result: 'unknown' })

// Match only known components. Captures and original narration are never interpolated into report fields.
const components = {
  cartridge: { re: /\b(?:cartridge|(?:misch|ersatz)?kartusche)\b/, de: 'Kartusche', en: 'Cartridge' },
  seal: { re: /\b(?:gasket|washer|seal|o[- ]?ring|(?:ersatz)?dichtung|dichtring|gummidichtung)\b/, de: 'Dichtung', en: 'Seal' },
  powerSupply: { re: /\b(?:power (?:supply|adapter)|netzteil)\b/, de: 'Netzteil', en: 'Power supply' },
  valve: { re: /\b(?:valve|ventil|eckventil|mischventil)\b/, de: 'Ventil', en: 'Valve' },
  filter: { re: /\b(?:filter|sieb)\b/, de: 'Filter', en: 'Filter' },
  battery: { re: /\b(?:batter(?:y|ies)|batterien?|akku)\b/, de: 'Batterie', en: 'Battery' },
  thermostat: { re: /\b(?:thermostat|temperaturregler)\b/, de: 'Thermostat', en: 'Thermostat' },
  pump: { re: /\b(?:pump|pumpe|umwalzpumpe)\b/, de: 'Pumpe', en: 'Pump' },
  hose: { re: /\b(?:hose|schlauch|anschlussschlauch)\b/, de: 'Schlauch', en: 'Hose' },
  heatingElement: { re: /\b(?:heating element|heizelement|heizstab)\b/, de: 'Heizelement', en: 'Heating element' },
  router: { re: /\b(?:router|modem)\b/, de: 'Router', en: 'Router' },
} as const
const parts = Object.values(components)
export function repairPartLabel(text: string): { de: string; en: string } | undefined {
  const value = text.trim()
  const part = parts.find(p => p.de === value || p.en === value)
  return part && { de: part.de, en: part.en }
}

const replace = /\b(?:replaced|changed|swapped|getauscht|ausgetauscht|ersetzt|gewechselt)\b/
const clean = /\b(?:cleaned|gereinigt|gesaubert|entkalkt)\b/
const restart = /\b(?:restarted|rebooted|reset|zuruckgesetzt|neu gestartet|neugestartet)\b/

// Planned, conditional, negated or attributed work must never silently become performed work.
const future = /\b(?:will|should|would|must|need(?:s)? to|plan(?:ned)? to|going to|have to|has to|please|next step|tomorrow|next visit|muss|mussen|soll(?:te[n]?)?|werde[n]?|wird|wurde[n]? gerne|bitte|als nachstes|beim nachsten|morgen)\b/
const uncertainty = /\b(?:if|whether|maybe|might|perhaps|probably|possibly|unclear|unsure|uncertain|think|suspect|hope|seems?|apparently|not sure|don't know|do not know|unable to confirm|cannot confirm|could not confirm|couldn't confirm|can you confirm|wenn|falls|vielleicht|eventuell|vermutlich|wahrscheinlich|unklar|unsicher|glaube|vermute|hoffe|scheint|weiss nicht|ob)\b/
const attributed = /\b(?:guest|tenant|landlord|gast|mieter(?:in)?|vermieter(?:in)?)\b.{0,24}\b(?:said|told|reported|tried|had|has|restarted|replaced|sagt|meint|sagte|meldet|hat(?:te)?)\b/
const negative = /\b(?:no|not|never|cannot|can't|couldn't|don't|didn't|isn't|wasn't|nicht|nie|kein(?:e[nmrs]?)?|konnte nicht)\b/
const attemptedOnly = /\b(?:tried to|attempted to|versucht)\b/
const alreadyOrdered = /\b(?:ordered|bestellt)\b/
const noAccess = /\b(?:no access|access (?:was )?denied|(?:could not|couldn't|cannot|can't|unable to) (?:get in|enter|access the (?:flat|unit|apartment))|kein(?:en)? (?:zugang|zutritt)|(?:nicht|niemand) (?:rein(?:gekommen)?|hereingelassen)|zutritt (?:war |wurde )?verweigert)\b/
const needsPart = /\b(?:spare (?:part|parts)|replacement|ersatzteil|ersatzteile|ersatz)\b.{0,30}\b(?:missing|needed|required|unavailable|not available|fehlt|fehlen|benotigt|notig|bestell\w*)\b|\b(?:need(?:s|ed)?|require[sd]?|waiting for|awaiting|order(?:ed)?|bring|brauche[n]?|benotig\w*|warte[n]? auf)\b.{0,32}\b(?:replacement|spare|new|ersatz\w*|neue[nmrs]?)\b|\b(?:part|teil|ersatzteil)\b.{0,22}\b(?:not in stock|out of stock|nicht (?:vorhanden|auf lager|dabei)|fehlt)\b/
const damage = /\b(?:worn(?: out)?|cracked|damaged|broken|split|verschlissen|defekt|beschadigt|gerissen|gebrochen|sprode|abgenutzt)\b/
const incompatible = /\b(?:wrong (?:part|size)|(?:doesn't|didn't|does not|did not) fit|incompatible|falsch\w* (?:teil|grosse)|pass(?:t|te) nicht|nicht gepasst|inkompatibel)\b/
const obstruction = /\b(?:clogged|blocked|blockiert|verstopft|verkalkt)\b/
const stillLeaks = /\b(?:still (?:drips?|leaks?|dripping|leaking)|(?:drips?|leaks?) (?:persist\w*|continue\w*)|(?:tropft|leckt) (?:immer noch|weiter(?:hin)?)|(?:immer noch|weiterhin) (?:undicht|tropft|leckt))\b/
const stillBroken = /\b(?:not (?:yet )?(?:fixed|resolved|repaired|working)|(?:did not|didn't|does not|doesn't) (?:work|help)|(?:still|remains?) (?:broken|offline|cold)|(?:could not|couldn't|cannot|can't) (?:fix|repair)|nicht (?:behoben|gelost|repariert)|(?:geht|funktioniert) (?:immer noch |weiterhin )?nicht|(?:immer noch|weiterhin) (?:kalt|kaputt|offline)|nicht geholfen)\b/
const fixed = /\b(?:problem (?:is |was )?(?:fixed|resolved)|(?:it|everything|the (?:tap|router|heater|repair)) (?:is fixed|works (?:again|now)|is working (?:again|now))|(?:now|again) (?:works|working)|(?:leak|drip) (?:has )?stopped|no (?:more (?:leaks?|drips?)|longer (?:drips?|leaks?))|(?:problem|fehler) (?:ist |wurde )?(?:behoben|gelost)|(?:funktioniert|lauft|geht) (?:jetzt |nun )?wieder|(?:tropft|leckt) nicht mehr|(?:ist|halt) (?:jetzt|wieder) dicht)\b/
const partial = /\b(?:partially (?:fixed|repaired|working)|temporary (?:fix|repair)|provisional repair|teilweise (?:behoben|repariert)|provisorisch (?:behoben|repariert|abgedichtet))\b/
const forbiddenPersonal = /\b(?:password|passwort|kennwort|door code|zugangscode|turcode|telefonnummer|phone number|email address|e-mail-adresse)\b/

function performed(clause: string): RepairWorkId[] {
  if (future.test(clause) || uncertainty.test(clause) || negative.test(clause) || attributed.test(clause) || /\bwollte\b/.test(clause)) return []
  if (attemptedOnly.test(clause)) {
    if (components.router.re.test(clause) && /restart|reset|neu zu starten|neu starten|neustart/.test(clause)) return ['try_router_restart']
    if (/replac|chang|swap|tausch|ersetz|wechsel/.test(clause)) {
      if (components.seal.re.test(clause)) return ['try_seal_replacement']
      if (components.cartridge.re.test(clause)) return ['try_cartridge_replacement']
    }
    return []
  }
  const ids: RepairWorkId[] = []
  if (restart.test(clause)) {
    if (/\b(?:router|modem)\b/.test(clause)) ids.push('restart_router')
    if (/\b(?:boiler|water heater|therme|warmwasserbereiter|durchlauferhitzer)\b/.test(clause)) ids.push('reset_boiler')
  }
  if (replace.test(clause)) {
    if (components.seal.re.test(clause)) ids.push('replace_seal')
    else if (components.cartridge.re.test(clause)) ids.push('replace_cartridge')
    else if (components.battery.re.test(clause)) ids.push('replace_battery')
    else if (parts.some(p => p.re.test(clause)) || /\b(?:component|part|bauteil|teil)\b/.test(clause)) ids.push('replace_component')
  }
  if (clean.test(clause)) ids.push(components.filter.re.test(clause) ? 'clean_filter' : 'clean_equipment')
  if (/\b(?:tightened|festgezogen|nachgezogen)\b/.test(clause) && /\b(?:connection|fitting|nut|joint|hose|anschluss|verbindung|verschraubung|mutter|schlauch)\b/.test(clause)) ids.push('tighten_connection')
  if (/\b(?:inspected|checked|untersucht|uberpruft|inspiziert|gepruft)\b/.test(clause)) ids.push('inspect_equipment')
  if (/\b(?:tested|function test completed|getestet|funktionstest durchgefuhrt)\b/.test(clause)) ids.push('test_equipment')
  return ids
}

const actions = [
  { re: /\b(?:order|bestellen|bestellt werden)\b/, en: 'Order the replacement part', de: 'Ersatzteil bestellen', part: true },
  { re: /\b(?:bring|mitbringen|mitzubringen|bringe[n]?\b.{0,45}\bmit)\b/, en: 'Bring the replacement part', de: 'Ersatzteil mitbringen', part: true },
  { re: /\b(?:install|replace|einbauen|tauschen|austauschen|ersetzen|wechseln)\b/, en: 'Install the replacement part', de: 'Ersatzteil einbauen', part: true },
  { re: /\b(?:return|revisit|come back|follow[- ]?up visit|another visit|noch(?:mal| einmal) kommen|wiederkommen|wieder kommen|komme[n]?\b.{0,22}\b(?:wieder|zuruck)|folgetermin|zweite[rn]? termin)\b/, en: 'Arrange a follow-up visit', de: 'Folgetermin vereinbaren', part: false },
  { re: /\b(?:arrange|confirm|reschedule|vereinbaren|klaren|abstimmen)\b/, en: 'Arrange access', de: 'Zutritt absprechen', part: false, access: true },
  { re: /\b(?:call|contact|beauftragen|rufen|anrufen)\b.{0,25}\b(?:plumber|electrician|specialist|klempner|elektriker|fachbetrieb)|\b(?:klempner|elektriker|fachbetrieb)\b.{0,25}\b(?:beauftragen|rufen|anrufen)\b/, en: 'Contact the specialist', de: 'Fachbetrieb kontaktieren', part: false },
] as const

/** No text from the recording escapes this function. Unknown findings stay empty for the technician. */
export function extractRepairDraft(narration: string, language = 'en'): RepairVideoDraft {
  const loc: Language = language.toLowerCase().startsWith('de') ? 'de' : 'en'
  const text = narration.slice(0, 20_000).toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/ß/g, 'ss').replace(/[’‘]/g, "'")
  const clauses = text.replace(/\bversucht\s*,\s*/g, 'versucht ').split(/[.!?;,\n]+|\b(?:but|aber|jedoch|however|and|und)\b/)
  const draft = emptyDraft()
  const work = new Set<RepairWorkId>(), next = new Set<string>(), reasons = new Set<string>()
  let partRank = 0
  for (const segment of clauses) {
    const c = segment.trim()
    if (!c || forbiddenPersonal.test(c) || attributed.test(c) || uncertainty.test(c)) continue
    for (const id of performed(c)) work.add(id)
    const part = parts.find(p => p.re.test(c))
    const neg = negative.test(c)
    const pendingPart = needsPart.test(c) && !/\b(?:(?:don't|do not|never) (?:need|order|bring|require)|no longer need|kein(?:e[nmrs]?)?\s+(?:neue\w*|ersatz\w*)|brauche[n]? (?:wir )?nicht|nicht mehr (?:notig|benotigt)|nicht (?:mehr )?bestellen)\b/.test(c)
    const damaged = !neg && damage.test(c)
    const wrongPart = incompatible.test(c)
    const rank = pendingPart || wrongPart ? 3 : damaged ? 2 : 1
    if (part && rank > partRank) { draft.part = part[loc]; partRank = rank }

    if (noAccess.test(c)) {
      draft.result = 'no_access'
      reasons.add(loc === 'de' ? 'Kein Zutritt vor Ort' : 'Could not access the property')
    } else if (pendingPart || wrongPart) {
      draft.result = 'needs_part'
      reasons.add(wrongPart ? (loc === 'de' ? 'Ersatzteil passt nicht' : 'Replacement part does not fit')
        : (loc === 'de' ? 'Ersatzteil erforderlich' : 'Replacement part needed'))
    } else if (partial.test(c) && !neg) {
      if (draft.result !== 'needs_part' && draft.result !== 'no_access') draft.result = 'partial'
    } else if (stillLeaks.test(c) || stillBroken.test(c)) {
      if (!['needs_part','no_access','partial'].includes(draft.result)) draft.result = 'not_fixed'
    } else if (!future.test(c) && fixed.test(c) && (!neg || /no (?:more|longer)|nicht mehr/.test(c))) {
      if (!['needs_part','no_access','partial'].includes(draft.result)) draft.result = 'fixed'
    }
    if (damaged) reasons.add(loc === 'de' ? 'Bauteil beschädigt oder verschlissen' : 'Component damaged or worn')
    if (obstruction.test(c) && !neg) reasons.add(loc === 'de' ? 'Bauteil blockiert oder zugesetzt' : 'Component blocked or clogged')
    if (stillLeaks.test(c)) reasons.add(loc === 'de' ? 'Undichtigkeit besteht weiterhin' : 'Leak persists')
    for (const action of actions) {
      if (!action.re.test(c) || (neg && !pendingPart) || (action.part && !part && !/\b(?:parts?|replacement|spare|ersatzteil\w*)\b/.test(c))) continue
      if ('access' in action && !/\b(?:access|zugang|zutritt)\b/.test(c)) continue
      if (alreadyOrdered.test(c) && !future.test(c)) continue
      if (future.test(c) || pendingPart || /^(?:order|bring|install|replace|arrange|return|contact|bitte)\b/.test(c) || /\b(?:folgetermin|follow[- ]?up visit)\b/.test(c)) next.add(action[loc])
    }
  }
  draft.workPerformed = Array.from(work, id => repairWorkLabels[id][loc]).join('\n')
  draft.failureReason = [...reasons].join('\n')
  draft.nextAction = [...next].join('\n')
  return draft
}

function checkAbort(signal: AbortSignal) {
  if (signal.aborted) throw new RepairVideoError(408)
}

/** Whisper can skip speech after minutes of silence. Keep a full second of every digitally silent pause. */
function shortenDigitalSilence(pcm: Uint8Array): Uint8Array {
  const quarterSecond = 8_000 // bytes at 16 kHz, mono, signed 16-bit
  let silentBlocks = 0
  let written = 0
  for (let pos = 0; pos < pcm.length; pos += quarterSecond) {
    const block = pcm.subarray(pos, pos + quarterSecond)
    silentBlocks = block.every(byte => byte === 0) ? silentBlocks + 1 : 0
    if (silentBlocks > 4) continue
    if (written !== pos) pcm.copyWithin(written, pos, pos + block.length)
    written += block.length
  }
  return pcm.subarray(0, written)
}

/** The CLI prints the transcript only to this process' stdout. No Whisper output-file flags. */
async function transcribePcm(pcm: Uint8Array, language: string | undefined, signal: AbortSignal) {
  const model = process.env.LOCAL_WHISPER_MODEL?.trim()
  if (!model) throw new Error('Local recognizer unavailable')
  const hint = language?.toLowerCase().split('-')[0]
  const dir = await mkdtemp(join(tmpdir(), 'arbio-repair-'))
  const wav = encodeWav(pcm, 16_000)
  try {
    // A named input lets both older and newer versions print to stdout without selecting a file output.
    const path = join(dir, 'audio.wav')
    await writeFile(path, wav, { mode: 0o600, signal })
    const { stdout } = await runWhisper(process.env.LOCAL_WHISPER_BIN || 'whisper-cli', [
      '-m', model, '-l', hint === 'de' || hint === 'en' ? hint : 'auto', '-ng', '-np', '-nt', '-f', path,
    ], { signal, timeout: 90_000, killSignal: 'SIGKILL', maxBuffer: 256_000, env: { PATH: process.env.PATH, LC_ALL: 'C' } })
    return stdout.trim()
  } finally {
    wav.fill(0)
    await rm(dir, { recursive: true, force: true })
  }
}

interface RepairVideoInput {
  /** Only a scoped work-visit submission retains a reservation-redacted speech description. */
  onTranscript?(text: string): void
  bytes: Uint8Array
  mime: string
  language?: string
  workPhase?: CrewEvidencePhase
  signal?: AbortSignal
  /** Only the duration measured by the server's repair importer. */
  durationSeconds?: number
  visual?: RepairVisualReader
  mayAnalyzeFrame?: () => boolean | Promise<boolean>
}

async function analyzeNarration(input: RepairVideoInput, durationSeconds: number, signal: AbortSignal): Promise<Pick<RepairVideoAnalysis, 'narration' | 'draft'>> {
  let pcm: Uint8Array | undefined
  try {
    checkAbort(signal)
    // Phone MP4s put their index after the media. Cache seeks on stdin otherwise stop after 64 KiB.
    function audioArgs(mode: InputMode) {
      const args = pcmArgs(mode, 16_000, durationSeconds)
      return mode === 'cache' ? ['-read_ahead_limit', String(input.bytes.byteLength), ...args] : args
    }
    const decoded = await convert(ffmpeg, input.bytes, audioArgs, { timeoutMs: 15_000, maxOutputBytes: 32_000 * Math.ceil(durationSeconds + 1), signal })
    pcm = decoded.output
    checkAbort(signal)
    if (!decoded.hasAudioTrack || !pcm.length || !pcm.some(sample => sample !== 0)) return { narration: 'no_audio', draft: emptyDraft() }
    const text = await transcribePcm(durationSeconds > 30 ? shortenDigitalSilence(pcm) : pcm, input.language, signal)
    checkAbort(signal)
    input.onTranscript?.(text)
    const draft = extractRepairDraft(text, input.language)
    const recognized = draft.result !== 'unknown' || Boolean(draft.workPerformed || draft.failureReason || draft.part || draft.nextAction)
    return { narration: recognized ? 'extracted' : 'unrecognized', draft }
  } catch {
    checkAbort(signal)
    return { narration: 'unavailable', draft: emptyDraft() }
  } finally { pcm?.fill(0) }
}

export async function processRepairVideo(input: RepairVideoInput): Promise<RepairVideoAnalysis> {
  const signal = input.signal ?? new AbortController().signal
  checkAbort(signal)
  const mime = input.mime.split(';')[0].trim().toLowerCase()
  const checked = validator.validate({ bytes: input.bytes, declaredMime: mime, kind: 'video' })
  if (!checked.ok) throw new RepairVideoError(checked.reason === 'too_large' ? 413 : 415)
  if (checked.mime !== mime || (mime !== 'video/mp4' && mime !== 'video/webm')) throw new RepairVideoError(415)
  let durationSeconds: number
  try {
    durationSeconds = input.durationSeconds ?? await clipDuration(Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength), mime, signal)
  } catch (error) {
    checkAbort(signal)
    throw new RepairVideoError(error instanceof InvalidMedia && error.status === 503 ? 503 : 415)
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > repairImportMaxSeconds) throw new RepairVideoError(415)
  const unavailable: RepairVisualContext = { status: 'unavailable', observations: [] }
  const reader = input.visual
  const [narration, visual] = await Promise.all([
    analyzeNarration(input, durationSeconds, signal),
    reader
      ? Promise.resolve().then(() => reader({ bytes: input.bytes, mime, durationSeconds, language: input.language, workPhase: input.workPhase, signal, mayAnalyzeFrame: input.mayAnalyzeFrame })).catch(() => unavailable)
      : unavailable,
  ])
  checkAbort(signal)
  return { durationSeconds, ...narration, visual }
}

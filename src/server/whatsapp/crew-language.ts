import type { ContractorOutcome, CrewAction, HttpDeps, PerceptionModel, TicketState } from '@core/contracts'
import type { z } from 'zod'
import { interpretContractorText } from '../../adapters/mock/contractor'
import { crewActionSchema } from '../crew/submit-action'
import type { arrivalCommand } from '../crew/arrival'
import { attributeVocabulary, operatingLanguageOf, timezoneOf } from '../engine/io/lookup'
import { redactOutside, staysOfCases } from '../engine/io/redact'
import { localNow } from '../engine/io/time'

export type Command =
  | { kind: 'arrival'; plan: z.infer<typeof arrivalCommand>['plan'] }
  | { kind: 'action'; action: CrewAction }
  | { kind: 'question'; text: string }
const spokenNumbers = new Map<string, number>()
const units = [
  'null',
  'eins',
  'zwei',
  'drei',
  'vier',
  'fünf',
  'sechs',
  'sieben',
  'acht',
  'neun',
  'zehn',
  'elf',
  'zwölf',
  'dreizehn',
  'vierzehn',
  'fünfzehn',
  'sechzehn',
  'siebzehn',
  'achtzehn',
  'neunzehn',
]
units.forEach((word, n) => spokenNumbers.set(word, n))
for (const [i, tens] of [
  'zwanzig',
  'dreißig',
  'vierzig',
  'fünfzig',
  'sechzig',
  'siebzig',
  'achtzig',
  'neunzig',
].entries()) {
  spokenNumbers.set(tens, 20 + 10 * i)
  for (let n = 1; n <= 9; n++) spokenNumbers.set((n === 1 ? 'ein' : units[n]) + 'und' + tens, 20 + 10 * i + n)
}
function explicitCommand(text: string): Command | undefined {
  const s = text
    .trim()
    .replace(/[.!]+$/, '')
    .trim()
    .replace(/\p{L}+/gu, (word) => String(spokenNumbers.get(word.toLowerCase()) ?? word))
  if (/^(?:annehmen|ich (?:übernehme|nehme (?:den auftrag )?an)|accept)$/iu.test(s))
    return { kind: 'action', action: { kind: 'accept' } }
  if (/^(?:ablehnen|ich lehne (?:den auftrag )?ab|decline)$/iu.test(s))
    return { kind: 'action', action: { kind: 'decline' } }
  if (/^(?:(?:ich bin (?:jetzt )?)?vor ort|angekommen|arrived)$/iu.test(s))
    return { kind: 'arrival', plan: { kind: 'arrived' } }
  const eta =
    /^(?:(?:ich (?:bin|komme)|ankunft|eta)\s+)?(?:in\s+)?(\d{1,4})\s*(?:bis|to|und|[-–])\s*(\d{1,4})\s*(?:minuten|minutes|min)(?:\s+(?:da|vor ort|an))?$/iu.exec(
      s,
    )
  if (eta && +eta[2]! > +eta[1]! && +eta[2]! <= 1440)
    return { kind: 'arrival', plan: { kind: 'window', earliest: +eta[1]!, latest: +eta[2]! } }
  const by = /^(?:rückmeldung|update|ich melde mich)\s+in\s+(\d{1,4})\s*(?:minuten|minutes|min)$/iu.exec(s)
  if (by && +by[1]! > 0 && +by[1]! <= 1440) return { kind: 'arrival', plan: { kind: 'callback', minutes: +by[1]! } }
  const report = /^bericht (teilweise|kein zutritt|ersatzteil|erledigt):\s*(.{3,500})$/iu.exec(text.trim())
  if (report) {
    const outcomes: Record<string, ContractorOutcome> = {
      teilweise: 'partial',
      'kein zutritt': 'no_access',
      ersatzteil: 'needs_part',
      erledigt: 'done',
    }
    return {
      kind: 'action',
      action: { kind: 'report', outcome: outcomes[report[1]!.toLowerCase()]!, note: report[2]! },
    }
  }
  const question = /^(?:frage|question)\s*[: ,]\s*(.{3,500})$/iu.exec(text.trim())
  if (question) return { kind: 'question', text: question[1]! }
  if (text.trim().endsWith('?') && text.trim().length >= 4 && text.trim().length <= 500)
    return { kind: 'question', text: text.trim() }
}

export type CrewInterpreter = PerceptionModel['interpretContractorMessage']
export const asksStatus = (s: string) =>
  /^(?:status|(?:wie|was) ist (?:denn |gerade )?(?:der (?:aktuelle |derzeitige )?|mein )(?:stand|status)(?: (?:meines|des|von meinem|vom|zum) (?:auftrags?|einsatz(?:es)?))?|wie (?:steht es um|läuft) (?:meinen?|den) (?:auftrag|einsatz)|(?:kannst du mir |bitte )?(?:den (?:aktuellen )?)(?:stand|status) (?:sagen|nennen)|gibt es (?:schon )?neuigkeiten(?: zum (?:auftrag|einsatz))?|(?:what(?:'s| is)|how is) (?:the |my )?(?:job |work )?(?:status|progress)(?: of my job)?)\s*[?!.]*$/iu.test(
    s.trim(),
  )
export const asksJobs = (s: string) =>
  /^(?:auftr(?:äge|aege)|jobs|hilfe|help|meine aufträge|welche (?:einsätze|aufträge) (?:habe ich|sind (?:für mich )?offen)|was (?:liegt|steht) (?:für mich )?an|what are my jobs)\s*[?!.]*$/iu.test(
    s.trim(),
  )
export const agreement =
  /^(?:ja(?:[, ]+(?:genau|so stimmt(?:'s| es)|das stimmt|bitte|passt|stimmt))?|genau|stimmt|passt(?: so)?|yes(?:[, ]+exactly)?|confirmed)[.! ]*$/iu

export function crewText(deps: HttpDeps, t: TicketState, text: string) {
  if (!deps.redactor) throw Error('Crew redaction unavailable')
  const stays = staysOfCases(deps.engine.world(), t.caseIds)
  if (t.scope.level === 'reservation') stays.push(t.scope.reservationId)
  return redactOutside(text, { directory: deps.directory, redactor: deps.redactor }, stays)
}

export async function readCrewCommand(
  deps: HttpDeps,
  t: TicketState,
  text: string,
  interpret?: CrewInterpreter,
): Promise<Command | undefined> {
  if (!text.trim() || text.length > 1500 || agreement.test(text)) return
  const explicit = explicitCommand(text)
  if (explicit) return explicit
  const timezone = timezoneOf(deps.directory, t.scope.buildingId)
  const safe = crewText(deps, t, text)
  const input = {
    text: safe,
    ticket: { title: crewText(deps, t, t.title), team: t.team, status: t.status },
    timezone,
    nowLocal: localNow(deps.clock.now(), timezone),
    language: operatingLanguageOf(deps.directory, t.scope.buildingId),
    attributeKeys: attributeVocabulary(
      deps.directory,
      deps.playbooks,
      t.scope.level === 'building' ? undefined : t.scope.unitId,
    ),
  }
  let result
  try {
    result = await (interpret ?? interpretContractorText)(input)
  } catch {
    result = interpretContractorText(input)
  }
  if (result && ['other', 'schedule', 'accept'].includes(result.intent) && !result.suspectedInjection) {
    // The shared local interpreter recognises “kann nicht kommen”; a day can separate those words in a polite refusal.
    const refusal =
      /\b(kann|können)\s+(?:heute|morgen)\s+(?:leider\s+)?nicht\s+(kommen|übernehmen|einspringen)[.!\s]*$/iu
    if (refusal.test(safe)) result = interpretContractorText({ ...input, text: safe.replace(refusal, '$1 nicht $2') })
  }
  if (!result || result.suspectedInjection || !Number.isFinite(result.confidence)) return
  // A price or a conditional commitment requires an operator before it can book or finish work.
  if (
    result.details.costEstimate ||
    /(?:[€$£]|\b(?:euro|eur|chf|gbp|usd|dollars?|zuschlag|aufpreis|anfahrtspauschale|surcharge|wenn|falls|sofern|vorausgesetzt|aber nur|nur gegen|nur bei|es sei denn|unter der bedingung|provided|as long as|if|unless)\b)/iu.test(
      text,
    )
  )
    return { kind: 'question', text: safe }
  if (result.intent === 'question') return { kind: 'question', text: safe }
  if (result.confidence < 0.65) return
  if (result.intent === 'accept' && /\b(?:nicht|kein(?:e[nsrm]?)?|not|no|never|cannot|can't)\b/iu.test(text)) return
  if (result.intent === 'accept' || result.intent === 'decline')
    return { kind: 'action', action: { kind: result.intent } }
  if (
    result.intent === 'schedule' &&
    result.window &&
    crewActionSchema.safeParse({ kind: 'schedule', window: result.window }).success
  )
    return { kind: 'action', action: { kind: 'schedule', window: result.window } }
  if (
    result.intent === 'report' &&
    result.outcome &&
    crewActionSchema.safeParse({ kind: 'report', outcome: result.outcome, note: safe }).success
  ) {
    if (
      result.outcome === 'done' &&
      /\b(?:nicht|noch nicht|not|isn't|wasn't|never)\s+(?:ganz |completely |yet )?(?:fertig|erledigt|repariert|behoben|done|fixed|finished)\b/iu.test(
        text,
      )
    )
      return
    return { kind: 'action', action: { kind: 'report', outcome: result.outcome, note: safe } }
  }
}

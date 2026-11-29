import { CASE_CATEGORIES } from '@core/contracts'
import type {
  ContactCallReview,
  ContactCallTask,
  HttpDeps,
  PerceptionModel,
  QuestionState,
  TicketState,
} from '@core/contracts'
import { redactOutside, staysOfCases } from '../engine/io/redact'
import { localNow } from '../engine/io/time'

export type ContactTurn = { speaker: 'staff' | 'contact'; text: string; uncertain?: boolean }
export type ReadContact = PerceptionModel['interpretExternalMessage']

/** Keep quoted words separate from the proposed action. Speakerphone audio has no verified speaker labels. */
export async function proposeContactFollowUp(
  deps: HttpDeps,
  read: ReadContact,
  question: QuestionState,
  ticket: TicketState,
  task: ContactCallTask,
  turns: (string | ContactTurn)[],
  lang: 'de' | 'en',
): Promise<ContactCallReview | undefined> {
  if (!deps.redactor) return
  const world = deps.engine.world()
  const stays = staysOfCases(world, question.caseIds)
  const speech = turns
    .flatMap((turn) => {
      const text = typeof turn === 'string' ? turn : turn.text
      const speaker = typeof turn === 'string' ? 'room' : turn.speaker
      return text
        .split(/(?<=[!?])\s+|(?<!\b(?:ca|am|um|\d{1,2})\.)(?<=\.)\s+(?=\p{Lu})|\n+/u)
        .map((line) => ({ speaker, text: line.trim(), uncertain: typeof turn !== 'string' && !!turn.uncertain }))
    })
    .filter((turn) => turn.text.length >= 2)
    .slice(-100)
    .map((turn) => ({
      ...turn,
      text: redactOutside(turn.text, { directory: deps.directory, redactor: deps.redactor! }, stays),
    }))
  const lines = speech
    .filter((t) => t.speaker !== 'staff')
    .map((t) => t.text)
    .filter(
      (line) =>
        line.length >= 2 &&
        !/^(?:hallo|hello|danke|vielen dank|thank you|guten tag|auf wiederhören|tschüss|bye|goodbye)[\s.!?,]*$/iu.test(
          line,
        ),
    )
  if (!lines.length) return
  const context = speech
    .map((t) => (t.speaker === 'room' ? t.text : '[' + t.speaker + '] ' + t.text))
    .join('\n')
    .slice(-12000)
  const timezone = deps.directory.getBuilding(ticket.scope.buildingId)?.timezone ?? 'Europe/Berlin'
  const category = world.cases[question.caseIds[0]!]?.category
  const signal = await read({
    text: redactOutside(context, { directory: deps.directory, redactor: deps.redactor }, stays),
    partyRole: task.kind === 'building_management' ? 'building_management' : 'staff',
    nowLocal: localNow(deps.clock.now(), timezone),
    timezone,
    openCategories: CASE_CATEGORIES.filter((c) => c === category),
  }).catch(() => undefined)
  const de = lang === 'de'
  const words = (german: string, english: string) => (de ? german : english)
  const relevant =
    /\b(?:termin|zeitfenster|uhr|einsatz|zuständig|behoben|visit|engineer|fixed|schedule)\b|\b\d{1,2}:\d{2}\b|techniker|monteur|repar|beauftragt|rückruf|zurückrufen|technician|appoint|call back|confirm|dispatch|übernehm|wieder (?:warm|in betrieb)|warmwasser|heizung|working again|water is back/iu
  const cautious =
    /\b(?:nein(?!,? (?:gern|kein problem))|no(?! problem)|abgesagt|stattdessen|unbestätigt|cancelled|correction|korrektur|widersprech)\b|(?:noch |bisher )?kein(?:e[nr]?)? (?:termin|zeitfenster|zusage)|nicht (?:bestätigt|beauftragt|sicher|kommen|möglich)|(?:klappt|geht) (?:doch )?nicht|weiß (?:ich |es )?nicht|not (?:confirmed|sure)|cannot confirm/iu
  // A short yes or no can answer a concrete preceding question. A question by itself promises nothing.
  const room = turns.every((turn) => typeof turn === 'string')
  if (
    room &&
    !lines.some((line) =>
      /komm|schick|repar|beauftragt|behoben|bestätig|termin|unterwegs|einsatz|wieder (?:in betrieb|warm|funktion)|rückruf|zurückruf|dispatch|confirm|fixed|arriv|engineer|technician|appoint|schedul|call back|working again|water is back|on the way|visit|schlagen|vorschlag/i.test(
        line,
      ),
    )
  )
    return
  const affirmative = /^(?:ja|genau|einverstanden|das passt|yes|agreed|that works)\b/iu
  const paired = new Set<string>()
  for (let i = 1; i < speech.length; i++) {
    const previous = speech[i - 1]!,
      reply = speech[i]!
    if (
      reply.speaker !== 'staff' &&
      previous.speaker !== 'contact' &&
      /\?\s*$/u.test(previous.text) &&
      relevant.test(previous.text) &&
      (affirmative.test(reply.text) || cautious.test(reply.text))
    ) {
      paired.add(previous.text)
      paired.add(reply.text)
    }
  }
  if (
    !paired.size &&
    !lines.some((line) => !/\?\s*$/u.test(line) && relevant.test(line)) &&
    !(lines.some((line) => relevant.test(line)) && lines.some((line) => cautious.test(line)))
  )
    return
  const evidence = [
    ...new Set(
      speech
        .filter(
          (t) => paired.has(t.text) || (t.speaker !== 'staff' && (relevant.test(t.text) || cautious.test(t.text))),
        )
        .map((t) => t.text),
    ),
  ].slice(-3)
  if (!evidence.length) return
  const decisive = evidence.at(-1)!
  if (signal?.suspectedInjection) return
  const discussed = evidence.join(' ')
  // Quote only a time spoken on the call, without translating an offer into an approved visit.
  const timeExpression =
    /(?<![\p{L}\p{N}])(?:(?:heute|morgen|übermorgen|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s+)?(?:(?:um|gegen|at|around)\s+)?(?:(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*(?:uhr|am|pm))?|(?:[01]?\d|2[0-3])\.[0-5]\d\s*(?:uhr|am|pm)|(?:[0-2]?\d|ein|zwei|drei|vier|fünf|sechs|sieben|acht|neun|zehn|elf|zwölf|dreizehn|vierzehn|fünfzehn|sechzehn|siebzehn|achtzehn|neunzehn|zwanzig)\s+uhr|[1-9]\d?\s*(?:am|pm))\b/giu
  const times = [...discussed.matchAll(timeExpression)].map((match) => match[0])
  const window = discussed.match(
    /\b(?:(?:zwischen|von|between|from)\s+(?:[01]?\d|2[0-3])(?:[:.][0-5]\d)?(?:\s*(?:uhr|am|pm))?\s+(?:und|bis|and|to)|(?:[01]?\d|2[0-3])\s+bis)\s+(?:[01]?\d|2[0-3])(?::[0-5]\d(?:\s*(?:uhr|am|pm))?|(?:\.[0-5]\d)?\s*(?:uhr|am|pm))\b/iu,
  )?.[0]
  const time = window ?? times.at(-1)
  const followUp =
    category === 'hot_water'
      ? words('ob wieder warmes Wasser läuft', 'that hot water is back')
      : category === 'heating'
        ? words('ob die Heizung wieder funktioniert', 'that the heating works again')
        : words('ob das Problem behoben ist', 'that service is restored')
  let nextStep: string
  if (
    /\?\s*$/u.test(decisive) ||
    speech.some((turn) => turn.uncertain && evidence.includes(turn.text)) ||
    evidence.some((line) => cautious.test(line)) ||
    signal?.intent === 'refusal' ||
    signal?.intent === 'out_of_office'
  ) {
    nextStep = words(
      'Eine verbindliche Rückmeldung einholen und die betroffenen Gäste über den offenen Stand informieren.',
      'Ask for a firm update and let affected guests know what is still open.',
    )
  } else if (
    /\b(behoben|repariert|wieder in betrieb|wieder warm|fixed|repaired|working again|water is back)\b/iu.test(
      decisive,
    ) &&
    !/nicht|noch|not |if |wenn /iu.test(decisive)
  ) {
    nextStep = words(
      'Bei den betroffenen Gästen prüfen, ob das Problem behoben ist. Danach über den Abschluss entscheiden.',
      'Check with affected guests that service is restored before closing the ticket.',
    )
  } else if (
    time &&
    (window ? !discussed.replace(window, '').match(timeExpression) : times.length === 1) &&
    !/\b(oder|entweder|or|if|falls|vielleicht|maybe)\b/iu.test(discussed)
  ) {
    nextStep = words(
      'Den genannten Termin (' +
        time +
        ') mit dem Kontakt bestätigen und den Gästen mitteilen. Nach dem Einsatz prüfen, ' +
        followUp +
        '.',
      'Confirm the time discussed (' +
        time +
        ') with the contact and update the guests. After the visit, check ' +
        followUp +
        '.',
    )
  } else if (
    signal?.intent === 'availability_offer' ||
    /\buhr\b|\b\d{1,2}:\d{2}\b|zeitfenster|\btermin\b|appointment|o.clock/iu.test(decisive)
  ) {
    nextStep = words(
      'Das im Gespräch genannte Zeitfenster mit dem Kontakt bestätigen und anschließend den betroffenen Gästen mitteilen.',
      'Confirm the time window discussed with the contact, then share it with affected guests.',
    )
  } else if (
    signal?.intent === 'status_update' ||
    /beauftragt|unterwegs|übernehm|dispatched|on the way|techniker|technician/iu.test(decisive)
  ) {
    nextStep = words(
      'Den Stand des Einsatzes mit dem Kontakt abgleichen und den Gästen das nächste Update geben.',
      'Check the progress of the work with the contact and update affected guests.',
    )
  } else {
    nextStep = words(
      'Mit dem Kontakt den nächsten Schritt und einen Zeitpunkt für die Rückmeldung vereinbaren.',
      'Agree on the next action and a time for an update with the contact.',
    )
  }
  return { evidence: evidence.map((line) => line.slice(0, 360)), nextStep }
}

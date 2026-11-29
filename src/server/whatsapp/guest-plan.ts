import { createHash } from 'node:crypto'
import type { GuestPlanCard, PlanAsk, TimeWindow } from '../../core/contracts'
import { parseWindow, PLAN_ANSWERS } from '../../core/decision/reactions/plan'
import { addDays, localParts, zonedInstant } from '../../core/decision/time'

export interface PlanReplyDraft {
  v: 1
  planId: string
  version: number
  signature: string
  /** One explicitly selected answer per completed ask, in the proposed order. */
  answers: string[]
  step: 'ask' | 'confirm' | 'correct'
}
export type PlanPrompt = { kind: 'prompt'; text: string; draft: PlanReplyDraft } | { kind: 'web'; text: string }
export type PlanReply = PlanPrompt | { kind: 'confirm'; answers: Record<string, string> } | { kind: 'correct'; text: string }
const words = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/u, '')
    .replace(/\s+/gu, ' ')
    .trim()
const yes = new Set(['ja', 'yes', 'bestätigen', 'bestätige', 'confirm', 'ich bestätige', 'i confirm'])
const no = new Set(['nein', 'no', 'ändern', 'aendern', 'change', 'korrektur', 'correction'])
const key = /^[a-z0-9][a-z0-9_.-]{0,99}$/u

function usableZone(zone: string | undefined): string | undefined {
  if (!zone) return undefined
  try {
    return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

function when(window: TimeWindow, de: boolean, zone: string | undefined) {
  const timeZone = zone ?? 'UTC'
  const formatter = new Intl.DateTimeFormat(de ? 'de-DE' : 'en-GB', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  return formatter.formatRange(new Date(window.from), new Date(window.to)) + (zone ? '' : ' UTC')
}

function contained(inner: TimeWindow, outer: TimeWindow) {
  return Date.parse(outer.from) <= Date.parse(inner.from) && Date.parse(inner.to) <= Date.parse(outer.to)
}

function validAnswer(ask: PlanAsk, id: string, now: Date) {
  if (ask.kind !== 'presence_window') return ask.options?.some((option) => option.id === id) ?? false
  const window = parseWindow(id)
  return (
    !!window &&
    Date.parse(window.to) > +now &&
    !!ask.options?.some((option) => {
      const offered = parseWindow(option.id)
      return offered && contained(window, offered)
    })
  )
}

/** Resolve an explicit wall time only if it names one instant, including across DST transitions. */
function localInstant(day: { year: number; month: number; day: number }, minute: number, zone: string) {
  const instant = zonedInstant(day, minute, zone)
  const same = (d: Date) => {
    const p = localParts(d, zone)
    return p.year === day.year && p.month === day.month && p.day === day.day && p.hour * 60 + p.minute === minute
  }
  if (!same(instant)) return
  // Applying the offsets on either side of a clock change detects the repeated wall time.
  const wall = Date.UTC(day.year, day.month - 1, day.day, Math.floor(minute / 60), minute % 60)
  for (const delta of [-86400000, 86400000]) {
    const adjacent = new Date(+instant + delta)
    const p = localParts(adjacent, zone)
    const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - +adjacent
    const alternative = new Date(wall - offset)
    if (+alternative !== +instant && same(alternative)) return
  }
  return instant
}

function explicitInstant(text: string) {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/iu.exec(
      text,
    )
  if (!m) return false
  const year = Number(m[1]),
    month = Number(m[2]),
    day = Number(m[3])
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function typedWindow(text: string, now: Date, zone: string | undefined): TimeWindow | undefined {
  // Each endpoint of an ISO interval must state its offset. Bare dates must use the property's zone below.
  const pair = text.split('/')
  if (pair.length === 2 && pair.every(explicitInstant)) return parseWindow(text)
  if (!zone) return
  const m =
    /^(heute|morgen|today|tomorrow|\d{4}-\d\d-\d\d|\d{1,2}\.\d{1,2}\.\d{4})[, ]+([01]?\d|2[0-3])(?::([0-5]\d))?\s*(?:uhr\s*)?(?:[-–—]|bis|to)\s*([01]?\d|2[0-3])(?::([0-5]\d))?(?:\s*uhr)?$/iu.exec(
      text,
    )
  if (!m) return
  const date = m[1]!.toLowerCase()
  let day
  if (date.includes('-')) {
    const [year, month, d] = date.split('-').map(Number)
    day = { year: year!, month: month!, day: d! }
  } else if (date.includes('.')) {
    const [d, month, year] = date.split('.').map(Number)
    day = { year: year!, month: month!, day: d! }
  } else day = addDays(localParts(now, zone), date === 'morgen' || date === 'tomorrow' ? 1 : 0)
  const from = localInstant(day, Number(m[2]) * 60 + Number(m[3] ?? 0), zone)
  const to = localInstant(day, Number(m[4]) * 60 + Number(m[5] ?? 0), zone)
  return from && to && to > from ? parseWindow(from.toISOString() + '/' + to.toISOString()) : undefined
}

function relevant(ask: PlanAsk, now: Date) {
  return (ask.options ?? []).flatMap((option, index) => {
    if (ask.kind !== 'presence_window') return [{ ...option, number: index + 1 }]
    const window = parseWindow(option.id)
    return window && Date.parse(window.to) > +now ? [{ ...option, number: index + 1 }] : []
  })
}

function isDraft(value: unknown): value is PlanReplyDraft {
  if (!value || typeof value !== 'object') return false
  const v = value as Partial<PlanReplyDraft>
  return (
    v.v === 1 &&
    typeof v.planId === 'string' &&
    Number.isInteger(v.version) &&
    typeof v.signature === 'string' &&
    Array.isArray(v.answers) &&
    v.answers.length <= 20 &&
    v.answers.every((a) => typeof a === 'string' && a.length <= 300) &&
    (v.step === 'ask' || v.step === 'confirm' || v.step === 'correct')
  )
}

function sameOffer(a: PlanReplyDraft, b: PlanReplyDraft) {
  return a.planId === b.planId && a.version === b.version && a.signature === b.signature
}
export function samePlanDraft(a: unknown, b: unknown): boolean {
  return (
    isDraft(a) &&
    isDraft(b) &&
    sameOffer(a, b) &&
    a.step === b.step &&
    a.answers.length === b.answers.length &&
    a.answers.every((id, i) => b.answers[i] === id)
  )
}

function entryMode(id: string) {
  if ((PLAN_ANSWERS.entryAllowed as readonly string[]).includes(id)) return 'away'
  if ((PLAN_ANSWERS.entryRefused as readonly string[]).includes(id)) return 'present'
}

function answerLabel(ask: PlanAsk, id: string, de: boolean, zone?: string) {
  if (ask.kind === 'entry_consent') {
    return entryMode(id) === 'away'
      ? de
        ? 'Ja, auch wenn ich nicht da bin'
        : 'Yes, also when I am out'
      : de
        ? 'Nur wenn ich da bin'
        : 'Only when I am there'
  }
  if (ask.kind === 'presence_window') {
    const window = parseWindow(id)
    if (window) return when(window, de, zone)
  }
  return ask.options?.find((option) => option.id === id)?.label ?? id
}

export function planPrompt(plan: GuestPlanCard, language: string, now: Date, draft?: unknown, timeZone?: string): PlanPrompt {
  const de = language.toLowerCase().startsWith('de')
  const l = (g: string, e: string) => (de ? g : e)
  if (plan.status !== 'awaiting_confirmation' || !Number.isFinite(+now)) {
    return {
      kind: 'web',
      text: l(
        'Dieser Plan ist nicht mehr zur Bestätigung offen. Schreib uns, was du ändern möchtest.',
        'This plan is no longer open for confirmation. Tell us what you would like to change.',
      ),
    }
  }
  const zone = usableZone(timeZone)
  const signature = createHash('sha256')
    .update(
      JSON.stringify([
        language,
        zone,
        plan.understanding,
        plan.steps.map((s) => [s.label, s.window?.from, s.window?.to]),
        plan.asks.map((a) => [a.id, a.kind, a.question, (a.options ?? []).map((o) => [o.id, o.label])]),
        plan.findings.map((f) => [f.mediaId, f.index, f.label, f.confirmed]),
      ]),
    )
    .digest('hex')
  const state: PlanReplyDraft = { v: 1, planId: plan.planId, version: plan.version, signature, answers: [], step: 'ask' }
  const previous = isDraft(draft) && sameOffer(state, draft) ? draft : undefined
  if (previous) {
    for (const [i, id] of previous.answers.entries()) {
      const ask = plan.asks[i]
      if (!ask || !validAnswer(ask, id, now)) break
      state.answers.push(id)
    }
  }
  const ask = plan.asks[state.answers.length]
  const ids = plan.asks.map((a) => a.id)
  const inconsistentAccess = (['entry_consent', 'presence_window'] as const).some(
    (kind) => plan.asks.filter((a) => a.kind === kind).length > 1,
  )
  const invalidStepWindow = plan.steps.some((s) => s.window && !(Date.parse(s.window.from) <= Date.parse(s.window.to)))
  const unsupported =
    inconsistentAccess ||
    invalidStepWindow ||
    ids.length > 20 ||
    ids.some((id) => !key.test(id) || id === 'constructor' || id === 'prototype') ||
    new Set(ids).size !== ids.length ||
    plan.asks.some((a) => {
      const options = a.options ?? []
      return (
        !a.question.trim() ||
        new Set(options.map((o) => o.id)).size !== options.length ||
        options.some(
          (o) => !o.id.trim() || o.id.length > 300 || !o.label.trim() || (a.kind === 'entry_consent' && !entryMode(o.id)),
        )
      )
    })
  const rejected = plan.findings.some((f) => f.confirmed === false)
  if (previous?.step === 'correct' || rejected || unsupported || (ask && !relevant(ask, now).length)) {
    state.step = 'correct'
    const cause = rejected
      ? l('Ein Bildhinweis wurde abgelehnt.', 'A visual finding was rejected.')
      : ask?.kind === 'presence_window' && !relevant(ask, now).length
        ? l('Kein angebotenes Zeitfenster ist mehr verfügbar.', 'None of the offered times are still available.')
        : ''
    return {
      kind: 'prompt',
      draft: state,
      text: [
        cause,
        l(
          'Was soll am Plan geändert werden? Schreib uns die Änderung oder deinen Zeitwunsch.',
          'What should change in the plan? Tell us what to change or which time you would prefer.',
        ),
      ]
        .filter(Boolean)
        .join(' '),
    }
  }
  const summary = [
    ...plan.understanding,
    ...plan.steps.map((s) => '• ' + s.label + (s.window ? ' · ' + when(s.window, de, zone) : '')),
    ...plan.findings.map((f) => l('Bildhinweis: ', 'Visual finding: ') + f.label),
  ].join('\n')
  const changeHint = l('Für eine Änderung schreib „Ändern: …“.', 'To change the plan, write “Change: …”.')
  let text
  if (ask) {
    state.step = 'ask'
    const options = relevant(ask, now).map((o) => o.number + '. ' + answerLabel(ask, o.id, de, zone))
    text = [
      state.answers.length === 0 ? summary : '',
      ask.question,
      ...options,
      ask.kind === 'presence_window' && zone
        ? l(
            'Antworte mit der Nummer oder mit Datum und Uhrzeit, z. B. „morgen 14:00–15:00“.',
            'Reply with the number or a day and time, e.g. “tomorrow 14:00–15:00”.',
          )
        : l('Antworte mit der Nummer oder dem vollständigen Antworttext.', 'Reply with the number or the full option text.'),
      changeHint,
    ]
      .filter(Boolean)
      .join('\n')
  } else {
    state.step = 'confirm'
    const selected = plan.asks.map((a, i) => a.question + '\n→ ' + answerLabel(a, state.answers[i]!, de, zone))
    text = [
      summary,
      ...selected,
      l('Passt der gesamte Plan? Antworte mit Ja oder Nein.', 'Do you confirm this plan? Reply Yes or No.'),
      changeHint,
    ]
      .filter(Boolean)
      .join('\n')
  }
  // Avoid presenting a truncated proposal as if the guest had reviewed all its contents.
  if (text.length > 3600) {
    state.step = 'correct'
    return {
      kind: 'prompt',
      draft: state,
      text: l(
        'Der Plan ist für eine einzelne Nachricht zu lang. Was sollen wir im Plan klären oder ändern?',
        'This plan is too long for one message. What would you like us to clarify or change?',
      ),
    }
  }
  return { kind: 'prompt', text, draft: state }
}

export function planReply(
  plan: GuestPlanCard,
  language: string,
  now: Date,
  delivered: unknown,
  input: string,
  timeZone?: string,
  statedAt: Date = now,
): PlanReply {
  const prompt = planPrompt(plan, language, now, delivered, timeZone)
  if (prompt.kind !== 'prompt' || !samePlanDraft(delivered, prompt.draft)) return prompt
  const state = prompt.draft
  const text = input.trim()
  const command = words(text)
  const de = language.toLowerCase().startsWith('de')
  const corrected = /^(?:ändern|aendern|korrektur|change|correction)\s*:\s*([\s\S]+)$/iu.exec(text)?.[1]?.trim()
  if (corrected && corrected.length <= 1000) return { kind: 'correct', text: corrected }
  const again = (draft: PlanReplyDraft) => planPrompt(plan, language, now, draft, timeZone)
  if (state.step === 'correct') {
    if (text && text.length <= 1000 && !yes.has(command) && !no.has(command) && !/^\d+$/u.test(text))
      return { kind: 'correct', text }
    return prompt
  }
  if (state.step === 'confirm') {
    if (yes.has(command))
      return { kind: 'confirm', answers: Object.fromEntries(plan.asks.map((a, i) => [a.id, state.answers[i]!])) }
    if (no.has(command)) return again({ ...state, step: 'correct' })
    return prompt
  }
  const ask = plan.asks[state.answers.length]!
  const zone = usableZone(timeZone)
  const options = relevant(ask, now)
  const number = /^(?:(?:option|nr\.?|number)\s+)?([1-9]\d?)[.]?$/iu.exec(text)?.[1]
  const matches = options.filter((o) =>
    number ? o.number === Number(number) : words(answerLabel(ask, o.id, de, zone)) === command,
  )
  if (matches.length === 1 && !(ask.kind === 'entry_consent' && !number && (yes.has(command) || no.has(command)))) {
    return again({ ...state, answers: [...state.answers, matches[0]!.id] })
  }
  if (no.has(command)) return again({ ...state, step: 'correct' })
  if (ask.kind === 'presence_window') {
    const window = typedWindow(text, statedAt, zone)
    if (window && Date.parse(window.to) > +now) {
      const id = window.from + '/' + window.to
      if (validAnswer(ask, id, now)) return again({ ...state, answers: [...state.answers, id] })
      return { kind: 'correct', text: (de ? 'Gewünschtes Zeitfenster: ' : 'Requested time window: ') + when(window, de, zone) }
    }
  }
  return prompt
}

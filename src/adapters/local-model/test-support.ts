import { asId, type AllowedAction, type CaseId, type DecisionContext, type IsoTime, type Logger, type RedactedText } from '@core/contracts'

/** Test fixtures for the local decision model. Not exported from index.ts. */

/** In production only a Redactor produces RedactedText; a fixture stands in for one here. */
export function redacted(text: string): RedactedText {
  return text as RedactedText
}

export const MENU: AllowedAction[] = [
  { action: { type: 'instruct_guest', stepId: 'close_fully' }, description: 'Ask the guest to close the tap fully and watch whether it still drips.', acceptsFreeText: false },
  { action: { type: 'ask_guest', factKey: 'tap.location' }, description: 'Ask in which room the tap is.', acceptsFreeText: false },
  { action: { type: 'ask_backoffice', kind: 'knowledge' }, description: 'Ask the back office a question about this apartment.', acceptsFreeText: true },
  { action: { type: 'handover', reason: 'low_confidence' }, description: 'Hand the case to a person.', acceptsFreeText: false },
]

export function createContext(overrides: Partial<DecisionContext> = {}): DecisionContext {
  return {
    caseId: asId<CaseId>('case_1'),
    language: 'de',
    status: 'open',
    playbook: { id: 'tap_drip', category: 'tap', title: 'Dripping tap', description: 'A tap keeps dripping after it was closed.' },
    facts: [
      { key: 'tap.drips_after_closing', value: true, provenance: 'guest_confirmed' },
      { key: 'case.problem', value: 'Der Wasserhahn im Bad tropft', provenance: 'inferred' },
    ],
    missingFacts: ['tap.location'],
    signals: ['repeat_contact'],
    recentTranscript: [
      { from: 'guest', text: redacted('Der Wasserhahn tropft die ganze Nacht.'), at: '2026-11-28T08:00:00.000Z' as IsoTime },
      { from: 'agent', text: redacted('Danke, ich kümmere mich darum.'), at: '2026-11-28T08:00:05.000Z' as IsoTime },
    ],
    allowed: MENU,
    ...overrides,
  }
}

export interface LogLine {
  level: 'info' | 'warn' | 'error'
  message: string
  fields: unknown
}

export function createLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = []
  return {
    lines,
    info: (message, fields) => void lines.push({ level: 'info', message, fields }),
    warn: (message, fields) => void lines.push({ level: 'warn', message, fields }),
    error: (message, fields) => void lines.push({ level: 'error', message, fields }),
  }
}

export interface RecordedRequest {
  url: string
  init: RequestInit
  body: Record<string, unknown>
}

export type FakeHandler = (request: RecordedRequest) => Response | Promise<Response>

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** Stands in for fetch: records every request that would have been made and answers through the handler. */
export function createFakeFetch(handler: FakeHandler): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = []
  const fake: typeof fetch = async (input, init) => {
    const parsed: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
    const body = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
    const request: RecordedRequest = { url: String(input), init: init ?? {}, body }
    requests.push(request)
    return handler(request)
  }
  return { fetch: fake, requests }
}

export function openAiAnswer(content: string): Response {
  return json({ id: 'chatcmpl-1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] })
}

export function ollamaAnswer(content: string, extra: Record<string, unknown> = {}): Response {
  return json({ model: 'gemma4', created_at: '2026-11-28T08:00:06.000Z', message: { role: 'assistant', content }, done: true, done_reason: 'stop', ...extra })
}

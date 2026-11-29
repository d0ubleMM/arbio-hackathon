import {
  ROUTES,
  type ContactCallView,
  type ContractorPunctualityRow,
  type CoverageGapRow,
  type DevContractorReplyRequest,
  type DevLinksResponse,
  type DevOutboxResponse,
  type ErrorResponse,
  type GuestAnswerRequest,
  type GuestCaseView,
  type GuestHomeView,
  type GuestVideoEntry,
  type GuestMediaResponse,
  type GuestMessageRequest,
  type GuestOpenCaseRequest,
  type GuestPlanConfirmRequest,
  type GuestPlanCorrectRequest,
  type GuestVerificationCheckRequest,
  type GuestVerificationStartRequest,
  type KnowledgeRow,
  type OkResponse,
  type QuestionRateRow,
  type RepeatReportRow,
  type ResolutionTimeRow,
  type RouteName,
  type StaffAnswerDraft,
  type StaffAnswerRequest,
  type StaffCaseView,
  type StaffInboxView,
  type StaffInterpretRequest,
  type StaffKnowledgeAddRequest,
  type StaffKnowledgeRetireRequest,
  type StaffLoginRequest,
  type StaffMeResponse,
  type StaffMessageRequest,
  type StaffReturnRequest,
  type StaffTakeoverRequest,
  type StaffRuleDecideRequest,
} from '@core/contracts'
import { buildPath, type ParamsOf } from './path'

export type ErrorCode = ErrorResponse['error']['code']

export interface ApiError {
  /** HTTP status, 0 when the server could not be reached. */
  status: number
  code: ErrorCode
  /** Safe to show (the server guarantees it never carries internals). */
  message: string
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError }

export type MediaKindHeader = 'photo' | 'video' | 'audio'

export interface MediaUploadMeta {
  kind: MediaKindHeader
  /** true when recorded in the page; false for files from the camera app or the library. */
  capturedLive: boolean
  durationSeconds?: number
}

export type AnalyticsReport = 'punctuality' | 'coverage' | 'repeats' | 'questions' | 'resolution'

export interface AnalyticsRows {
  punctuality: ContractorPunctualityRow[]
  coverage: CoverageGapRow[]
  repeats: RepeatReportRow[]
  questions: QuestionRateRow[]
  resolution: ResolutionTimeRow[]
}

const ERROR_CODES: readonly ErrorCode[] = ['not_found', 'unauthorized', 'forbidden', 'invalid_request', 'completion_unavailable', 'completion_changed', 'rate_limited', 'too_large', 'unavailable', 'internal']

/** Maps an HTTP status to a code when the body is not an ErrorResponse (proxy errors, HTML pages). */
export function codeForStatus(status: number): ErrorCode {
  if (status === 0) return 'unavailable'
  if (status === 400 || status === 422) return 'invalid_request'
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 413) return 'too_large'
  if (status === 429) return 'rate_limited'
  if (status === 502 || status === 503 || status === 504) return 'unavailable'
  return 'internal'
}

export function parseErrorBody(status: number, body: unknown): ApiError {
  if (body && typeof body === 'object' && 'error' in body) {
    const error = (body as { error: unknown }).error
    if (error && typeof error === 'object') {
      const code = (error as { code?: unknown }).code
      const message = (error as { message?: unknown }).message
      if (typeof code === 'string' && (ERROR_CODES as readonly string[]).includes(code)) {
        return { status, code: code as ErrorCode, message: typeof message === 'string' ? message : '' }
      }
    }
  }
  return { status, code: codeForStatus(status), message: '' }
}

type Route<N extends RouteName> = (typeof ROUTES)[N]

interface SendOptions {
  query?: Record<string, string | undefined>
  json?: unknown
  raw?: Blob
  headers?: Record<string, string>
  signal?: AbortSignal
}

function isStaffPath(path: string): boolean {
  return path.startsWith('/api/staff')
}

async function send<T, N extends RouteName>(name: N, params: ParamsOf<Route<N>['path']>, options: SendOptions = {}): Promise<ApiResult<T>> {
  const route: { method: string; path: string } = ROUTES[name]
  const url = buildPath(route.path, params as never, options.query)
  return sendPath<T>(url, route.method, options)
}

async function sendPath<T>(url: string, method: string, options: SendOptions): Promise<ApiResult<T>> {
  const headers = new Headers(options.headers)
  headers.set('accept', 'application/json')
  let body: BodyInit | undefined
  if (options.raw) {
    body = options.raw
    if (!headers.has('content-type')) headers.set('content-type', options.raw.type || 'application/octet-stream')
  } else if (options.json !== undefined) {
    body = JSON.stringify(options.json)
    headers.set('content-type', 'application/json')
  }
  if (method !== 'GET' && isStaffPath(url)) headers.set('x-requested-with', 'backoffice')
  let response: Response
  try {
    response = await fetch(url, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: options.signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    return { ok: false, error: { status: 0, code: 'unavailable', message: '' } }
  }
  let data: unknown = undefined
  const type = response.headers.get('content-type') ?? ''
  if (type.includes('application/json')) {
    try {
      data = await response.json()
    } catch {
      data = undefined
    }
  }
  if (!response.ok) return { ok: false, error: parseErrorBody(response.status, data) }
  if (data === undefined && response.status !== 204) {
    return { ok: false, error: { status: response.status, code: 'internal', message: '' } }
  }
  return { ok: true, data: data as T }
}

export function contactCallRequest<T = ContactCallView>(question: string, action = '', payload?: unknown, signal?: AbortSignal) {
  const url = '/api/staff/contact-calls/' + encodeURIComponent(question) + action
  return sendPath<T>(url, action ? 'POST' : 'GET', payload instanceof Blob ? {raw:payload, signal} : {json:payload, signal})
}

const NO_PARAMS = {} as Record<string, never>

function dictation(name: 'devDictation' | 'staffDictation') {
  return (raw: Blob, lang: 'de' | 'en', preview: boolean, signal: AbortSignal) =>
    send<{ text: string }, typeof name>(name, NO_PARAMS, {
      raw, query: { lang, preview: preview ? '1' : undefined }, headers: { 'x-requested-with': 'backoffice' }, signal,
    })
}

/** One function per route of the HTTP contract (provider webhooks excluded: only providers call them). */
export const api = {
  health: () => send<OkResponse, 'health'>('health', NO_PARAMS),

  // ---- guest ----
  guestHome: (token: string) => send<GuestHomeView, 'guestHome'>('guestHome', { token }),
  guestWhatsApp: (token: string, signal?: AbortSignal) =>
    send<{ url: string }, 'guestWhatsApp'>('guestWhatsApp', { token }, { json: {}, signal }),
  guestOpenCase: (token: string, body: GuestOpenCaseRequest) =>
    send<GuestCaseView, 'guestOpenCase'>('guestOpenCase', { token }, { json: body }),
  guestCase: (token: string, caseId: string, signal?: AbortSignal) => send<GuestCaseView, 'guestCase'>('guestCase', { token, caseId }, signal ? {signal} : {}),
  guestMessage: (token: string, caseId: string, body: GuestMessageRequest) =>
    send<GuestCaseView, 'guestMessage'>('guestMessage', { token, caseId }, { json: body }),
  guestMedia: (token: string, caseId: string, file: Blob, meta: MediaUploadMeta) =>
    send<GuestMediaResponse, 'guestMedia'>('guestMedia', { token, caseId }, { raw: file, headers: mediaHeaders(file, meta) }),
  guestAnswer: (token: string, caseId: string, body: GuestAnswerRequest) =>
    send<GuestCaseView, 'guestAnswer'>('guestAnswer', { token, caseId }, { json: body }),
  guestPlanConfirm: (token: string, caseId: string, body: GuestPlanConfirmRequest) =>
    send<GuestCaseView, 'guestPlanConfirm'>('guestPlanConfirm', { token, caseId }, { json: body }),
  guestPlanCorrect: (token: string, caseId: string, body: GuestPlanCorrectRequest) =>
    send<GuestCaseView, 'guestPlanCorrect'>('guestPlanCorrect', { token, caseId }, { json: body }),
  guestHuman: (token: string, caseId: string) => send<GuestCaseView, 'guestHuman'>('guestHuman', { token, caseId }, { json: {} }),
  guestVerificationStart: (token: string, caseId: string, body: GuestVerificationStartRequest) =>
    send<OkResponse, 'guestVerificationStart'>('guestVerificationStart', { token, caseId }, { json: body }),
  guestVerificationCheck: (token: string, caseId: string, body: GuestVerificationCheckRequest) =>
    send<OkResponse, 'guestVerificationCheck'>('guestVerificationCheck', { token, caseId }, { json: body }),
  guestReveal: (token:string, caseId:string, effectId:string) =>
    send<{value:string;ssid?:string}, 'guestReveal'>('guestReveal', {token,caseId,effectId}, {json:{},headers:{'x-requested-with':'guest'}}),
  guestLiveStart: (token: string, caseId: string, signal: AbortSignal) =>
    send<GuestVideoEntry, 'guestLiveStart'>('guestLiveStart', { token, caseId }, { json: {}, signal }),

  // ---- back office ----
  staffLogin: (body: StaffLoginRequest) => send<OkResponse, 'staffLogin'>('staffLogin', NO_PARAMS, { json: body }),
  staffLogout: () => send<OkResponse, 'staffLogout'>('staffLogout', NO_PARAMS, { json: {} }),
  staffMe: () => send<StaffMeResponse, 'staffMe'>('staffMe', NO_PARAMS),
  staffInbox: (signal?: AbortSignal) => send<StaffInboxView, 'staffInbox'>('staffInbox', NO_PARAMS, signal ? {signal} : {}),
  staffCase: (caseId: string) => send<StaffCaseView, 'staffCase'>('staffCase', { caseId }),
  staffDictation: dictation('staffDictation'),
  devDictation: dictation('devDictation'),
  staffQuestionInterpret: (questionId: string, input: StaffInterpretRequest | Blob) =>
    send<StaffAnswerDraft, 'staffQuestionInterpret'>(
      'staffQuestionInterpret',
      { questionId },
      input instanceof Blob ? { raw: input, headers: { 'content-type': input.type || 'audio/webm' } } : { json: input },
    ),
  staffQuestionRequestQuote: (questionId: string) =>
    send<OkResponse, 'staffQuestionRequestQuote'>('staffQuestionRequestQuote', { questionId }),
  staffQuestionAnswer: (questionId: string, body: StaffAnswerRequest) =>
    send<OkResponse, 'staffQuestionAnswer'>('staffQuestionAnswer', { questionId }, { json: body }),
  staffTakeover: (caseId: string, body: StaffTakeoverRequest = {}) => send<OkResponse, 'staffTakeover'>('staffTakeover', { caseId }, { json: body }),
  staffReturn: (caseId: string, body: StaffReturnRequest) => send<OkResponse, 'staffReturn'>('staffReturn', { caseId }, { json: body }),
  staffMessage: (caseId: string, body: StaffMessageRequest) => send<OkResponse, 'staffMessage'>('staffMessage', { caseId }, { json: body }),
  staffKnowledgeList: () => send<KnowledgeRow[], 'staffKnowledgeList'>('staffKnowledgeList', NO_PARAMS),
  staffKnowledgeAdd: (body: StaffKnowledgeAddRequest) => send<OkResponse, 'staffKnowledgeAdd'>('staffKnowledgeAdd', NO_PARAMS, { json: body }),
  staffKnowledgeRetire: (knowledgeId: string, body: StaffKnowledgeRetireRequest) =>
    send<OkResponse, 'staffKnowledgeRetire'>('staffKnowledgeRetire', { knowledgeId }, { json: body }),
  staffRuleDecide: (ruleProposalId: string, body: StaffRuleDecideRequest) =>
    send<OkResponse, 'staffRuleDecide'>('staffRuleDecide', { ruleProposalId }, { json: body }),
  staffAnalytics: <R extends AnalyticsReport>(report: R, range: { from: string; to: string }) =>
    send<AnalyticsRows[R], 'staffAnalytics'>('staffAnalytics', { report }, { query: range }),

  // ---- demo helpers ----
  devLinks: () => send<DevLinksResponse, 'devLinks'>('devLinks', NO_PARAMS),
  devReset: () => send<OkResponse, 'devReset'>('devReset', NO_PARAMS, { json: {} }),
  devContractorReply: (body: DevContractorReplyRequest) =>
    send<OkResponse, 'devContractorReply'>('devContractorReply', NO_PARAMS, { json: body }),
  devOutbox: () => send<DevOutboxResponse, 'devOutbox'>('devOutbox', NO_PARAMS),
}

/** URLs for routes that are not fetched as JSON: media bytes and event streams. */
export const urls = {
  guestMedia: (token: string, mediaId: string) => buildPath(ROUTES.guestMediaRead.path, { token, mediaId }),
  staffMedia: (mediaId: string) => buildPath(ROUTES.staffMediaRead.path, { mediaId }),
  guestCaseStream: (token: string, caseId: string) => buildPath(ROUTES.guestCaseStream.path, { token, caseId }),
  staffInboxStream: () => ROUTES.staffInboxStream.path,
}

/** Routes the client deliberately has no function for. */
type NotForClients = 'webhookVonageInbound' | 'webhookVonageStatus' | 'mediaSigned' | 'guestMediaRead' | 'staffMediaRead' | 'guestCaseStream' | 'staffInboxStream'
// Compile-time check: adding a route to the contract without a client function fails the typecheck.
const _coverage: Record<Exclude<RouteName, NotForClients>, unknown> = api
void _coverage

export function mediaHeaders(file: Blob, meta: MediaUploadMeta): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': file.type || (meta.kind === 'photo' ? 'image/jpeg' : meta.kind === 'video' ? 'video/mp4' : 'audio/webm'),
    'x-media-kind': meta.kind,
    'x-captured-live': meta.capturedLive ? '1' : '0',
  }
  if (meta.durationSeconds !== undefined && Number.isFinite(meta.durationSeconds)) {
    headers['x-duration-seconds'] = String(Math.max(0, Math.round(meta.durationSeconds * 10) / 10))
  }
  return headers
}

import type { EventId, PlanId } from './ids'
import type { KnowledgeScope, Money } from './common'
import type { FactValue } from './facts'
import type { VerificationPurpose } from './security'

/**
 * HTTP CONTRACT between the server (src/server/http) and the web client (web/).
 *
 * Guest routes carry the link token in the path. The token identifies one reservation; a guest can only
 * ever reach cases and media of that reservation. Staff routes need a session cookie (HttpOnly,
 * SameSite=Strict) obtained through staffLogin, and every state-changing staff request must carry the
 * header "x-requested-with: backoffice". Responses are JSON unless stated otherwise.
 *
 * Which event a route appends is listed next to it; routes never write state any other way.
 */
export const ROUTES = {
  health: { method: 'GET', path: '/healthz' },

  // ---- guest ------------------------------------------------------------------------------------
  /** -> GuestHomeView */
  guestHome: { method: 'GET', path: '/api/g/:token' },
  /** -> { url: string }. Opens the WhatsApp conversation for this booking. */
  guestWhatsApp: { method: 'POST', path: '/api/g/:token/whatsapp' },
  /** GuestOpenCaseRequest -> GuestCaseView. Appends case.opened (+ guest.message_received if text). */
  guestOpenCase: { method: 'POST', path: '/api/g/:token/cases' },
  /** -> GuestCaseView */
  guestCase: { method: 'GET', path: '/api/g/:token/cases/:caseId' },
  /** Server-sent events: event "view" with a GuestCaseView whenever it changes, event "ping" as keep-alive. */
  guestCaseStream: { method: 'GET', path: '/api/g/:token/cases/:caseId/stream' },
  /** GuestMessageRequest -> GuestCaseView. Appends guest.message_received. */
  guestMessage: { method: 'POST', path: '/api/g/:token/cases/:caseId/messages' },
  /**
   * Raw body = the file. Headers: content-type, x-media-kind (photo|video|audio), x-captured-live (1|0),
   * x-duration-seconds (optional). -> GuestMediaResponse. Appends guest.media_received.
   */
  guestMedia: { method: 'POST', path: '/api/g/:token/cases/:caseId/media' },
  /** GuestAnswerRequest -> GuestCaseView. Appends the event matching the answer kind. */
  guestAnswer: { method: 'POST', path: '/api/g/:token/cases/:caseId/answer' },
  /** GuestPlanConfirmRequest -> GuestCaseView. Appends plan.confirmed. */
  guestPlanConfirm: { method: 'POST', path: '/api/g/:token/cases/:caseId/plan/confirm' },
  /** GuestPlanCorrectRequest -> GuestCaseView. Appends plan.correction_requested. */
  guestPlanCorrect: { method: 'POST', path: '/api/g/:token/cases/:caseId/plan/correct' },
  /** -> GuestCaseView. Appends human.requested. */
  guestHuman: { method: 'POST', path: '/api/g/:token/cases/:caseId/human' },
  /** GuestVerificationStartRequest -> OkResponse */
  guestVerificationStart: { method: 'POST', path: '/api/g/:token/cases/:caseId/verification' },
  /** GuestVerificationCheckRequest -> OkResponse */
  guestVerificationCheck: { method: 'POST', path: '/api/g/:token/cases/:caseId/verification/check' },
  guestReveal: { method: 'POST', path: '/api/g/:token/cases/:caseId/releases/:effectId' },
  /** -> GuestVideoEntry. Returns a camera invitation for this booking and case. */
  guestLiveStart: { method: 'POST', path: '/api/g/:token/cases/:caseId/live' },
  /** -> the media bytes. Only media of the guest's own cases that the guest view refers to. */
  guestMediaRead: { method: 'GET', path: '/api/g/:token/media/:mediaId' },

  // ---- back office ------------------------------------------------------------------------------
  /** StaffLoginRequest -> OkResponse, sets the session cookie. */
  staffLogin: { method: 'POST', path: '/api/staff/login' },
  staffLogout: { method: 'POST', path: '/api/staff/logout' },
  /** -> StaffMeResponse */
  staffMe: { method: 'GET', path: '/api/staff/me' },
  /** -> StaffInboxView */
  staffInbox: { method: 'GET', path: '/api/staff/inbox' },
  /** Server-sent events: event "inbox" with a StaffInboxView whenever it changes. */
  staffInboxStream: { method: 'GET', path: '/api/staff/stream' },
  /** -> StaffCaseView */
  staffCase: { method: 'GET', path: '/api/staff/cases/:caseId' },
  /**
   * JSON StaffInterpretRequest, or a raw audio body (content-type audio/*) with a dictated answer.
   * -> StaffAnswerDraft. Stores nothing.
   */
  staffQuestionInterpret: { method: 'POST', path: '/api/staff/questions/:questionId/interpret' },
  staffDictation: { method: 'POST', path: '/api/staff/dictation' },
  /** -> OkResponse. Request availability and a quote from the named business before answering. */
  staffQuestionRequestQuote: { method: 'POST', path: '/api/staff/questions/:questionId/request-quote' },
  /** StaffAnswerRequest -> OkResponse. Appends question.answered. */
  staffQuestionAnswer: { method: 'POST', path: '/api/staff/questions/:questionId/answer' },
  /** StaffTakeoverRequest -> OkResponse. Appends case.taken_over. */
  staffTakeover: { method: 'POST', path: '/api/staff/cases/:caseId/takeover' },
  /** StaffReturnRequest -> OkResponse. Appends case.returned_to_agent. */
  staffReturn: { method: 'POST', path: '/api/staff/cases/:caseId/return' },
  /** StaffMessageRequest -> OkResponse. Appends staff.message_sent. */
  staffMessage: { method: 'POST', path: '/api/staff/cases/:caseId/messages' },
  /** -> KnowledgeRow[] */
  staffKnowledgeList: { method: 'GET', path: '/api/staff/knowledge' },
  /** StaffKnowledgeAddRequest -> OkResponse. Appends knowledge.stored. */
  staffKnowledgeAdd: { method: 'POST', path: '/api/staff/knowledge' },
  /** StaffKnowledgeRetireRequest -> OkResponse. Appends knowledge.retired. */
  staffKnowledgeRetire: { method: 'POST', path: '/api/staff/knowledge/:knowledgeId/retire' },
  /** StaffRuleDecideRequest -> OkResponse. Appends rule.decided. */
  staffRuleDecide: { method: 'POST', path: '/api/staff/rules/:ruleProposalId/decide' },
  /** Query: from, to (ISO). report = punctuality | coverage | repeats | questions | resolution. -> rows */
  staffAnalytics: { method: 'GET', path: '/api/staff/analytics/:report' },
  /** -> the media bytes. */
  staffMediaRead: { method: 'GET', path: '/api/staff/media/:mediaId' },

  // ---- providers --------------------------------------------------------------------------------
  /** Incoming contractor messages. Signature verified before anything is parsed. */
  /** Media for providers and contractors, authorised only by a signed, short-lived query string. */
  mediaSigned: { method: 'GET', path: '/media/:mediaId' },

  // ---- demo helpers, only mounted when demoMode is true -------------------------------------------
  /** -> DevLinksResponse: guest links for the seeded reservations. */
  devLinks: { method: 'GET', path: '/api/dev/links' },
  devDictation: { method: 'POST', path: '/api/dev/dictation' },
  /** Clears the event log and media and reloads the seed. */
  devReset: { method: 'POST', path: '/api/dev/reset' },
  /** DevContractorReplyRequest: simulates a contractor message as if it came through the webhook. */
  devContractorReply: { method: 'POST', path: '/api/dev/contractor-reply' },
  /** -> DevOutboxResponse: messages the mock channel would have sent. */
  devOutbox: { method: 'GET', path: '/api/dev/outbox' },
} as const

export type RouteName = keyof typeof ROUTES

/** Error body for every non-2xx JSON response. message is safe to show; it never contains internals. */
export interface ErrorResponse {
  error: { code: 'not_found' | 'unauthorized' | 'forbidden' | 'invalid_request' | 'completion_unavailable' | 'completion_changed' | 'speech_unavailable' | 'rate_limited' | 'too_large' | 'unavailable' | 'internal'; message: string }
}

export interface OkResponse {
  ok: boolean
  reason?: string
}

// ---- guest -------------------------------------------------------------------------------------------

export interface GuestOpenCaseRequest {
  text?: string
  language?: string
}

export interface GuestMessageRequest {
  text: string
  /** Work check visible when the guest began writing this message. */
  checkId?: string
}

export interface GuestMediaResponse {
  ok: boolean
  mediaId?: string
  reason?: string
}

export type GuestAnswerRequest =
  | { kind: 'fact'; factKey: string; value: FactValue; label: string }
  | { kind: 'self_help_result'; stepId: string; worked: boolean }
  | { kind: 'resolution'; worked: boolean; note?: string; checkId?: EventId }
  | { kind: 'human_offer'; accepted: boolean }
  | { kind: 'compensation'; ruleId: string; accepted: boolean }
  /** "Ist es das?" for one finding. Appends finding.confirmed. */
  | { kind: 'finding'; mediaId: string; index: number; confirmed: boolean }

export interface GuestPlanConfirmRequest {
  planId: PlanId
  version: number
  answers: Record<string, string>
}

export interface GuestPlanCorrectRequest {
  planId: PlanId
  version: number
  text: string
}

export interface GuestVerificationStartRequest {
  purpose: VerificationPurpose
}

export interface GuestVerificationCheckRequest {
  purpose: VerificationPurpose
  code: string
}

export interface GuestVideoEntry {
  step: 'browser' | 'request' | 'pair'
  /** A same-origin browser invitation or a WhatsApp request on an older installation. */
  url: string
  /** Unpaired test handsets first send the provider's join phrase to the same sandbox number. */
  sandboxJoinUrl?: string
}

// ---- back office -------------------------------------------------------------------------------------

export interface StaffLoginRequest {
  passcode: string
}

export interface StaffMeResponse {
  staffId: string
  name: string
}

export interface StaffInterpretRequest {
  text: string
}

export interface StaffAnswerRequest {
  via: 'tap' | 'voice' | 'text'
  answerText: string
  understoodAs: string
  value?: FactValue
  decision?: 'approve' | 'reject'
  amount?: Money
  store: { as: 'fact' | 'precedent' | 'none'; scope: KnowledgeScope | { level: 'case' } }
}

export interface StaffTakeoverRequest {
  via?: 'chat'
}

export interface StaffReturnRequest {
  note?: string
  /** Only return if the same case is still a plain desk chat. */
  via?: 'chat'
}

export interface StaffMessageRequest {
  text: string
  /** Reuse for a retry of the same message after a lost response. */
  requestId?: string
}

export interface StaffKnowledgeAddRequest {
  key: string
  value: FactValue
  scope: KnowledgeScope
  note?: string
}

export interface StaffKnowledgeRetireRequest {
  reason: string
}

export interface StaffRuleDecideRequest {
  approved: boolean
}

// ---- demo helpers ------------------------------------------------------------------------------------

export interface DevLinksResponse {
  links: { reservationId: string; unitLabel: string; buildingName: string; guestName: string; url: string }[]
  staffUrl: string
}

export interface DevContractorReplyRequest {
  contractorId: string
  text?: string
  quickReplyId?: string
  ticketId?: string
}

export interface DevOutboxResponse {
  messages: { at: string; to: string; kind: string; text: string; quickReplies: string[] }[]
}

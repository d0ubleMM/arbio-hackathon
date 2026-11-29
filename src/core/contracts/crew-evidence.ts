import type { CaseId, ContractorId, IsoTime, MediaId, TicketId } from './ids'

/** A server-derived visit incarnation. A reassignment or return visit produces a new visitId. */
export interface CrewVisitScope {
  caseId: CaseId
  ticketId: TicketId
  contractorId: ContractorId
  visitId: string
}

export type CrewEvidencePhase = 'before' | 'progress' | 'after'

export const crewReviewRooms = ['kitchen', 'bathroom', 'bedroom', 'living_room', 'dining_room', 'hallway', 'balcony'] as const
export type CrewReviewRoom = (typeof crewReviewRooms)[number]
export function isCrewReviewRoom(value: unknown): value is CrewReviewRoom {
  return typeof value === 'string' && crewReviewRooms.some(room => room === value)
}

export interface CrewVisitComparison {
  referenceMediaId: MediaId
  referencePurpose: 'before_work'
  verdict: 'clean' | 'dirty' | 'unclear'
  sameArea: boolean | null
  observation: string
  nextView?: string
}

export interface CrewVisitEvidence extends CrewVisitScope {
  /** The assigned crew explicitly released this before photo for a live inspection of this room on the same case. */
  guestReviewRoom?: CrewReviewRoom
  comparison?: CrewVisitComparison
  mediaId: MediaId
  kind: 'photo' | 'video'
  mime: string
  sha256: string
  phase: CrewEvidencePhase
  subject: string
  /** For an after observation, the original before photo selected from this visit. */
  beforeMediaId?: MediaId
  voiceMediaId?: MediaId
  description?: string
  transcript?: string
  visualSummary?: string
  recordedAt: IsoTime
}

import type { CaseId, ContractorId, IsoTime, MediaId, TicketId } from './ids'

/** A server-derived visit incarnation. A reassignment or return visit produces a new visitId. */
export interface CrewVisitScope {
  caseId: CaseId
  ticketId: TicketId
  contractorId: ContractorId
  visitId: string
}

export type CrewEvidencePhase = 'before' | 'progress' | 'after'

export interface CrewVisitComparison {
  referenceMediaId: MediaId
  referencePurpose: 'before_work'
  verdict: 'clean' | 'dirty' | 'unclear'
  sameArea: boolean | null
  observation: string
  nextView?: string
}

export interface CrewVisitEvidence extends CrewVisitScope {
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

import type { CaseId, ContractorId, IsoTime, QuestionId } from './ids'

export interface VisitArrival {
  revision: string
  signature: string
  contractorId: ContractorId
  plan:
    | { kind: 'window'; from: IsoTime; to: IsoTime }
    | { kind: 'callback'; by: IsoTime }
    | { kind: 'arrived'; at: IsoTime }
  guests: {
    caseId: CaseId
    answer: 'pending' | 'fits' | 'change'
    constraint?: string
    followUpAt: IsoTime
    overdue?: boolean
    questionId?: QuestionId
  }[]
}

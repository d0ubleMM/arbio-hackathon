import type { FactProvenance, PolicyVerdict, ScopeLevel, Team, TicketPriority } from '@core/contracts'
import { useI18n } from '../../app/i18n'

export function TeamChip({ team }: { team: Team }) {
  const { t } = useI18n()
  return <span className={`chip-team chip-team--${team}`}>{t(`team.${team}`)}</span>
}

const PRIORITY_TONE: Record<TicketPriority, string> = { emergency: 'urgent', high: 'high', normal: 'neutral', low: 'quiet' }

export function PriorityChip({ priority }: { priority: TicketPriority }) {
  const { t } = useI18n()
  return <span className={`tag tag--${PRIORITY_TONE[priority]}`}>{t(`prio.${priority}`)}</span>
}

export function ScopeChip({ level, label }: { level: ScopeLevel | 'global'; label?: string }) {
  const { t } = useI18n()
  return (
    <span className="chip-scope">
      <span className="chip-scope__level">{t(`scope.${level}`)}</span>
      {label && <span className="chip-scope__label">{label}</span>}
    </span>
  )
}

const PROVENANCE_TONE: Record<FactProvenance, string> = {
  inferred: 'wait',
  guest_confirmed: 'done',
  contractor_reported: 'done',
  staff_stated: 'done',
  system: 'neutral',
}

export function ProvenanceChip({ provenance }: { provenance: FactProvenance }) {
  const { t } = useI18n()
  return <span className={`tag tag--${PROVENANCE_TONE[provenance]} tag--outline`}>{t(`prov.${provenance}`)}</span>
}

const POLICY_TONE: Record<PolicyVerdict['outcome'], string> = {
  allow: 'done',
  allow_clipped: 'wait',
  needs_guest_verification: 'wait',
  needs_staff_approval: 'wait',
  deny: 'urgent',
}

export function PolicyChip({ verdict }: { verdict: PolicyVerdict }) {
  const { t } = useI18n()
  return <span className={`tag tag--${POLICY_TONE[verdict.outcome]}`}>{t(`policy.${verdict.outcome}`)}</span>
}

import type { WorkHandoff } from './WorkHandoff'
import type { Forecast, ForecastJob } from './WorkloadForecast'
import { word, type Text } from './api'

export const labelText = (t: Text, pair: readonly [string, string]) => t(pair[0], pair[1])
export const operationsUrl = '/api/pilot/workload'
export const taskNames = {
  inspect_hot_water: ['Warmwasser prüfen', 'Inspect hot water'],
  contact_building_management: ['Hausverwaltung kontaktieren', 'Contact building management'],
  arrange_repair: ['Reparatur organisieren', 'Arrange repair'],
  schedule_cleaning: ['Reinigung planen', 'Schedule cleaning'],
  prepare_arrival: ['Anreise vorbereiten', 'Prepare arrival'],
  update_guest: ['Gast informieren', 'Update guest'],
  review_payment: ['Zahlung prüfen', 'Review payment'],
  coordinate_access: ['Zutritt koordinieren', 'Coordinate access'],
  review_capacity: ['Kapazität prüfen', 'Review capacity'],
  follow_up: ['Nachfassen', 'Follow up'],
} as const
export const minuteNames = {
  capacity_reviewed: ['Auslastung geprüft', 'Capacity reviewed'],
  priorities_agreed: ['Prioritäten vereinbart', 'Priorities agreed'],
  coverage_gap: ['Lücke in der Besetzung', 'Coverage gap'],
  building_incident_discussed: ['Gebäudevorfall besprochen', 'Building incident discussed'],
  actions_assigned: ['Aufgaben verteilt', 'Actions assigned'],
  follow_up_required: ['Nachverfolgung nötig', 'Follow-up required'],
} as const
export type Minute = keyof typeof minuteNames
export type TaskKind = keyof typeof taskNames
export type Decision = 'approve' | 'reject' | 'defer'
export interface Owner {
  team: string
  memberId?: string
}
export interface WorkTask extends Owner {
  id: string
  taskKind: TaskKind
  caseId?: string
  ticketId?: string
  createdAt: string
  dueAt?: string
  status: 'open' | 'completed' | 'superseded'
  meetingId?: string
}
export interface WorkCase {
  id: string
  status: string
  headline: string
  unitLabel: string
  buildingLabel: string
  buildingId: string
}
export interface WorkIncident {
  id: string
  buildingId: string
  caseIds: string[]
  ticketIds: string[]
  team: string
  confidence: 'probable' | 'corroborated'
  kind: string
  status: 'open' | 'completed'
}
export interface Meeting {
  id: string
  revision: number
  reserveCapacity: boolean
  importedBy: string
  actions: (Owner & { sourceTaskId?: string; taskKind: TaskKind; caseId?: string; ticketId?: string; dueAt?: string })[]
  minutes?: Minute[]
  startedAt: string
  endedAt?: string
  participants: Owner[]
  taskIds: string[]
  team: string
  createdAt: string
}
export interface Audit extends Owner {
  meetingId?: string
  fromTeam?: string
  fromMemberId?: string
  id: string
  at: string
  by: string
  action: string
  itemId: string
  decision?: Decision
}
export interface WorkData extends Forecast {
  handoffEligibleTicketIds: string[]
  handoffs: WorkHandoff[]
  cases: WorkCase[]
  roster: { id: string; label: string; team: string }[]
  thresholdMinutes: number
  operations: {
    itemRevisions: Record<string, number>
    ownerSuggestions?: {
      itemId: string
      team: string
      sampleCount: number
      exampleTicketId: string
      source: 'reviewed_history'
    }[]
    tasks: WorkTask[]
    incidents: WorkIncident[]
    meetings: Meeting[]
    assignments: (Owner & { itemId: string })[]
    decisions: (Owner & { itemId: string; decision: Decision; at: string; by: string })[]
    audit: Audit[]
  }
}
export const decisionNames = {
  approve: ['Freigegeben', 'Approved'],
  reject: ['Abgelehnt', 'Rejected'],
  defer: ['Zurückgestellt', 'Deferred'],
} as const
export const categoryNames: Record<string, readonly [string, string]> = {
  hot_water: ['Warmwasser', 'Hot water'],
  heating: ['Heizung', 'Heating'],
  tap: ['Wasserhahn', 'Tap'],
  water_leak: ['Wasserleck', 'Water leak'],
  access: ['Zutritt', 'Access'],
  cleanliness: ['Reinigung', 'Cleaning'],
  arrival_info: ['Anreise', 'Arrival'],
  payment: ['Zahlung', 'Payment'],
  wifi: ['WLAN', 'Wi-Fi'],
  technical: ['Technik', 'Maintenance'],
  other: ['Sonstiger Auftrag', 'Other work'],
}
export function ownerLabel(owner: Owner, data: WorkData, t: Text) {
  const member = data.roster.find((m) => m.id === owner.memberId)
  return member ? `${member.label} · ${word(owner.team, t)}` : word(owner.team, t)
}
export function taskTitle(task: WorkTask, t: Text) {
  const name = taskNames[task.taskKind]
  return name ? labelText(t, name) : word(task.taskKind, t)
}
export function jobTitle(job: ForecastJob, data: WorkData, t: Text) {
  const task = data.operations.tasks.find((item) => item.id === job.ticketId)
  if (task) return taskTitle(task, t)
  const incident = data.operations.incidents.find((item) => item.ticketIds.includes(job.ticketId))
  if (incident && job.caseIds.length > 1) return t('Warmwasser im Gebäude prüfen', 'Check building hot water')
  const cs = data.cases.find((item) => job.caseIds.includes(item.id))
  if (cs?.headline) return cs.headline
  return categoryNames[job.category] ? t(...categoryNames[job.category]) : word(job.category, t)
}
export function workOrderLabel(job: ForecastJob, data: WorkData, t: Text) {
  const units = data.cases.filter((cs) => job.caseIds.includes(cs.id)).map((cs) => cs.unitLabel)
  return jobTitle(job, data, t) + ' · ' + (units.join(' · ') || job.ticketId)
}

export function taskStatus(status: WorkTask['status'], t: Text) {
  if (status === 'superseded') return t('Durch Korrektur ersetzt', 'Replaced by a correction')
  return status === 'completed' ? t('Erledigt', 'Completed') : t('Offen', 'Open')
}

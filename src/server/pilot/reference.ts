import * as official from '../../../data/arbio'
import { loadArbioPack, type ArbioPack } from '../../../data/arbio/load'
import { jobsOfReservation } from '../../../data/arbio/indexes'
import { reservationDoorCodes } from '../../../data/arbio/to-reference'
import type { SeedReference, SeedSecret } from '../../core/contracts/modules'
import type { HistoryMessage } from '../../core/contracts/reference'
import type { ReservationId } from '../../core/contracts/ids'
import type { Redactor } from '../../core/contracts/security'
import { secretRules } from '../security/dictionary'
import { applyRules } from '../security/patterns'

interface Job {
  department: 'housekeeping' | 'maintenance'
  name: string
  status: string
  scheduledAt?: string
  finishedAt?: string
  reservationId?: string
}
interface PackSnapshot extends SeedReference {
  jobs: Job[]
  history?: Partial<Record<ReservationId, HistoryMessage[]>>
}
type Secret = SeedSecret & { reservationId?: string; deviceId?: string; validFrom?: string; validUntil?: string }
interface PartnerJob { title: string; when: string; status: string }
type PackMappers = {
  loadArbioSnapshot?: (dir?: string) => PackSnapshot
  toSeedReference?: (pack: ArbioPack) => SeedReference
}

/** Staff sees a status and time from the existing job. Free-text titles may contain access details
 * and people's names, so only recognized work descriptions can appear in this view. */
function projectJob(job: Job, language: 'de' | 'en'): PartnerJob {
  const t = (de: string, en: string) => language === 'de' ? de : en
  let title = t('Technischer Auftrag', 'Maintenance')
  if (job.department === 'housekeeping') {
    title = /departure|check.?out/i.test(job.name) ? t('Abreisereinigung', 'Departure cleaning') :
      /extra|cleaner back/i.test(job.name) ? t('Nachreinigung', 'Additional cleaning') : t('Reinigung', 'Cleaning')
  } else {
    const names: [RegExp, string][] = [
      [/washing machine/i, t('Waschmaschine prüfen', 'Washing machine service')],
      [/boiler|heater/i, t('Warmwasseranlage prüfen', 'Water heater service')],
      [/wi[ -]?fi|router/i, t('WLAN prüfen', 'Wi-Fi service')],
      [/lock|keypad/i, t('Schloss prüfen', 'Lock service')],
      [/shower|bathroom/i, t('Badinstandhaltung', 'Bathroom maintenance')],
    ]
    title = names.find(([pattern]) => pattern.test(job.name))?.[1] ?? title
  }
  const instant = job.scheduledAt ?? job.finishedAt
  const when = instant && Number.isFinite(Date.parse(instant)) ? new Date(instant).toISOString() : ''
  const status = ['not_started','in_progress','finished','cancelled'].includes(job.status) ? job.status : 'unknown'
  return { title, when, status }
}

export function loadPilotReference(dir?: string) {
  const mappers: PackMappers = official
  let reference: SeedReference
  let secrets: Secret[]
  let history: Partial<Record<ReservationId, HistoryMessage[]>> = {}
  let readJobs: (reservationId: string) => Job[]
  if (mappers.loadArbioSnapshot) {
    const snapshot = mappers.loadArbioSnapshot(dir)
    // The case UI starts from its own ledger. Never pass the pack's unfiltered guest conversations
    // or free-form job notes/assignees to a pilot read model.
    reference = { ...snapshot, history: {}, jobs: snapshot.jobs.map(job => ({
      ...job, name: projectJob(job, 'en').title, notes: undefined, assignees: [],
    })) } as PackSnapshot
    history = snapshot.history ?? {}
    secrets = snapshot.secrets
    readJobs = id => snapshot.jobs.filter(job => job.reservationId === id)
  } else if (mappers.toSeedReference) {
    const pack = loadArbioPack(dir)
    reference = mappers.toSeedReference(pack)
    // The older mapping keeps personal access codes in a separate reservation-aware accessor.
    secrets = [...reference.secrets, ...reservationDoorCodes(pack).map(c =>
      ({ unitId: c.unitId, name: 'door_code' as const, value: c.code, reservationId: c.reservationId }))]
    readJobs = id => jobsOfReservation(pack, id).map(({ job, scheduledAt, finishedAt }) =>
      ({ department: job.department, name: job.name, status: job.status, scheduledAt, finishedAt }))
  } else {
    throw new Error('The Arbio data pack mapper is unavailable')
  }

  const byUnit = new Map<string, Set<string>>()
  const byReservation = new Map<string, Set<string>>()
  const stays = new Map(reference.reservations.map(r => [String(r.id), r.unitId]))
  for (const secret of secrets) {
    if (!secret.value) continue
    const index = secret.reservationId ? byReservation : byUnit
    const id = secret.reservationId ?? secret.unitId
    const values = index.get(id) ?? new Set<string>()
    values.add(secret.value)
    index.set(id, values)
  }
  // The original resolver only understands unit + name. A device-, stay- or time-bound code must
  // never degrade to an unrestricted unit credential in either version of the directory.
  reference = { ...reference, secrets: reference.secrets.filter((entry: Secret) =>
    !entry.reservationId && !entry.deviceId && !entry.validFrom && !entry.validUntil) }
  return { reference,
    // Only the case-bound staff coach consumes this input. Its projection redacts every displayed excerpt.
    conversationHistory(id: ReservationId) {
      return (history[id] ?? []).filter(m => m.from === 'guest' || m.from === 'staff')
    },
    partnerJobs(reservationId: string, language: 'de' | 'en' = 'de'): PartnerJob[] {
      return stays.has(reservationId) ? readJobs(reservationId).map(j => projectJob(j, language))
        .sort((a, b) => (a.when || '~').localeCompare(b.when || '~')) : []
    },
    scopeRedactor(base: Redactor): Redactor {
      return { generic: s => base.generic(s),
        forReservation(id) {
          const baseRedact = base.forReservation(id)
          const unit = stays.get(id)
          const rules = secretRules([...(unit ? byUnit.get(unit) ?? [] : []), ...(byReservation.get(id) ?? [])])
          return text => baseRedact(applyRules(text.normalize('NFD'), rules).normalize('NFC'))
        },
      }
    },
  }
}

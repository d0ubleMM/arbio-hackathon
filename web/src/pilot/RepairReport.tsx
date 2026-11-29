import { useState } from 'react'
import { Feedback, Modal, ShareLink } from './Common'
import { ScopedVideo } from './ScopedVideo'
import { RepairObservations } from './RepairEvidence'
import {
  displayEta,
  post,
  privateLink,
  useAction,
  type Job,
  type RepairFields,
  type RepairLesson,
  type RepairReport,
  type RepairResult,
  type Text,
} from './api'

export const repairFields = [
  ['workPerformed', 'Durchgeführte Arbeiten', 'Work performed'],
  ['failureReason', 'Fehlerursache', 'Cause of failure'],
  ['part', 'Bauteil oder Ersatzteil', 'Component or spare part'],
  ['nextAction', 'Nächster Schritt', 'Next action'],
] as const satisfies ReadonlyArray<readonly [keyof RepairFields, string, string]>

export const repairResults: Record<RepairResult, [string, string]> = {
  unknown: ['Ergebnis offen', 'Outcome unknown'],
  fixed: ['Behoben', 'Fixed'],
  not_fixed: ['Nicht behoben', 'Not fixed'],
  partial: ['Teilweise behoben', 'Partially fixed'],
  needs_part: ['Ersatzteil benötigt', 'Part required'],
  no_access: ['Kein Zutritt', 'No access'],
}

export function RepairLessons({ lessons, t }: { lessons?: RepairLesson[]; t: Text }) {
  if (!lessons?.length) return null
  return (
    <div className="pl-repair-lessons">
      <h3>{t('Aus früheren Einsätzen', 'From earlier repairs')}</h3>
      <ul>
        {lessons.map((lesson, index) => (
          <li key={index}>{t(lesson.de, lesson.en)}</li>
        ))}
      </ul>
    </div>
  )
}

function ReportEntry({ report, t, staff }: { report: RepairReport; t: Text; staff: boolean }) {
  const [open, setOpen] = useState(false)
  const video = report.videoUrl ? new URL(report.videoUrl, location.href) : undefined
  const resultLabel = repairResults[report.result] ?? repairResults.unknown
  return (
    <details className="pl-repair-history" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {t(...resultLabel)} <time dateTime={report.at}>{displayEta(report.at, t)}</time>
      </summary>
      <dl>
        {repairFields
          .filter(([field]) => report[field])
          .map(([field, de, en]) => (
            <div key={field}>
              <dt>{t(de, en)}</dt>
              <dd>{report[field]}</dd>
            </div>
          ))}
      </dl>
      {report.visual?.status === 'observed' && <RepairObservations visual={report.visual} t={t} />}
      {open &&
        video?.origin === location.origin &&
        (staff ? (
          <video
            className="pl-repair-video"
            controls
            playsInline
            preload="metadata"
            src={video.href}
            aria-label={t('Reparaturvideo ansehen', 'Watch repair video')}
          />
        ) : (
          <ScopedVideo url={video.href} t={t} />
        ))}
    </details>
  )
}

export function RepairHistory({
  reports,
  t,
  staff = false,
}: {
  reports?: RepairReport[]
  t: Text
  staff?: boolean
}) {
  if (!reports?.length) return null
  return (
    <div className="pl-repair-reports">
      <h3>{t('Bestätigte Reparaturberichte', 'Confirmed repair reports')}</h3>
      {reports.map((report) => (
        <ReportEntry key={report.mediaId} report={report} t={t} staff={staff} />
      ))}
    </div>
  )
}

export function StaffRepair({ job, api, t, shareOrigin }: { job: Job; api: string; t: Text; shareOrigin?: string }) {
  const [share, setShare] = useState<{ link: string; expiresAt: string }>()
  const action = useAction()
  if (!job.canInviteTechnician && !job.lessons?.length && !job.reports?.length) return null
  return (
    <div className="pl-staff-repair">
      {job.canInviteTechnician && (
        <button
          className="pl-button"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              const grant = await post<{ technicianUrl: string; expiresAt: string }>(
                api + '/jobs/' + encodeURIComponent(job.id) + '/technician-link',
                {},
                true,
              )
              setShare({ link: privateLink(grant.technicianUrl, '/t/', shareOrigin), expiresAt: grant.expiresAt })
            })
          }
        >
          {t('Auftragslink für Fachkraft', 'Share technician link')} ↗
        </button>
      )}
      <Feedback t={t} error={action.error} />
      <RepairHistory reports={job.reports} t={t} staff />
      <RepairLessons lessons={job.lessons} t={t} />
      {share && (
        <Modal t={t} title={t('Auftragslink teilen', 'Share job link')} close={() => setShare(undefined)}>
          <ShareLink link={share.link} t={t} technician />
          <p className="pl-source">
            {t('Gültig bis', 'Valid until')} {displayEta(share.expiresAt, t)}
          </p>
        </Modal>
      )}
    </div>
  )
}

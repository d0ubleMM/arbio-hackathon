import { useRef, useState } from 'react'
import { Feedback, Modal } from './Common'
import { post, useAction, word, type Text } from './api'
import {
  labelText,
  minuteNames,
  operationsUrl,
  taskNames,
  workOrderLabel,
  type Decision,
  type Minute,
  type Owner,
  type TaskKind,
  type WorkData,
} from './workload-api'
import type { ForecastJob } from './WorkloadForecast'

type Mode = 'assign' | 'decide' | 'task' | 'meeting'
interface Props {
  mode: Mode
  data: WorkData
  t: Text
  close: () => void
  done: () => void
  itemId?: string
  caseId?: string
  jobs?: ForecastJob[]
  owner?: Owner
}
const teamKeys = [
  'maintenance',
  'cleaning',
  'local_ops',
  'guest_comms',
  'guest_experience',
  'central_ops',
  'finance',
]
function OwnerFields({
  data,
  value,
  set,
  t,
  label,
}: {
  data: WorkData
  value: Owner
  set: (owner: Owner) => void
  t: Text
  label: string
}) {
  const people = data.roster.filter((row) => row.team === value.team)
  return (
    <fieldset className="pl-work-owner">
      <legend>{label}</legend>
      <label>
        {t('Team', 'Team')}
        <select required value={value.team} onChange={(e) => set({ team: e.target.value })}>
          {teamKeys.map((team) => (
            <option key={team} value={team}>
              {word(team, t)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('Person', 'Person')}
        <select
          value={value.memberId ?? ''}
          onChange={(e) => set({ ...value, memberId: e.target.value || undefined })}
        >
          <option value="">{t('Gesamtes Team', 'Whole team')}</option>
          {people.map((person) => (
            <option value={person.id} key={person.id}>
              {person.label}
            </option>
          ))}
        </select>
      </label>
    </fieldset>
  )
}
function localInput(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
function taskSelect(value: TaskKind, onChange: (kind: TaskKind) => void, t: Text) {
  return (
    <label>
      {t('Aufgabe', 'Task')}
      <select required value={value} onChange={(e) => onChange(e.target.value as TaskKind)}>
        {Object.entries(taskNames).map(([kind, label]) => (
          <option key={kind} value={kind}>
            {labelText(t, label)}
          </option>
        ))}
      </select>
    </label>
  )
}
export function WorkloadAction({ mode, data, t, close, done, itemId, caseId, jobs = [], owner }: Props) {
  const baseOwner: Owner = { team: owner?.team ?? 'local_ops', memberId: owner?.memberId }
  const [target, setTarget] = useState<Owner>(baseOwner)
  const tickets = jobs.filter((job) => job.kind === 'ticket')
  const [choice, setChoice] = useState('')
  const ticketId = tickets.length === 1 ? tickets[0].ticketId : choice || undefined
  const [decision, setDecision] = useState<Decision>('approve')
  const [task, setTask] = useState<TaskKind>('follow_up')
  const [due, setDue] = useState('')
  const [started, setStarted] = useState(() => localInput(new Date()))
  const [ended, setEnded] = useState('')
  const [notes, setNotes] = useState('')
  const [minutes, setMinutes] = useState<Minute[]>([])
  const [participants, setParticipants] = useState<Owner[]>([baseOwner])
  const [actions, setActions] = useState<Array<Owner & { taskKind: TaskKind }>>([])
  const [meetingId] = useState(() => crypto.randomUUID())
  const request = useRef<{ payload: string; id: string } | undefined>(undefined)
  const sending = useAction()
  const titles = {
    assign: t('Zuständigkeit ändern', 'Reassign work'),
    decide: t('Entscheidung festhalten', 'Log decision'),
    task: t('Aufgabe anlegen', 'Create follow-up'),
    meeting: t('Besprechung importieren', 'Import meeting'),
  }
  async function save() {
    let command: Record<string, unknown>
    if (mode === 'meeting')
      command = {
        kind: 'meeting',
        meetingId,
        startedAt: new Date(started).toISOString(),
        endedAt: ended ? new Date(ended).toISOString() : undefined,
        participants,
        actions,
        minutes,
        ...(notes.trim() ? { transcript: notes.trim() } : {}),
      }
    else if (mode === 'assign') command = { kind: 'assign', itemId, ...target }
    else if (mode === 'decide') command = { kind: 'decide', itemId, decision }
    else
      command = {
        kind: 'task',
        taskKind: task,
        ...target,
        caseId,
        ticketId,
        dueAt: due ? new Date(due).toISOString() : undefined,
      }
    const payload = JSON.stringify(command)
    if (request.current?.payload !== payload) request.current = { payload, id: crypto.randomUUID() }
    await post(
      operationsUrl + (mode === 'meeting' ? '/meetings' : '/decisions'),
      { ...command, requestId: request.current.id },
      true,
    )
    done()
  }
  return (
    <Modal
      t={t}
      title={titles[mode]}
      close={() => {
        if (!sending.busy) close()
      }}
    >
      <form
        className="pl-work-form"
        onSubmit={(e) => {
          e.preventDefault()
          void sending.run(save)
        }}
      >
        {mode === 'decide' && (
          <label>
            {t('Entscheidung', 'Decision')}
            <select value={decision} onChange={(e) => setDecision(e.target.value as Decision)}>
              <option value="approve">{t('Freigeben', 'Approve')}</option>
              <option value="defer">{t('Zurückstellen', 'Defer')}</option>
              <option value="reject">{t('Ablehnen', 'Reject')}</option>
            </select>
          </label>
        )}
        {mode === 'task' && taskSelect(task, setTask, t)}
        {mode === 'task' && tickets.length > 1 && (
          <label>
            {t('Zugehöriger Auftrag', 'Related work order')}
            <select required value={choice} onChange={(event) => setChoice(event.target.value)}>
              <option value="">{t('Auftrag auswählen', 'Choose a work order')}</option>
              {tickets.map((job) => (
                <option key={job.ticketId} value={job.ticketId}>{workOrderLabel(job, data, t)}</option>
              ))}
            </select>
          </label>
        )}
        {mode === 'assign' && tickets.length > 0 && (
          <p className="pl-muted">
            {t(
              'Hier änderst du die Zuständigkeit im Team. Für den Wechsel einer bereits eingeteilten Fachkraft ist die Disposition zuständig.',
              'This changes who coordinates the work. Contact dispatch to change a technician already assigned to a visit.',
            )}
          </p>
        )}
        {(mode === 'assign' || mode === 'task') && (
          <OwnerFields
            data={data}
            value={target}
            set={setTarget}
            label={t('Zuständig', 'Responsible owner')}
            t={t}
          />
        )}
        {mode === 'task' && (
          <label>
            {t('Fällig am (optional)', 'Due date (optional)')}
            <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
          </label>
        )}
        {mode === 'meeting' && (
          <>
            <label>
              {t('Beginn', 'Meeting start')}
              <input
                required
                type="datetime-local"
                value={started}
                onChange={(e) => setStarted(e.target.value)}
              />
            </label>
            <label>
              {t('Ende (optional)', 'End time (optional)')}
              <input
                type="datetime-local"
                min={started ? localInput(new Date(new Date(started).getTime() + 60000)) : undefined}
                value={ended}
                onChange={(e) => setEnded(e.target.value)}
              />
            </label>
            {participants.map((person, i) => (
              <div className="pl-meeting-item" key={i}>
                <OwnerFields
                  data={data}
                  value={person}
                  set={(next) => setParticipants(participants.map((item, j) => (i === j ? next : item)))}
                  t={t}
                  label={t('Teilnahme', 'Participant') + ' ' + (i + 1)}
                />
                {participants.length > 1 && (
                  <button
                    className="pl-text-button"
                    type="button"
                    onClick={() => setParticipants(participants.filter((_, j) => i !== j))}
                  >
                    {t('Entfernen', 'Remove')}
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              className="pl-text-button"
              onClick={() =>
                setParticipants([
                  ...participants,
                  {
                    team: teamKeys.find((team) => !participants.some((p) => p.team === team)) ?? 'local_ops',
                  },
                ])
              }
            >
              {t('Teilnehmende hinzufügen', 'Add participant')}
            </button>
            <details className="pl-meeting-item pl-work-minutes">
              <summary>{t('Protokollpunkte auswählen', 'Select meeting minutes')}</summary>
              {Object.entries(minuteNames).map(([name, text]) => (
                <label key={name}>
                  <input
                    type="checkbox"
                    checked={minutes.includes(name as Minute)}
                    onChange={(e) =>
                      setMinutes(
                        e.target.checked
                          ? [...minutes, name as Minute]
                          : minutes.filter((item) => item !== name),
                      )
                    }
                  />
                  {labelText(t, text)}
                </label>
              ))}
            </details>
            <label>
              {t('Gesprächsnotizen (optional)', 'Meeting notes (optional)')}
              <textarea rows={3} maxLength={12000} value={notes} onChange={(e) => setNotes(e.target.value)} />
            </label>
            {actions.map((entry, i) => (
              <div className="pl-meeting-item pl-meeting-task" key={i}>
                {taskSelect(
                  entry.taskKind,
                  (kind) => setActions(actions.map((a, j) => (i === j ? { ...a, taskKind: kind } : a))),
                  t,
                )}
                <OwnerFields
                  data={data}
                  t={t}
                  value={entry}
                  set={(next) =>
                    setActions(actions.map((a, j) => (i === j ? { ...next, taskKind: a.taskKind } : a)))
                  }
                  label={t('Verantwortlich', 'Action owner')}
                />
                <button
                  type="button"
                  className="pl-text-button"
                  onClick={() => setActions(actions.filter((_, j) => i !== j))}
                >
                  {t('Aufgabe entfernen', 'Remove task')}
                </button>
              </div>
            ))}
            <button
              type="button"
              className="pl-text-button"
              onClick={() => setActions([...actions, { ...participants[0], taskKind: 'follow_up' }])}
            >
              {t('Aufgabe aus Besprechung ergänzen', 'Add meeting action')}
            </button>
          </>
        )}
        <Feedback error={sending.error} t={t} />
        <button type="submit" className="pl-button solid" disabled={sending.busy}>
          {sending.busy
            ? t('Wird gespeichert …', 'Saving …')
            : mode === 'meeting'
              ? t('Besprechung übernehmen', 'Import meeting')
              : t('Speichern', 'Save')}
        </button>
      </form>
    </Modal>
  )
}

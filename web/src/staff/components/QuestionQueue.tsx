import type { QuestionCard, Team } from '@core/contracts'
import { formatSince, minutesSince, staffQuestionText } from '../../app/format'
import { useI18n } from '../../app/i18n'
import { QUEUE_TEAMS } from '../logic'
import { TeamChip } from './Chips'

interface Props {
  questions: QuestionCard[]
  allCount: number
  teamCounts: Partial<Record<Team, number>>
  selectedId: string | null
  team: Team | 'all'
  now: Date
  onSelect: (questionId: string) => void
  onTeam: (team: Team | 'all') => void
}

export function waitingText(t: ReturnType<typeof useI18n>['t'], n: number): string {
  return n === 0 ? t('staff.waitingNone') : n === 1 ? t('staff.waitingOne') : t('staff.waitingMany', { n })
}

/** Left column: only the questions only a person can answer, most guests waiting first. */
export function QuestionQueue({ questions, allCount, teamCounts, selectedId, team, now, onSelect, onTeam }: Props) {
  const { t, lang } = useI18n()
  return (
    <section className="queue" aria-labelledby="queue-title">
      <header className="queue__head">
        <h2 id="queue-title" className="column-title" tabIndex={-1}>
          {t('case.questions')} <span className="workspace-count">{questions.length}</span>
        </h2>
        <p className="quiet queue__sort">{t('staff.queueSort')}</p>
        <label className="queue-team">
          <span className="visually-hidden">{lang === 'de' ? 'Nach Team filtern' : 'Filter by team'}</span>
          <select value={team} onChange={event => onTeam(event.target.value as Team | 'all')}>
            <option value="all">{lang === 'de' ? 'Alle Teams' : 'All teams'} ({allCount})</option>
            {QUEUE_TEAMS.map(value => (
              <option key={value} value={value} disabled={!teamCounts[value] && team !== value}>
                {t(`team.${value}`)} ({teamCounts[value] ?? 0})
              </option>
            ))}
          </select>
        </label>
      </header>
      {questions.length === 0 ? (
        <p className="queue__empty">{t('staff.empty')}</p>
      ) : (
        <ol className="queue__list" aria-label={t('staff.queueTitle')}>
          {questions.map((question) => {
            const selected = question.questionId === selectedId
            const long = minutesSince(question.waitingSince, now) >= 30
            return (
              <li key={question.questionId}>
                <button
                  type="button"
                  className={['qcard', selected && 'is-selected', question.urgency === 'now' && 'is-now'].filter(Boolean).join(' ')}
                  aria-current={selected ? 'true' : undefined}
                  onClick={() => onSelect(question.questionId)}
                  data-question={question.questionId}
                >
                  <span className="qcard__scope">{question.scopeLabel}</span>
                  <span className="qcard__text">{staffQuestionText(question, lang)}</span>
                  <span className="qcard__meta">
                    <span className={['qcard__waiting', question.waitingGuests > 0 && 'is-waiting'].filter(Boolean).join(' ')}>{waitingText(t, question.waitingGuests)}</span>
                    <span className={['qcard__since', 'num', long && 'is-long'].filter(Boolean).join(' ')}>{formatSince(question.waitingSince, now, lang)}</span>
                    <TeamChip team={question.team} />
                  </span>
                </button>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}

import { useLayoutEffect, useRef, useState } from 'react'
import type { GuestStep } from '@core/contracts'
import { formatWindow } from '../../app/format'
import { useI18n } from '../../app/i18n'
import { IconCheck } from '../../app/icons'
import { changedStepIds } from '../logic'

interface Props {
  steps: GuestStep[]
  now: Date
  /** While the guest has something to do, details of other steps give way so the ask stays on the first screen. */
  compact?: boolean
}

/**
 * The vertical track: reported, understood, the work, solved? A step that changes animates once (its line
 * fills, the new state settles in); nothing else moves.
 */
export function StepTrack({ steps, now, compact = false }: Props) {
  const { t, lang } = useI18n()
  const previous = useRef<Map<string, GuestStep['state']>>(new Map())
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set())

  useLayoutEffect(() => {
    const changed = changedStepIds(previous.current, steps)
    if (changed.length) setFresh(new Set(changed))
    previous.current = new Map(steps.map((step) => [step.id, step.state]))
  }, [steps])

  const currentIndex = steps.findIndex((step) => step.state === 'current' || step.state === 'changed')

  return (
    <ol className={compact ? 'track track--compact' : 'track'} aria-label={t('guest.stepsLabel')}>
      {steps.map((step, index) => {
        const reached = index > 0 && steps[index - 1]!.state === 'done'
        const isCurrent = index === currentIndex
        const showDetail = step.detail && !isCurrent && !compact
        const classes = ['track__step', `is-${step.state}`, reached && 'is-reached', fresh.has(step.id) && 'is-fresh'].filter(Boolean).join(' ')
        return (
          <li key={step.id} className={classes} aria-current={isCurrent ? 'step' : undefined}>
            <span className="track__dot" aria-hidden="true">
              {step.state === 'done' && <IconCheck size={14} strokeWidth={2.6} />}
            </span>
            <div className="track__body">
              <p className="track__label">
                {step.label}
                <span className="visually-hidden">: {t(`guest.step.${step.state}`)}</span>
                {step.state === 'changed' && <span className="tag tag--wait">{t('guest.step.changed')}</span>}
              </p>
              {step.window && <p className="track__window num">{formatWindow(step.window, now, lang)}</p>}
              {showDetail && <p className="track__detail">{step.detail}</p>}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

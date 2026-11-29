import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { formatMoney } from '../app/format'
import type { PendingConfirmationView, StaffUiContext, StaffVoiceState, UiNavAction } from './client'
import { useStaffVoiceNav } from './useStaffVoiceNav'
import './staffVoiceBar.css'

export interface StaffVoiceBarProps {
  uiContext: StaffUiContext
  baseUrl?: string
  speakBriefs?: boolean
  localSttAvailable?: boolean
  onStateChange?: (state: StaffVoiceState) => void
  onUiAction?: (action: UiNavAction) => void
  onMutated?: (eventTypes: string[]) => void
  onSessionLost?: (status: 401 | 403) => void
}

function ConfirmationCard({ pending, de, busy, onConfirm, onCancel }: {
  pending: PendingConfirmationView
  de: boolean
  busy: boolean
  onConfirm: (code?: string) => void
  onCancel: () => void
}) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const codeRef = useRef<HTMLInputElement>(null)
  const [code, setCode] = useState('')
  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    if (!busy) codeRef.current?.focus({ preventScroll: true })
  }, [busy])
  const { actionLabel, affectedCases, amount, approvalTotal, storeAs, storeScope, scopeLabel, draftText, note } = pending.effectPreview
  const lang = de ? 'de' : 'en'
  const scope = scopeLabel ?? ({
    case: de ? 'Nur diese Fälle' : 'These cases only',
    unit: de ? 'Wohnung' : 'Unit',
    building: de ? 'Gebäude' : 'Building',
    global: de ? 'Global' : 'Global',
  })[storeScope ?? 'case']
  const storage = storeAs === 'fact'
    ? de ? 'Als Fakt speichern' : 'Save as a fact'
    : storeAs === 'precedent'
      ? de ? 'Als Präzedenzfall speichern' : 'Save as a precedent'
      : undefined

  return (
    <div ref={dialogRef} className="staff-voice-confirm" role="alertdialog" aria-labelledby={titleId} tabIndex={-1}>
      <div className="staff-voice-confirm-header">
        <strong id={titleId}>{actionLabel}</strong>
        <span className="staff-voice-badges">
          {affectedCases > 0 && (
            <span className="staff-voice-chip">
              {affectedCases} {de ? affectedCases === 1 ? 'Fall' : 'Fälle' : affectedCases === 1 ? 'case' : 'cases'}
            </span>
          )}
          {amount && amount.amountMinor !== approvalTotal?.amountMinor && (
            <span className="staff-voice-chip staff-voice-chip-money">
              {de ? 'Betrag' : 'Amount'} {formatMoney(amount, lang)}
            </span>
          )}
          {approvalTotal && (
            <span className="staff-voice-chip staff-voice-chip-money">
              {de ? 'Gesamtfreigabe' : 'Approval total'} {formatMoney(approvalTotal, lang)}
            </span>
          )}
          {storeScope && (
            <span className="staff-voice-chip">
              {storage ? `${storage} · ${scope}` : scope}
            </span>
          )}
          {pending.requiresSecondFactor && (
            <span className="staff-voice-chip staff-voice-chip-warn">
              {de ? 'Zweitfaktor erforderlich' : 'Authenticator code required'}
            </span>
          )}
        </span>
      </div>
      <p className="staff-voice-summary">{pending.summary}</p>
      {draftText && <blockquote className="staff-voice-draft">{draftText}</blockquote>}
      {note && <p className="staff-voice-note">{note}</p>}
      <div className="staff-voice-confirm-actions">
        {pending.requiresSecondFactor && (
          <input
            ref={codeRef}
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={6}
            className="staff-voice-passcode"
            value={code}
            disabled={busy}
            onChange={(event) => setCode(event.currentTarget.value.replace(/\D/g, '').slice(0, 6))}
            placeholder={de ? '6-stelliger Authenticator-Code' : '6-digit authenticator code'}
            aria-label={de ? 'Authenticator-Code' : 'Authenticator code'}
          />
        )}
        <button
          type="button"
          className="staff-voice-btn staff-voice-btn-primary"
          disabled={busy || (pending.requiresSecondFactor && code.length !== 6)}
          onClick={() => {
            const submitted = pending.requiresSecondFactor ? code : undefined
            setCode('')
            onConfirm(submitted)
          }}
        >
          {de ? 'Bestätigen' : 'Confirm'}
        </button>
        <button
          type="button"
          className="staff-voice-btn"
          disabled={busy}
          onClick={() => {
            setCode('')
            onCancel()
          }}
        >
          {de ? 'Abbrechen' : 'Cancel'}
        </button>
      </div>
    </div>
  )
}

export function StaffVoiceBar({ speakBriefs, localSttAvailable = false, ...props }: StaffVoiceBarProps) {
  const de = props.uiContext.language.toLowerCase().startsWith('de')
  const [commandText, setCommandText] = useState('')
  const [autoSpeak, setAutoSpeak] = useState(Boolean(speakBriefs))
  const {
    state, startRecording, stopRecording, cancelCapture, submitText, confirmPending, cancelPending, selectCandidate, stopSpeaking,
  } = useStaffVoiceNav({ ...props, speakBriefs: autoSpeak, localSttAvailable })
  const committing = state.status === 'committing'
  const evaluating = state.status === 'evaluating'
  const listening = state.status === 'listening'

  const onSubmitText = (event: FormEvent) => {
    event.preventDefault()
    if (evaluating || committing || listening || !commandText.trim()) return
    void submitText(commandText)
    setCommandText('')
  }

  return (
    <aside className="staff-voice-bar" aria-label={de ? 'Sprachsteuerung Posteingang' : 'Inbox voice navigator'}>
      {state.pending && (
        <ConfirmationCard
          key={state.pending.pendingActionId}
          pending={state.pending}
          de={de}
          busy={committing || evaluating}
          onConfirm={(code) => void confirmPending(code)}
          onCancel={() => void cancelPending()}
        />
      )}

      {!state.pending && state.disambiguation && state.disambiguation.candidates.length > 0 && (
        <div className="staff-voice-disambig" role="status" aria-live="polite">
          <span>{state.disambiguation.prompt}</span>
          <div className="staff-voice-chip-row">
            {state.disambiguation.candidates.map((candidate) => (
              <button
                key={candidate.key}
                type="button"
                className="staff-voice-choice-chip"
                onClick={() => void selectCandidate(candidate)}
              >
                <span>{candidate.label}</span>
                <small>{Math.round(candidate.probability * 100)}%</small>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="staff-voice-row">
        <form className="staff-voice-form" onSubmit={onSubmitText} autoComplete="off">
          <input
            type="text"
            className="staff-voice-input"
            value={commandText}
            onChange={(event) => setCommandText(event.currentTarget.value)}
            aria-label={de ? 'Befehl' : 'Command'}
            placeholder={de ? '„Nächster dringender Fall“' : '“Next urgent item”'}
          />
          <button type="submit" className="staff-voice-btn" disabled={evaluating || committing || listening}>
            {de ? 'Ausführen' : 'Run'}
          </button>
        </form>

        <button
          type="button"
          className={`staff-voice-mic ${listening ? 'is-listening' : ''}`}
          disabled={!localSttAvailable || evaluating || committing}
          title={!localSttAvailable
            ? de ? 'Lokale Spracherkennung ist nicht verfügbar.' : 'Local speech recognition is unavailable.'
            : undefined}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return
            event.currentTarget.setPointerCapture(event.pointerId)
            void startRecording('pointer')
          }}
          onPointerUp={(event) => { if (event.isPrimary) stopRecording('pointer') }}
          onPointerCancel={(event) => { if (event.isPrimary) cancelCapture('pointer') }}
          onLostPointerCapture={() => cancelCapture('pointer')}
          onKeyDown={(event) => {
            if (event.code !== 'Space' || event.repeat) return
            event.preventDefault()
            void startRecording('key')
          }}
        >
          {listening ? de ? 'Höre zu…' : 'Listening…' : de ? 'Zum Sprechen halten' : 'Hold to talk'}
        </button>

        <label className="staff-voice-toggle">
          <input type="checkbox" checked={autoSpeak} onChange={(event) => setAutoSpeak(event.currentTarget.checked)} />
          <span>{de ? 'Bestätigungen vorlesen' : 'Read confirmations'}</span>
        </label>

        {state.speaking && (
          <button type="button" className="staff-voice-btn" onClick={stopSpeaking}>
            {de ? 'Stopp' : 'Stop'}
          </button>
        )}
      </div>

      {(evaluating || state.message || state.transcript || state.telemetry) && (
        <div className="staff-voice-meta" role="status" aria-live="polite">
          <span className="staff-voice-status-text">
            {evaluating
              ? de ? 'Befehl wird geprüft…' : 'Checking command…'
              : state.message || (state.transcript ? `“${state.transcript}”` : '')}
          </span>
          {state.telemetry && (
            <span className="staff-voice-telemetry">
              {state.telemetry.model} · {state.telemetry.latencyMs} ms · {state.telemetry.outputTokens} out tokens · {state.telemetry.intent} (
              {Math.round(state.telemetry.intentProb * 100)}%)
            </span>
          )}
        </div>
      )}
    </aside>
  )
}

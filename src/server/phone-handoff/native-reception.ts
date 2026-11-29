import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { CaseId, HandoverReason } from '@core/contracts'
import { phoneDigits } from '../../adapters/vonage/phone'
import type { NativeMedia } from './native-media'
import { NATIVE_MEDIA_PATH } from './provider'

export interface NativeCaller {
  caseId: CaseId
  guestLeg: string
  conversation: string
  sender: string
  language: string
  /** Re-resolves this WhatsApp caller, booking and call generation. */
  permitted(finishing?: boolean): boolean
  answered(): void
}
type Mode = 'agent' | 'staff'
type Actions = Record<string, unknown>[]
type Cleanup = () => Promise<void> | void
type Session = {
  bound: NativeCaller
  ref: string
  stage: 'choice' | 'agent' | 'notes' | 'staff' | 'ending' | 'done'
  started: number
  deadline: number
  notes: boolean
  noAnswer?: boolean
  handoverReason: HandoverReason
  agentCompleted: boolean
  confirmedEnd: Promise<boolean>
  confirm: (value: boolean) => void
  finishing: boolean
  media?: NativeMedia
  grant?: string
  opening?: Promise<void>
  cleanup?: Cleanup
  closing?: Promise<void>
  afterAgent?: Promise<Actions | undefined>
  choices: Map<string, { digit: string; stage: Session['stage']; actions: Actions }>
}
interface Options {
  origin: string
  number: string
  now?: () => number
  startAgent(input: {
    call: NativeCaller
    media: NativeMedia
    active: () => boolean
    handoff: (reason: HandoverReason) => void
    end: () => void
  }): Promise<Cleanup>
  startHuman(input: {
    call: NativeCaller
    handoverReason: HandoverReason
    ref: string
    media: NativeMedia
    active: () => boolean
    notes: () => boolean
    onNoAnswer: () => void
    confirmHangup: () => Promise<boolean>
  }): Promise<Cleanup>
  setNotes(ref: string, granted: boolean): void
  alert(call: NativeCaller, reason: HandoverReason): Promise<void>
}
const choice = z.object({
  uuid: z.string().optional(),
  conversation_uuid: z.string(),
  from: z.string(),
  to: z.string(),
  dtmf: z.object({ digits: z.string().max(1).nullish(), timed_out: z.boolean().optional() }),
})
const controlTtl = 90_000
const maxCall = 2 * 3600_000
const maxSessions = 128
const token = () => randomBytes(32).toString('base64url')

/** Both WebSocket connections belong to the same original WhatsApp caller's NCCO.
 * Only the current call can exchange its one-use media grant. The staff connection has no Gemini audio. */
export function createNativeReception(options: Options) {
  const calls = new Map<string, Session>()
  const grants = new Map<string, Session>()
  const now = options.now ?? Date.now
  const origin = new URL(options.origin)
  const endpoint = new URL(NATIVE_MEDIA_PATH, origin)
  endpoint.protocol = 'wss:'
  const url = (s: Session, action: string) =>
    new URL('/api/phone/whatsapp/' + s.bound.guestLeg + '/agent/' + action, origin).href
  const talk = (s: Session, de: string, en: string) => {
    const german = s.bound.language.startsWith('de')
    return { action: 'talk', text: german ? de : en, language: german ? 'de-DE' : 'en-US' }
  }
  const bye = (s: Session) => [
    talk(
      s,
      'Danke für deinen Anruf. Du erreichst uns weiterhin in diesem WhatsApp-Chat.',
      'Thank you for calling. You can reach us in this WhatsApp chat.',
    ),
  ]
  const input = (s: Session, action: string) => ({
    action: 'input',
    type: ['dtmf'],
    dtmf: { maxDigits: 1, timeOut: 12 },
    eventUrl: [url(s, action)],
    eventMethod: 'POST',
  })
  function welcome(s: Session) {
    return [
      {
        ...talk(
          s,
          'Willkommen bei Arbio. Drücke die Eins, wenn dich die KI Google Gemini hören und dir helfen darf. Für die Rezeption drücke die Zwei oder bleib in der Leitung. Mit der Null kannst du auch während des KI-Gesprächs zur Rezeption wechseln.',
          'Welcome to Arbio. Press one to share your voice with Google Gemini AI for assistance, or press two or stay on the line for reception. You can also press zero during the AI conversation to reach reception.',
        ),
        bargeIn: true,
      },
      input(s, 'choice'),
    ]
  }
  const urgent = (s: Session) => s.handoverReason === 'safety' || s.handoverReason === 'guest_distress'
  function notesPrompt(s: Session) {
    return [
      {
        ...talk(
          s,
          'Du bleibst in diesem Anruf. Ich verbinde dich mit der Rezeption. Dürfen wir das Gespräch für vereinbarte Aufträge mitschreiben, wenn auch das Team zustimmt? Eins für ja, zwei für ein Gespräch ohne Mitschrift. Mit der Raute kannst du die Mitschrift jederzeit stoppen.',
          'Stay on this call while I connect you to reception. If the team also agrees, may we transcribe your conversation to file the work you agree? Press one for yes or two for no notes. Press the hash key at any time to stop taking notes.',
        ),
        bargeIn: true,
      },
      input(s, 'notes'),
    ]
  }
  function live(s: Session, finishing = false) {
    return (
      calls.get(s.bound.guestLeg) === s &&
      s.stage !== 'done' &&
      now() < s.deadline &&
      s.bound.permitted(finishing)
    )
  }
  function revoke(s: Session) {
    if (s.grant) grants.delete(s.grant)
    s.grant = undefined
  }
  function connect(s: Session, mode: Mode): Actions {
    revoke(s)
    s.stage = mode
    s.grant = token()
    grants.set(s.grant, s)
    s.deadline = now() + controlTtl
    const after = mode === 'agent' ? 'after-agent' : 'after-staff'
    return [
      {
        action: 'connect',
        timeout: 20,
        limit: 7200,
        endpoint: [
          {
            type: 'websocket',
            uri: endpoint.href,
            'content-type': 'audio/l16;rate=16000',
            authorization: { type: 'custom', value: 'Bearer ' + s.grant },
          },
        ],
      },
      {
        action: 'notify',
        payload: { ref: s.ref, step: after },
        eventUrl: [url(s, after)],
        eventMethod: 'POST',
      },
      ...bye(s),
    ]
  }

  function stopMedia(s: Session): Promise<void> {
    if (s.closing) return s.closing
    const media = s.media
    s.media = undefined
    media?.close()
    const ended = Promise.resolve(s.opening).then(async () => {
      const cleanup = s.cleanup
      s.cleanup = undefined
      await cleanup?.()
    })
    s.closing = ended
      .catch(() => {})
      .finally(() => {
        s.closing = undefined
      })
    return s.closing
  }
  function end(s: Session, confirmed = false) {
    if (s.stage === 'done' || s.stage === 'ending') return s.closing
    revoke(s)
    s.finishing = confirmed && s.stage === 'staff'
    s.confirm(s.finishing)
    s.stage = 'ending'
    s.deadline = now() + controlTtl
    const media = s.media
    if (!s.finishing) media?.close()
    const cleanup = s.closing ?? Promise.resolve(s.opening).then(() => s.cleanup?.())
    s.closing = cleanup
      .catch(() => {})
      .finally(() => {
        s.media = undefined
        s.stage = 'done'
        calls.delete(s.bound.guestLeg)
        media?.close()
      })
    return s.closing
  }
  function offer(bound: NativeCaller, retry: boolean): Actions | undefined {
    const same = calls.get(bound.guestLeg)
    if (same) return live(same) && same.stage === 'choice' ? welcome(same) : bye(same)
    if (retry || calls.size >= maxSessions || !bound.permitted()) return
    let confirm!: (value: boolean) => void
    const confirmedEnd = new Promise<boolean>((resolve) => {
      confirm = resolve
    })
    const s: Session = {
      bound,
      ref: randomUUID(),
      confirm,
      confirmedEnd,
      finishing: false,
      stage: 'choice',
      started: now(),
      deadline: now() + controlTtl,
      notes: false,
      handoverReason: 'guest_requested',
      agentCompleted: false,
      choices: new Map(),
    }
    calls.set(bound.guestLeg, s)
    return welcome(s)
  }
  async function afterAgent(s: Session): Promise<Actions> {
    revoke(s)
    if (s.agentCompleted) {
      await end(s)
      return bye(s)
    }
    s.stage = 'notes'
    s.deadline = now() + controlTtl
    await stopMedia(s)
    if (!live(s)) return bye(s)
    if (!urgent(s)) return notesPrompt(s)
    return [
      talk(
        s,
        'Ich verbinde dich mit der Rezeption. Wenn beide zustimmen, können wir vereinbarte Aufträge mitschreiben. Eins im Gespräch erlaubt das, Raute stoppt es.',
        'Connecting you to reception now. If you both agree, we can note the work you agree on. During the call, press one to allow notes or hash to stop them.',
      ),
      ...connect(s, 'staff'),
    ]
  }
  async function control(
    leg: string,
    action: string,
    body: Record<string, unknown>,
  ): Promise<Actions | undefined> {
    const s = calls.get(leg)
    if (!s || !live(s)) return
    if (action === 'after-agent' || action === 'after-staff') {
      const notice = z.object({ ref: z.string(), step: z.string() }).safeParse(body.payload ?? body)
      if (
        !notice.success ||
        notice.data.ref !== s.ref ||
        notice.data.step !== action ||
        (body.conversation_uuid !== undefined && body.conversation_uuid !== s.bound.conversation)
      )
        return
      if (action === 'after-staff') {
        if (s.stage !== 'staff') return
        // This callback is reached while the original guest leg is still in the NCCO.
        const closing = s.noAnswer
          ? [
              talk(
                s,
                'Die Rezeption konnte gerade nicht abnehmen. Dein Anliegen liegt dem Team vor. Du erreichst uns weiterhin hier im Chat.',
                'Reception could not pick up. Your case is with the team and you can continue in this chat.',
              ),
            ]
          : bye(s)
        await end(s)
        return closing
      }
      if (s.afterAgent) {
        if (s.stage === 'notes' || (s.stage === 'staff' && urgent(s) && s.grant)) return s.afterAgent
        return
      }
      if (s.stage !== 'agent') return
      s.afterAgent = afterAgent(s)
      return s.afterAgent
    }
    const p = choice.safeParse(body)
    if (
      !p.success ||
      p.data.conversation_uuid !== s.bound.conversation ||
      phoneDigits(p.data.from) !== s.bound.sender ||
      phoneDigits(p.data.to) !== options.number
    )
      return
    const digit = p.data.dtmf.digits ?? ''
    // Vonage can omit the leg UUID on a keypad timeout. Only allow the no-consent default in that case.
    const silentTimeout = !digit && p.data.dtmf.timed_out === true
    if (p.data.uuid !== leg && !(p.data.uuid === undefined && silentTimeout)) return
    const prior = s.choices.get(action)
    if (prior) {
      const stillPending = s.stage === prior.stage && (s.stage === 'notes' || !!s.grant)
      return stillPending && digit === prior.digit ? prior.actions : undefined
    }
    let actions: Actions
    if (action === 'choice' && s.stage === 'choice') {
      if (digit === '1') actions = connect(s, 'agent')
      else if (digit === '2' || digit === '0' || silentTimeout) {
        s.stage = 'notes'
        s.deadline = now() + controlTtl
        actions = notesPrompt(s)
      } else {
        return welcome(s)
      }
    } else if (action === 'notes' && s.stage === 'notes') {
      await s.closing
      if (!live(s)) return
      const concurrent = s.choices.get(action)
      if (concurrent) return concurrent.digit === digit ? concurrent.actions : undefined
      if (s.stage !== 'notes') return
      s.notes = digit === '1'
      actions = connect(s, 'staff')
    } else return
    s.choices.set(action, { digit, stage: s.stage, actions })
    return actions
  }
  function authorize(bearer: string) {
    const s = grants.get(bearer)
    if (!s || !live(s) || s.grant !== bearer || (s.stage !== 'staff' && s.stage !== 'agent')) return
    const mode = s.stage
    revoke(s)
    return (media: NativeMedia) => {
      if (!live(s) || s.stage !== mode || s.media) {
        media.close()
        return
      }
      s.media = media
      s.deadline = s.started + maxCall
      s.bound.answered()
      const active = () => live(s) && s.stage === mode && s.media === media
      const handoff = (reason: HandoverReason) => {
        if (active()) {
          if (s.handoverReason !== 'safety') s.handoverReason = reason
          if (urgent(s)) void options.alert(s.bound, s.handoverReason)
          media.clear()
          media.close()
        }
      }
      const finished = () => {
        if (active()) {
          s.agentCompleted = true
          media.close()
        }
      }
      media.onDigit((digit) => {
        if (!active()) return
        if (mode === 'agent' && digit === '0') handoff('guest_requested')
        if (mode === 'staff' && (digit === '#' || (urgent(s) && digit === '1'))) {
          s.notes = digit === '1'
          options.setNotes(s.ref, s.notes)
        }
      })
      s.opening = Promise.resolve()
        .then(async () => {
          if (!active()) return
          s.cleanup =
            mode === 'agent'
              ? await options.startAgent({ call: s.bound, media, active, handoff, end: finished })
              : await options.startHuman({
                  call: s.bound,
                  handoverReason: s.handoverReason,
                  ref: s.ref,
                  media,
                  active: () => active() || (s.finishing && live(s, true)),
                  notes: () => s.notes,
                  onNoAnswer: () => {
                    if (active()) s.noAnswer = true
                  },
                  confirmHangup: () => s.confirmedEnd,
                })
        })
        .catch(() => {
          if (active()) media.close()
        })
      media.onClose(() => {
        if (s.media !== media || s.stage === 'ending' || s.stage === 'done') return
        // Keep the guest leg available for its authenticated follow-up NCCO.
        s.deadline = now() + controlTtl
        if (mode === 'staff') s.deadline = now() + 5_000
        else void stopMedia(s)
      })
    }
  }
  const sweep = setInterval(() => {
    for (const s of calls.values()) if (s.stage !== 'ending' && !live(s)) void end(s)
  }, 1000)
  sweep.unref()
  return {
    offer,
    control,
    authorize,
    active(ref: string) {
      for (const s of calls.values())
        if (s.ref === ref && (s.stage === 'staff' || (s.stage === 'ending' && s.finishing)) && live(s, true))
          return true
      return false
    },
    busy(id: CaseId) {
      return [...calls.values()].some((s) => s.bound.caseId === id && s.stage !== 'done' && live(s, true))
    },
    ended(leg: string, confirmed: boolean) {
      const s = calls.get(leg)
      if (s) void end(s, confirmed)
    },
    async close() {
      clearInterval(sweep)
      await Promise.all([...calls.values()].map((s) => end(s)))
    },
  }
}

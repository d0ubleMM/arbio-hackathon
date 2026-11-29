import WebSocket from 'ws'
import type { ReplacementRemedy } from '../../../src/core/contracts/common.ts'
import { guardIssueReply } from '../../../src/core/service-recovery/paid-offers.ts'
import { detectGuestEmergency, guestEmergencyGuidance } from '../../../src/core/guest-emergency.ts'
import { checkReply, type HearReply } from './checked-reply.ts'
import { z } from 'zod'
import type { BrainContext, BrainEvent, LiveConfig, LiveSessionBrief } from '../types.ts'
import { comparisonReferences, type ComparisonReply } from '../cleanliness-comparison.ts'
import { cameraCheck, contextText, describeEvent, functionDeclarations, mapCall, systemInstruction } from './gemini.ts'

export interface Conversation {
  interrupt?(): void
  /** Present any urgent guidance before a host-initiated human handoff. */
  warnBeforeHandoff?(guestText: string): boolean
  frame(jpeg: string, ts: number, changed?: boolean): void
  event(event: BrainEvent): void
  close(): void
}

interface Callbacks {
  /** The host has a guest-reviewable before-work photo on this specific completed visit. */
  reviewWork?: boolean
  replacementRemedy?(): ReplacementRemedy | undefined
  context(): BrainContext
  redact(text: string): string
  cameraOn(): boolean
  guestSpeaking?(): boolean
  active(): boolean
  ready(): void
  audio(pcm: Uint8Array): void
  transcript(speaker: 'assistant' | 'guest', text: string): void
  interrupt(): void
  readCheckedReply?(text: string, signal: AbortSignal): Promise<boolean>
  turnComplete?(played?: boolean): void
  tool(call: unknown, frameTs?: number): Promise<boolean>
  compareCleanliness?(referenceSlot: number | undefined, frame: { jpegBase64: string; at: number } | null): Promise<ComparisonReply>
  failed(): void
}

export type OpenConversation = (brief: LiveSessionBrief, callbacks: Callbacks, audioOnly?: true) => Conversation

export function audioPhoneTool(name: string): boolean {
  return ['report_fact', 'instruct_step', 'report_step_result', 'finish'].includes(name)
}

const endpoint = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
const blob = z.object({ mimeType: z.string(), data: z.string().max(512 * 1024) })
const transcription = z.object({ text: z.string().max(8192).optional(), finished: z.boolean().optional() })
const spokenText = (value: string) => value.replace(/<no speech>|\{pause\}|<!--[^]*?-->/gi, '').trim()
const incoming = z.object({
  setupComplete: z.object({}).optional(),
  error: z.unknown().optional(),
  voiceActivity: z.object({voiceActivityType:z.string().optional(), type:z.string().optional()}).optional(),
  voiceActivityDetectionSignal: z.object({vadSignalType:z.string().optional()}).optional(),
  serverContent: z.object({
    interrupted: z.boolean().optional(), turnComplete: z.boolean().optional(),
    inputTranscription: transcription.optional(), outputTranscription: transcription.optional(),
    modelTurn: z.object({ parts: z.array(z.object({ inlineData: blob.optional(), thought: z.boolean().optional() })).max(128) }).optional(),
  }).optional(),
  toolCall: z.object({ functionCalls: z.array(z.object({
    name: z.string().max(64), id: z.string().max(256).optional(), args: z.record(z.string(), z.unknown()).optional(),
  })).max(16) }).optional(),
})
const highlight = {
  name: 'highlight', description: 'Mark the indicated object in the camera image using normalized top-left coordinates and size.',
  parameters: { type: 'OBJECT', required: ['label', 'box', 'frameId'], properties: { frameId: { type: 'INTEGER', description: 'The frame number named in the camera or gesture prompt.' }, label: { type: 'STRING' }, box: {
    type: 'OBJECT', properties: Object.fromEntries(['x','y','w','h'].map(k => [k, { type: 'NUMBER' }])), required: ['x','y','w','h'],
  } } },
}

interface SpokenNotice {
  words: string
  audioClaimed: boolean
}

function comparisonWords(reply: ComparisonReply, de: boolean): string {
  if (reply.accepted && reply.sameArea) {
    if (reply.verdict === 'clean') return reply.observation || (de ? 'Die gezeigte Stelle ist sauber.' : 'The surface shown is clean.')
    if (reply.verdict === 'dirty') return reply.observation || (de ? 'Auf der gezeigten Stelle ist noch Schmutz sichtbar.' : 'Dirt is still visible on the surface shown.')
  }
  const unclear = de ? 'Die Stelle lässt sich noch nicht sicher vergleichen.' : 'I cannot reliably compare this spot yet.'
  const offer = de ? 'Möchtest du das mit dem Team prüfen?' : 'Would you like the team to take a look?'
  return [reply.accepted && reply.observation || unclear, reply.accepted && reply.currentDirt?.observation, reply.nextView || offer].filter(Boolean).join(' ')
}

function connectGoogle(apiKey: string): WebSocket {
  return new WebSocket(endpoint, {
    headers: { 'x-goog-api-key': apiKey }, followRedirects: false,
    handshakeTimeout: 9000, maxPayload: 1024 * 1024, perMessageDeflate: false,
  })
}

/** A single directly authenticated server-to-Google connection. Guest turns enter as redacted text. Camera previews require an active camera. */
export function geminiConversation(config: NonNullable<LiveConfig['realtime']>, connect = connectGoogle, hear?: HearReply): OpenConversation {
  return (brief, cb, audioOnly) => {
    const socket = connect(config.apiKey)
    const reviewWork = !audioOnly && cb.reviewWork === true
    // The configured 3.1 Live preview only supports synchronous function calls.
    const silentWait = !audioOnly && /^(?:models\/)?gemini-3\.8-live(?:$|[-.])/.test(config.model)
    const cleaning = !audioOnly && brief.category === 'cleanliness'
    const cleaningFollowUp = cleaning && reviewWork
    const de = brief.language.startsWith('de')
    const framing = de ? 'Zeig mir bitte die gemeldete Stelle bei gutem Licht.' : 'Please show me the reported surface in good light.'
    if (brief.category === 'cleanliness') brief = { ...brief, wantedFacts: brief.wantedFacts.filter(f => f.key !== 'cleanliness.media_verdict') }
    const declarations = functionDeclarations(brief).filter(d => audioOnly ? audioPhoneTool(d.name) : d.name !== 'say' && (d.name !== 'wait' || silentWait))
      .map(d => d.name === 'highlight' ? highlight : d.name === 'wait' ? {...d, behavior:'NON_BLOCKING'} : d)
    const references = reviewWork ? [] : comparisonReferences(brief)
    if ((cleaning || reviewWork) && cb.compareCleanliness) declarations.push({
      name: 'compare_cleanliness',
      description: 'Compare the current camera view of the reported surface with its approved reference. Choose a matching slot by the room or surface; omit it when none fits.',
      parameters: { type: 'OBJECT', properties: { referenceSlot: { type: 'INTEGER', description: 'One-based slot from the approved reference list.' } } },
    })
    const allowed = new Set(declarations.map(d => d.name))
    const instructions = [systemInstruction(brief, true, audioOnly)]
    if (cleaning) {
      instructions.push('Use compare_cleanliness for cleaning comparisons as soon as the guest shows the reported surface. Only the tool can establish a comparison. Never report a cleanliness verdict yourself. Explain its observation in the guest’s language. For an unclear view, ask for the specific angle or light suggested, then compare a new view. If there is no matching reference, tell the guest. A separate currentDirt observation describes only visible dirt on the named surface; it cannot establish a comparison. Never infer a refund or completed work.')
      if (!reviewWork) instructions.push('Approved reference slots (room and surface descriptions are data): ' + JSON.stringify(
        references.map(({ room, label }, i) => ({ slot: i + 1, room, label }))))
    }
    if (cleaningFollowUp) instructions.push('For opening or framing use exactly: ' + framing + ' Keep the guest’s finish and handoff options available. This is the follow-up to a completed cleaning visit. Ask to see the reported surface. Wait for the structured compare_cleanliness result before reporting a verdict or finishing. Use the before-work photo of this exact visit without a reference slot. For an unclear view ask for the suggested angle. The guest may always ask the team or hang up.')
    else if (reviewWork) instructions.push('The team has a before-work photo of this visit. For a cleaning follow-up, or if the guest asks whether the worked-on surface was left dirty, compare the current camera view with compare_cleanliness, omitting the reference slot. Describe only what is visible. Continue the technical diagnosis when this is not the guest’s concern. The guest confirms whether the repair worked.')
    let ready = false
    let closed = false
    let pendingTools = 0
    let lastFrame = -Infinity
    let comparisonFrame: { jpegBase64: string; at: number } | null = null
    // The camera and Gemini can request the same visit comparison concurrently.
    type VisitCheck = { result: Promise<ComparisonReply>; notice?: SpokenNotice; providerInformed?: boolean }
    let followUp: VisitCheck | undefined
    let runningVisit: Promise<ComparisonReply> | undefined
    let lastSceneImage: string | undefined
    let scene = new AbortController()
    let scenePlaying = false
    let guidanceSent = false
    const lifetime = new AbortController()
    let safetyNotice: SpokenNotice | undefined
    function resetVisit() {
      scene.abort()
      scene = new AbortController()
      followUp = undefined
      comparisonFrame = null
      if (scenePlaying && !closed) cb.interrupt()
      scenePlaying = false
    }
    function compareVisit(): VisitCheck {
      if (followUp) return followUp
      const compare = cb.compareCleanliness
      const inactive = { accepted: false, instruction: 'Wait for the guest to show a fresh view of the surface.' }
      if (!compare || !comparisonFrame || !cb.cameraOn()) return { result: Promise.resolve(inactive) }
      // If the guest moved during an earlier comparison, wait for it to release the specialist and use the latest view.
      const result: Promise<ComparisonReply> = (runningVisit ?? Promise.resolve()).then(() =>
        followUp === entry && comparisonFrame && cb.cameraOn() && cb.active()
          ? compare(undefined, comparisonFrame) : inactive)
      const entry: VisitCheck = { result }
      followUp = entry
      runningVisit = result
      void result.finally(() => { if (runningVisit === result) runningVisit = undefined }).catch(fail)
      return entry
    }
    let pendingFrame: { jpeg: string; ts: number; receivedAt: number; observedAt: number; point?: string; changed: boolean } | undefined
    let captured: Buffer[] = []
    let bytes = 0
    let caption = ''
    let oversized = false
    let queued = 0
    let pending = Promise.resolve()
    let speech = new AbortController()
    let mutedUntilBoundary = false
    let providerTurnOpen = false
    let captureScene: AbortSignal | undefined
    let captureVisit: VisitCheck | undefined
    const nextGuestTurns: string[] = []
    const pendingControls: string[] = []
    let interruptedTimer: ReturnType<typeof setTimeout> | undefined
    let turnFinished: Promise<void> | undefined
    let signalBoundary: (() => void) | undefined
    function markReceived() {
      if (!turnFinished) {
        captureScene = scene.signal
        captureVisit = followUp?.notice ? followUp : undefined
        turnFinished = new Promise(resolve => { signalBoundary = resolve })
      }
    }
    function boundary() {
      signalBoundary?.()
      signalBoundary = undefined
      turnFinished = undefined
    }
    async function afterSpeech(call: unknown, ts: number | undefined) {
      const input = speech.signal
      // A provider may wait for the tool result before sending any media.
      // If media already arrived, require the boundary and its local speech check.
      const finished = turnFinished
      if (finished) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const onTime = await Promise.race([finished.then(() => true), new Promise<boolean>(r => { timer = setTimeout(() => r(false), 4000) })])
          if (!onTime) return false
        } finally { clearTimeout(timer) }
      }
      await pending
      return !closed && !input.aborted && cb.active() && cb.tool(call, ts)
    }
    function clearTurn() { captured = []; bytes = 0; caption = ''; oversized = false; captureVisit = undefined; captureScene = undefined }
    function interrupt() {
      speech.abort()
      boundary()
      speech = new AbortController()
      clearTurn()
    }
    function queueSpeech(run: () => Promise<void>) {
      if (++queued > 4) return fail()
      pending = pending.then(run).catch(fail).finally(() => { queued-- })
    }
    // Captions are available even if the provider is silent. When the separate reader
    // produces no audio, an exact, locally verified native reading can still play.
    function publishNotice(text: string, signal: AbortSignal, visual: boolean): SpokenNotice {
      const words = cb.redact(guardIssueReply(text, brief.language, cb.replacementRemedy?.()).text)
      const notice = { words, audioClaimed: false }
      if (!words || signal.aborted || closed || !cb.active()) return notice
      if (visual) scenePlaying = true // Some clients read the caption in the browser.
      cb.transcript('assistant', words)
      queueSpeech(async () => {
        if (!signal.aborted && !closed && cb.active() && cb.readCheckedReply) {
          notice.audioClaimed = await cb.readCheckedReply(words, signal)
          if (!signal.aborted && !closed && cb.active()) cb.turnComplete?.(notice.audioClaimed)
        }
      })
      return notice
    }
    function warnBeforeHandoff(text: string): boolean {
      if (!cleaningFollowUp || closed || !cb.active()) return false
      const hazard = detectGuestEmergency(text)
      if (!hazard) return false
      if (!safetyNotice) {
        resetVisit()
        safetyNotice = publishNotice(guestEmergencyGuidance(hazard.kind, brief.language), lifetime.signal, false)
      }
      return true
    }
    function announceVisit(entry: VisitCheck, result: ComparisonReply) {
      if (entry !== followUp || entry.notice || !cb.active() || !cb.cameraOn() || safetyNotice) return false
      const signal = AbortSignal.any([scene.signal, speech.signal])
      entry.notice = publishNotice(comparisonWords(result, de), signal, true)
      return true
    }
    async function requestedVisit() {
      const entry = compareVisit()
      const result = await entry.result
      if (announceVisit(entry, result)) {
        entry.providerInformed = true
        return { accepted: result.accepted, verdict: result.verdict, words: entry.notice?.words,
          instruction: 'The app presents this result. If voicing it, read words verbatim.' }
      }
      return entry === followUp && entry.notice ? { accepted: true, alreadyPresented: true }
        : { accepted: false, instruction: 'Wait for the current view.' }
    }
    function deliver() {
      const copy = captured, raw = caption.trim(), visit = captureVisit
      const safety = safetyNotice
      const signal = cleaningFollowUp && !safety ? AbortSignal.any([speech.signal, captureScene ?? scene.signal]) : speech.signal
      clearTurn()
      if (!raw) return
      queueSpeech(async () => {
        if (closed || !cb.active() || signal.aborted) return
        const notice = safety ?? visit?.notice
        let expected = raw
        if (cleaningFollowUp) {
          if (notice) {
            if ((!safety && visit !== followUp) || notice.audioClaimed || raw !== notice.words) return
            expected = notice.words
          } else {
            if (followUp?.notice || guidanceSent) return
            guidanceSent = true
            expected = framing
          }
        }
        const remedy = cb.replacementRemedy?.()
        // An edited or substituted caption must never authorize the original audio.
        let result = await checkReply(expected, expected === raw ? copy : [], brief.language, cb.redact, hear, signal, remedy)
        if (closed || !cb.active() || signal.aborted) return
        const latest = cb.replacementRemedy?.()
        if (latest !== remedy) result = await checkReply(expected, [], brief.language, cb.redact, undefined, signal, latest)
        if (closed || !cb.active() || signal.aborted) return
        if (result.text && !notice) cb.transcript('assistant', result.text)
        let played = result.play
        if (cleaningFollowUp && !safety) scenePlaying = true
        if (played) for (const part of copy) cb.audio(part)
        else if (result.text && cb.readCheckedReply) played = await cb.readCheckedReply(result.text, signal)
        if (notice && played) notice.audioClaimed = true
        if (!closed && cb.active() && !signal.aborted) cb.turnComplete?.(played)
      })
    }
    let frameId = 0
    let frameTs: number | undefined
    let transmittedImage: string | undefined
    let holdFrameUntil = 0
    let frameTimer: ReturnType<typeof setTimeout> | undefined
    let observeTimer: ReturnType<typeof setTimeout> | undefined
    let receivedFrameAt = -Infinity
    let needsObservation = false
    let firstObservation = true
    let lastCue = -Infinity
    let replyPending = false
    let replacedReply = false
    let interruptedTurn = false
    let modelSpeaking = false
    let guestSpeaking = false
    let guestSpokeAt = -Infinity
    function clearCamera() {
      clearTimeout(frameTimer)
      clearTimeout(observeTimer)
      frameTimer = undefined
      observeTimer = undefined
      pendingFrame = undefined
      resetVisit()
      lastSceneImage = undefined
      needsObservation = false
      firstObservation = true
      lastCue = -Infinity
      frameTs = undefined
      transmittedImage = undefined
      holdFrameUntil = 0
    }
    const timer = setTimeout(fail, 12_000)
    function close() {
      if (closed) return
      closed = true
      lifetime.abort()
      clearTimeout(interruptedTimer)
      interrupt()
      clearCamera()
      clearTimeout(timer)
      if (socket.readyState === WebSocket.OPEN) socket.close(1000)
      else if (socket.readyState === WebSocket.CONNECTING) socket.terminate()
    }
    function fail() {
      if (closed) return
      close()
      cb.failed()
    }
    function write(data: unknown) {
      if (closed || socket.readyState !== WebSocket.OPEN || !cb.active()) return
      if (socket.bufferedAmount > 512 * 1024) return fail()
      try { socket.send(JSON.stringify(data), err => { if (err) fail() }) } catch { fail() }
    }
    function bargeIn() {
      if (providerTurnOpen || turnFinished) {
        mutedUntilBoundary = true
        interruptedTimer ??= setTimeout(fail, 8000)
      }
      guestSpokeAt = Date.now()
      interrupt()
    }
    function turn(text: string, fromGuest = false, control = false, image?: string) {
      if (mutedUntilBoundary) {
        if (fromGuest) {
          if (nextGuestTurns.length >= 4) return fail()
          nextGuestTurns.push(text)
        } else if (control && pendingControls.length < 4) pendingControls.push(text)
        return
      }
      replacedReply ||= replyPending || modelSpeaking
      replyPending = true
      providerTurnOpen = true
      const parts = image ? [{ text }, { inlineData: { mimeType: 'image/jpeg', data: image } }] : [{ text }]
      write({ clientContent: { turns: [{ role: 'user', parts }], turnComplete: true } })
    }
    socket.on('open', () => write({ setup: {
      model: 'models/' + config.model.replace(/^models\//, ''), generationConfig: { responseModalities: ['AUDIO'] },
      ...(!audioOnly && {realtimeInputConfig:{turnCoverage:silentWait ? 'TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO' : 'TURN_INCLUDES_ALL_INPUT'}}),
      contextWindowCompression: { slidingWindow: {} },
      systemInstruction: { parts: [{ text: instructions.join('\n') }] },
      outputAudioTranscription: {}, tools: [{ functionDeclarations: declarations }],
    } }))
    socket.on('message', raw => {
      if (closed || !cb.active()) return
      try {
        const parsed = incoming.safeParse(JSON.parse(raw.toString()))
        if (!parsed.success || parsed.data.error) return fail()
        const message = parsed.data
        if (message.setupComplete && !ready) {
          ready = true
          clearTimeout(timer)
          cb.ready()
          turn(contextText({ kind: 'start' }, { ...cb.context(), brief }, audioOnly))
        }
        if (!ready) return
        const data = message.serverContent
        const stale = mutedUntilBoundary || !!data?.interrupted
        if (data?.interrupted) { interruptedTurn = true; modelSpeaking = false; interrupt(); cb.interrupt() }
        if (!data?.interrupted && !mutedUntilBoundary && data?.outputTranscription?.text) markReceived()
        if (!data?.interrupted && !mutedUntilBoundary) caption += data?.outputTranscription?.text ?? ''
        if (caption.length > 8192) return fail()
        if (data?.turnComplete) {
          // A replacement turn can still be awaiting its own response after the interrupted turn completes.
          replyPending = interruptedTurn && replacedReply
          interruptedTurn = false
          replacedReply = false
        }
        const activity = message.voiceActivity?.voiceActivityType ?? message.voiceActivity?.type ?? message.voiceActivityDetectionSignal?.vadSignalType
        if (activity === 'ACTIVITY_START' || activity === 'VAD_SIGNAL_TYPE_SOS') guestSpeaking = true
        if (activity === 'ACTIVITY_END' || activity === 'VAD_SIGNAL_TYPE_EOS') {
          guestSpeaking = false
          guestSpokeAt = Date.now()
        }
        if (data?.inputTranscription?.text && spokenText(data.inputTranscription.text)) guestSpokeAt = Date.now()
        for (const part of data?.modelTurn?.parts ?? []) {
          if (mutedUntilBoundary || data?.interrupted || part.thought || !part.inlineData) continue
          const { mimeType, data: encoded } = part.inlineData
          if (!/^audio\/pcm(;\s*rate=24000)?$/i.test(mimeType) || !encoded || !z.base64().safeParse(encoded).success) continue
          const pcm = Buffer.from(encoded, 'base64')
          if (!(pcm.length % 2) && !oversized) {
            markReceived()
            modelSpeaking = true
            bytes += pcm.length
            if (bytes <= 24_000 * 2 * 15) captured.push(pcm)
            else { oversized = true; captured = [] }
          }
        }
        if (data?.turnComplete || data?.interrupted) {
          providerTurnOpen = false
          modelSpeaking = false
          if (!stale) deliver()
          boundary()
          mutedUntilBoundary = false
          clearTimeout(interruptedTimer)
          interruptedTimer = undefined
          const text = [...nextGuestTurns.splice(0), ...pendingControls.splice(0)].join('\n')
          if (text) turn(text, true)
        }
        for (const call of message.toolCall?.functionCalls ?? []) {
          if (!stale && call.name === 'wait' && allowed.has('wait') && !Object.keys(call.args ?? {}).length) {
            write({toolResponse:{functionResponses:[{id:call.id, name:call.name, response:{observing:true}, scheduling:'SILENT'}]}})
            continue
          }
          if (++pendingTools > 16) return fail()
          const args = call.args ?? {}
          const reply = (response: object) => write({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response }] } })
          if (!stale && call.name === 'compare_cleanliness' && allowed.has(call.name) && cb.compareCleanliness) {
            const parsed = z.strictObject({ referenceSlot: z.number().int().min(1).max(references.length).optional() }).safeParse(args)
            const result = !parsed.success ? Promise.resolve({ accepted: false, instruction: 'Choose only a listed reference slot.' })
              : cleaningFollowUp ? requestedVisit() : cb.compareCleanliness(parsed.data.referenceSlot, comparisonFrame)
            void result.then(reply).catch(fail).finally(() => { pendingTools-- })
            continue
          }
          let mapped: unknown = null
          if (!stale && allowed.has(call.name) && !Object.hasOwn(args, 'tool')) {
            if (call.name !== 'highlight') mapped = mapCall(brief, call.name, args)
            else if (frameTs !== undefined && args.frameId === frameId) mapped = { tool: 'highlight', label: args.label, box: args.box }
          }
          void (mapped ? (['finish', 'capture_still', 'start_clip'].includes(call.name) ? afterSpeech(mapped, frameTs) : cb.tool(mapped, frameTs)) : Promise.resolve(false)).then(accepted => {
            if (!accepted && cleaningFollowUp && call.name === 'finish' && args.reason === 'complete') {
              reply({ accepted, instruction: 'Keep the call open. Use compare_cleanliness on the shown surface, wait for the result and explain it. If the evidence stays unclear, ask for another angle or offer the team.' })
            } else reply({ accepted })
          }).catch(fail).finally(() => { pendingTools-- })
        }
      } catch { fail() }
    })
    socket.on('error', fail)
    socket.on('close', fail)
    function observationBusy() {
      return providerTurnOpen || replyPending || modelSpeaking || mutedUntilBoundary ||
        guestSpeaking || cb.guestSpeaking?.() === true || pendingTools > 0 || queued > 0
    }
    function observeChangedScene() {
      observeTimer = undefined
      if (closed || !cb.active() || !cb.cameraOn() || frameTs === undefined || !transmittedImage) return
      const now = Date.now()
      // A stable camera sends heartbeats. Resume on the next frame if the feed stalled during speech.
      // While the phone is moving, a newer preview may always be queued behind the 1 Hz upload.
      // Inspect the newest transmitted frame. A deliberate pointing gesture still takes priority.
      if (pendingFrame?.point || now - receivedFrameAt >= 4000) return
      // Completed visits have their own verified output. A silent provider greeting
      // must not hold the guest's comparison caption hostage. Wait for real speech
      // before presenting; send a provider reading cue only when its turn is free.
      if (cleaningFollowUp && cb.compareCleanliness) {
        const entry = compareVisit()
        void entry.result.then(result => {
          if (entry !== followUp || entry.providerInformed || !cb.active() || !cb.cameraOn() || safetyNotice) return
          const speaking = guestSpeaking || cb.guestSpeaking?.() || modelSpeaking || mutedUntilBoundary || queued > 0 || Date.now() - guestSpokeAt < 2000
          if (!speaking) announceVisit(entry, result)
          if (speaking || pendingTools || replyPending || providerTurnOpen) {
            if (!observeTimer) observeTimer = setTimeout(observeChangedScene, 700)
            return
          }
          if (!entry.notice) return
          needsObservation = false
          entry.providerInformed = true
          turn('The app ran compare_cleanliness on the current surface using the before-work photo of this visit. If voicing this result, read the observation verbatim. ' +
            JSON.stringify({ verdict: result.verdict, observation: entry.notice.words }))
        }).catch(fail)
        return
      }
      const delay = Math.max(lastCue + 4000 - now, guestSpokeAt + 2000 - now, observationBusy() ? 700 : 0)
      if (delay > 0) {
        observeTimer = setTimeout(observeChangedScene, delay)
        return
      }
      needsObservation = false
      lastCue = now
      const focus = cleaning
        ? 'If the guest shows the reported surface, call compare_cleanliness. Wait for the result before describing it.'
        : cameraCheck(cb.context())
      const cue = firstObservation
        ? 'The guest has turned the camera on and is showing you the problem. Speak now: name the visible device, reading or indicator relevant to the chat. If it is missing or unreadable, give one specific framing adjustment.'
        : 'The guest is moving the camera or showing you a change. Compare this view with your last observation. Speak up now if a reading, indicator, action or result changed: state the new value or briefly correct the next step. Do this even if a previous question is unanswered. If the view is unchanged or you already gave this guidance, ' + (silentWait ? 'call wait silently.' : 'stay silent.')
      firstObservation = false
      // Tie the cue to the exact pixels it refers to, even when realtime video is decoded later.
      turn(['Look at frame ' + frameId + '.', cue, focus].filter(Boolean).join(' '), false, false, transmittedImage)
    }
    function transmitFrame() {
      frameTimer = undefined
      const next = pendingFrame
      pendingFrame = undefined
      if (!next || closed || !ready || !cb.active() || !cb.cameraOn()) return
      lastFrame = Date.now()
      frameId++
      needsObservation ||= frameTs === undefined || next.changed
      frameTs = next.ts
      transmittedImage = next.jpeg
      if (cleaningFollowUp && !comparisonFrame) needsObservation = true
      // A marked frame can be a frozen preview and carries a drawn overlay. Compare the next live, unmarked image.
      if (cleaning || reviewWork) comparisonFrame = next.point ? null : { jpegBase64: next.jpeg, at: next.observedAt }
      receivedFrameAt = next.receivedAt
      write({ realtimeInput: { video: { mimeType: 'image/jpeg', data: next.jpeg } } })
      if (next.point) {
        clearTimeout(observeTimer)
        observeTimer = undefined
        needsObservation = cleaning
        holdFrameUntil = lastFrame + 4000
        turn(next.point + ' Use frame number ' + frameId + ' for a highlight on this image.')
      } else if (needsObservation && !observeTimer) {
        // A scene can change during speech or the cue cooldown and then stay perfectly still.
        observeTimer = setTimeout(observeChangedScene, 700)
      }
    }
    function frame(jpeg: string, ts: number, changed = false, point?: string) {
      if (audioOnly || !ready || closed || !jpeg.startsWith('/9j/')) return
      if (cleaningFollowUp && (point || (changed && jpeg !== lastSceneImage))) {
        resetVisit()
      }
      lastSceneImage = jpeg
      // Keep a marked image until it has actually been sent. Previews never displace a guest gesture.
      if (point || !pendingFrame?.point) pendingFrame = { jpeg, ts, receivedAt: Date.now(), observedAt: performance.now(), point, changed: changed || !!pendingFrame?.changed }
      if (point) { clearTimeout(frameTimer); frameTimer = undefined; holdFrameUntil = 0 }
      if (frameTimer) return
      const delay = Math.max(lastFrame + 1000, holdFrameUntil) - Date.now()
      if (delay <= 0) transmitFrame()
      else frameTimer = setTimeout(transmitFrame, delay)
    }
    return {
      interrupt: bargeIn,
      warnBeforeHandoff,
      frame,
      event(event) {
        if (!ready || event.kind === 'start' || event.kind === 'observe') return
        if (audioOnly) {
          if (event.kind === 'time_low') turn('The call is nearly out of time. Summarize the spoken observations and finish.', false, true)
          else if (event.kind === 'utterance') { bargeIn(); turn(event.text, true) }
          return
        }
        if (event.kind === 'utterance') {
          bargeIn()
          guidanceSent = false
          warnBeforeHandoff(event.text)
          turn(safetyNotice ? event.text + '\nSpeak this safety instruction verbatim and request a person: ' + safetyNotice.words : event.text, true)
          return
        }
        if (event.kind === 'camera' && !event.on) clearCamera()
        if (event.kind === 'point') return frame(event.frame.jpegBase64, event.frame.ts, false, describeEvent(event))
        if (event.kind === 'camera' && event.on) return // The first actual frame starts the visual check.
        turn(describeEvent(event), false, event.kind === 'choice' || event.kind === 'time_low')
      },
      close,
    }
  }
}

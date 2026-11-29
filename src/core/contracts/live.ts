/**
 * Live inspection contract.
 *
 * A live inspection is a voice + camera session in which the assistant guides the guest ("show that closer",
 * "from the other side"), highlights what it is looking at and collects the evidence a craftsman needs.
 *
 * Division of labour:
 * - The LIVE ENGINE (directory /live) runs the session. It never creates tickets and never promises times,
 *   money or outcomes. It returns observations and evidence.
 * - The CASE ENGINE (directory /src) turns that result into facts, a plan the guest confirms, and tickets.
 *
 * This file is deliberately self-contained (no imports) so that both sides can depend on it.
 * Case briefs and persisted results exclude guest names, phone numbers, e-mail addresses and access codes.
 */

export type LiveSessionId = string
export type LiveFactValue = string | number | boolean | string[] | null

/** A fact the session should try to establish. Only keys listed in the brief may be reported back. */
export interface LiveFactSpec {
  key: string
  type: 'enum' | 'boolean' | 'number' | 'text'
  options?: string[]
  description: string
}

/** A piece of evidence the craftsman needs, e.g. "type plate of the boiler" or "error code on the display". */
export interface LiveEvidenceSpec {
  id: string
  description: string
  kind: 'still' | 'clip'
  required: boolean
  hint?: string
}

/**
 * Something the guest can try themselves while the assistant watches, e.g. "close the tap fully".
 * The wording comes from the playbook; the assistant may rephrase it for speech but may not invent steps.
 */
export interface LiveSelfHelpStep {
  id: string
  instruction: string
  /** What the assistant should see or hear if the step worked, e.g. "no more drops for five seconds". */
  successCheck?: string
}

/** What the case engine hands to the live engine when a session starts. */
export interface LiveSessionBrief {
  /** Opaque case reference. */
  caseRef: string
  /** BCP-47 language the guest speaks, e.g. "de" or "en". */
  language: string
  /** Playbook category if already known, e.g. "hot_water"; null if the session has to find out. */
  category: string | null
  /**
   * Why the session exists. The normal path is a recorded video; a live session is the step after it:
   * 'clarify_recording' means an uploaded recording left something unclear (see openPoints).
   */
  trigger: 'guest_called' | 'clarify_recording' | 'assistant_suggested'
  /** For 'clarify_recording': what the recording left unclear, as short lines. */
  openPoints: string[]
  /** Redacted guest-visible messages from this case before the call. */
  recentChat?: { role: 'guest' | 'agent'; text: string }[]
  wantedFacts: LiveFactSpec[]
  knownFacts: { key: string; value: LiveFactValue }[]
  /** Steps the assistant may walk the guest through in real time, in order of preference. */
  selfHelp: LiveSelfHelpStep[]
  /** In priority order. */
  wantedEvidence: LiveEvidenceSpec[]
  /** Reference pictures of the same apartment (for example taken after the last cleaning). */
  reference: { mediaRef: string; room?: string; label?: string; cleaningComparisonApproved?: true }[]
  limits: { maxSeconds: number; maxStills: number; maxClipSeconds: number }
}

/** Camera guidance the assistant can give. Each has a fixed, translated on-screen prompt. */
export type LiveGuidance =
  | 'closer'
  | 'further'
  | 'other_side'
  | 'hold_still'
  | 'more_light'
  | 'show_label'
  | 'show_whole_room'
  | 'pan_left'
  | 'pan_right'

/** Rectangle relative to the frame the model saw. All values 0..1, origin top-left. */
export interface LiveBox {
  x: number
  y: number
  w: number
  h: number
}

export type LiveEndReason = 'complete' | 'guest_ended' | 'cannot_see' | 'needs_human' | 'timeout' | 'error'

/**
 * The closed set of things the model may do during a session. Model output that does not validate against
 * this union is dropped and logged; nothing else the model produces has any effect.
 */
export type LiveToolCall =
  | { tool: 'say'; text: string }
  | { tool: 'request_camera'; reason: string }
  | { tool: 'guide'; instruction: LiveGuidance; target?: string }
  | { tool: 'highlight'; box: LiveBox; label: string; ttlMs?: number }
  | { tool: 'clear_highlight' }
  | { tool: 'capture_still'; label: string; evidenceId?: string; room?: string; box?: LiveBox }
  | { tool: 'start_clip'; label: string; evidenceId?: string }
  | { tool: 'stop_clip' }
  | { tool: 'report_fact'; key: string; value: LiveFactValue; confidence: number }
  /** Walk the guest through a step from brief.selfHelp. The stepId must exist in the brief. */
  | { tool: 'instruct_step'; stepId: string }
  /** What the assistant observed after the guest tried a step. worked=null means it could not tell. */
  | { tool: 'report_step_result'; stepId: string; worked: boolean | null; observation: string }
  | { tool: 'show_steps'; steps: LiveStep[] }
  | { tool: 'offer_choices'; prompt: string; choices: LiveChoice[] }
  | { tool: 'finish'; summary: string[]; reason: LiveEndReason }

export interface LiveStep {
  label: string
  state: 'done' | 'current' | 'upcoming'
}

export interface LiveChoice {
  id: string
  label: string
}

export interface LiveSessionState {
  phase: 'connecting' | 'listening' | 'thinking' | 'speaking' | 'inspecting' | 'ended'
  cameraRequested: boolean
  cameraOn: boolean
  /** True while a still or clip is being captured. The client must show a recording indicator. */
  recording: boolean
  evidence: { id: string; description: string; done: boolean }[]
  steps: LiveStep[]
  secondsLeft: number
}

/** Server to client. Binary frames (assistant audio) may be sent alongside these JSON messages. */
export type LiveServerMessage =
  | { type: 'state'; state: LiveSessionState }
  /**
   * Sent after hello when a media room is used: the guest's credentials for the room. The device then joins
   * the room instead of capturing and playing audio itself. A fresh token is sent on resume.
   */
  | { type: 'room'; applicationId: string; sessionId: string; token: string; expiresAt: string }
  /** A colleague joined or left the room. While present, the assistant only listens. */
  | { type: 'colleague'; present: boolean }
  | { type: 'caption'; speaker: 'assistant' | 'guest'; text: string; final: boolean }
  | { type: 'audio_format'; encoding: 'pcm16'; sampleRate: number; channels: 1 }
  | { type: 'guide'; instruction: LiveGuidance; target?: string }
  | { type: 'instruction'; stepId: string; text: string }
  /**
   * Freeze-frame highlight: frameTs is the timestamp of a preview frame the device sent earlier. The device
   * keeps its last few frames, shows that exact frame frozen and draws the box on it, so the box stays
   * correct while the camera moves.
   */
  | { type: 'highlight'; box: LiveBox; label: string; frameTs: number; ttlMs: number }
  | { type: 'clear_highlight' }
  /** The server asks the device to capture: a full-resolution still, or to start or stop a clip. */
  | { type: 'capture'; captureId: string; kind: 'still' | 'clip_start' | 'clip_stop'; label: string; maxSeconds?: number }
  /** Barge-in: drop assistant audio that is still queued on the device. */
  | { type: 'audio_flush' }
  | { type: 'recording'; active: boolean; label?: string }
  | { type: 'still_captured'; label: string; evidenceId?: string }
  | { type: 'choices'; prompt: string; choices: LiveChoice[] }
  | { type: 'ended'; reason: LiveEndReason }
  | { type: 'error'; code: string; message: string }

/** Normalized point relative to the frame. Values 0..1, origin top-left. */
export interface LivePoint {
  x: number
  y: number
}

/** Client to server. Binary frames (microphone audio, 16-bit PCM) may be sent alongside these JSON messages. */
export type LiveClientMessage =
  | { type: 'hello'; sessionToken: string; consent: { recording: boolean; geminiLive?: boolean }; capabilities: { camera: boolean; microphone: boolean } }
  | { type: 'audio_format'; encoding: 'pcm16'; sampleRate: number; channels: 1 }
  /** Low-rate, low-resolution preview frame. */
  | { type: 'frame'; ts: number; width: number; height: number; jpegBase64: string; sceneChanged?: boolean; detail?: {box: LiveBox; jpegBase64: string} }
  /**
   * The guest pointed at or circled something in the video (with their hand in front of the camera, or by
   * tapping / circling on the picture). The attached preview frame carries the visual mark so the model sees
   * the exact spot; full-resolution evidence stills remain clean.
   */
  | {
      type: 'point'
      mode: 'point' | 'circle'
      source: 'hand' | 'pointer'
      x: number
      y: number
      box?: LiveBox
      ts: number
      width: number
      height: number
      jpegBase64: string
    }
  /** Full-resolution answer to a capture request of kind 'still'. */
  | { type: 'still'; captureId: string; width: number; height: number; jpegBase64: string }
  /** Recorded clip for a capture request. Empty dataBase64 means the take was interrupted and is discarded. */
  | { type: 'clip'; captureId: string; mime: string; durationMs: number; dataBase64: string }
  /** End of a push-to-talk turn: the server flushes speech-to-text instead of waiting for silence. */
  | { type: 'turn_end' }
  | { type: 'camera'; on: boolean }
  | { type: 'choice'; id: string }
  | { type: 'text'; text: string }
  | { type: 'end' }

export interface LiveStill {
  mediaRef: string
  label: string
  room?: string
  evidenceId?: string
  box?: LiveBox
  atSeconds: number
}

export interface LiveClip {
  mediaRef: string
  label: string
  evidenceId?: string
  fromSeconds: number
  toSeconds: number
}

/** Server-bound visual comparison. IDs refer to the approved source actually used for the pixel comparison. */
export interface LiveCleanlinessComparison {
  verdict: 'clean' | 'dirty' | 'unclear'
  sameArea: boolean
  observation: string
  nextView?: string
  referenceMediaId?: string
  referencePurpose?: 'clean_reference' | 'before_work'
  sourceTicketId?: string
  /** Independent current-image finding, restricted to a previously established complaint area. */
  currentDirt?: { area: string; observation: string }
}

/** What the live engine returns to the case engine when a session ends. */
export interface LiveInspectionResult {
  sessionId: LiveSessionId
  caseRef: string
  startedAt: string
  endedAt: string
  endReason: LiveEndReason
  cleanlinessComparison?: LiveCleanlinessComparison
  /** Only keys that were listed in the brief. */
  facts: { key: string; value: LiveFactValue; confidence: number }[]
  /** Outcome of every self-help step that was tried during the session. */
  selfHelp: { stepId: string; worked: boolean | null; observation: string }[]
  stills: LiveStill[]
  clips: LiveClip[]
  /**
   * Set when the media room was recorded. The case engine downloads it later through
   * LiveMediaRoom.fetchRecording and stores it as media of the case.
   */
  roomRecording?: { recordingId: string; durationSeconds?: number }
  transcript: { speaker: 'assistant' | 'guest'; text: string; at: string; messageId?: string }[]
  /** What was seen, as short lines in the guest's language. Shown back to the guest for confirmation. */
  summary: string[]
  /** Ids from wantedEvidence that could not be captured. */
  missingEvidence: string[]
}

export type LiveProgressEvent =
  | { type: 'started'; sessionId: LiveSessionId; caseRef: string; at: string }
  /** A media room exists. The case engine mints staff tokens for it itself; the live engine never does. */
  | { type: 'room_ready'; sessionId: LiveSessionId; caseRef: string; at: string; roomId: string }
  | { type: 'colleague_changed'; sessionId: LiveSessionId; caseRef: string; at: string; present: boolean }
  | { type: 'camera_changed'; sessionId: LiveSessionId; caseRef: string; at: string; on: boolean }
  | { type: 'evidence_captured'; sessionId: LiveSessionId; caseRef: string; at: string; evidenceId?: string; mediaRef: string }
  | { type: 'fact_reported'; sessionId: LiveSessionId; caseRef: string; at: string; key: string }
  | { type: 'step_result'; sessionId: LiveSessionId; caseRef: string; at: string; stepId: string; worked: boolean | null }
  | { type: 'ended'; sessionId: LiveSessionId; caseRef: string; at: string; reason: LiveEndReason }

/** Implemented by the case engine, called by the live engine. The only way media leaves the live engine. */
export interface LiveSessionSink {
  replacementRemedy?(caseRef: string, sessionId: LiveSessionId): import('./common.ts').ReplacementRemedy | undefined
  /** A completed visit on this case has a before-work photo approved for this guest review. */
  canReviewCompletedWork?(caseRef: string, sessionId: string): boolean
  /** Compare a current, consented preview without persisting the pixels. The host resolves the reference. */
  compareCleanliness?(input: {
    caseRef: string
    sessionId: string
    referenceMediaId?: string
    jpeg: Uint8Array
    active: () => boolean
  }): Promise<LiveCleanlinessComparison>
  /** A locally analyzed turn from the sole authorized guest on this connection. */
  guestVoiceTurn?(turn: { caseRef: string; sessionId: LiveSessionId; messageId: string; text: string; emotion: import('./voice-emotion-types.ts').VoiceEmotionResult }, active: () => boolean): Promise<'accepted' | 'handover' | 'discarded'>
  storeMedia(input: { caseRef: string; bytes: Uint8Array; mime: string; kind: 'photo' | 'video' | 'audio' }): Promise<{ mediaRef: string }>
  loadMedia(mediaRef: string): Promise<{ bytes: Uint8Array; mime: string } | undefined>
  progress(event: LiveProgressEvent): void
  completed(result: LiveInspectionResult): Promise<void>
}

/**
 * Optional real-time media room for a live session (Vonage Video). Without it the guest's browser talks to
 * the live engine directly over its own socket. With it:
 * - the guest joins a video room from the browser and publishes camera and microphone;
 * - the room's audio is bridged to the live engine in both directions, so the assistant is heard as a
 *   normal participant (echo cancellation and barge-in then work like in any call);
 * - a colleague from the back office can join the same room, see what the guest shows and take over;
 * - the room can be recorded as evidence for the ticket.
 * Camera frames for the model still come from the guest's device (see LiveClientMessage 'frame'/'still').
 */
export interface LiveMediaRoom {
  create(input: { caseRef: string }): Promise<{ roomId: string }>
  /** Short-lived credentials for one participant. Never hand a staff token to a guest. */
  token(input: { roomId: string; role: 'guest' | 'staff'; ttlSeconds: number }): Promise<{
    applicationId: string
    sessionId: string
    token: string
    expiresAt: string
  }>
  /**
   * Bridges the room's audio. Resolves once the provider has connected the audio stream (for include
   * 'guest': once the guest publishes). May be called again for the same room after the bridge closed.
   * include 'guest' (default) carries only the guest's microphone, so that a colleague who joined is not
   * transcribed; 'all' carries every participant.
   */
  connectAudio(input: { roomId: string; sampleRate: 16000 | 24000; include?: 'guest' | 'all' }): Promise<LiveRoomAudio>
  /**
   * Who is in the room right now, by the role in their token. Called on every change and once immediately.
   * Returns an unsubscribe function. The live engine goes listen-only while staff is greater than zero.
   */
  onParticipants(roomId: string, handler: (participants: { guests: number; staff: number }) => void): () => void
  /** Only after the guest has consented to recording; the device shows the indicator the whole time. */
  startRecording(roomId: string): Promise<{ recordingId: string; stopPending?: true }>
  stopRecording(recordingId: string): Promise<{ durationSeconds?: number; recordingId?: string }>
  /** Server-side download of a finished recording. undefined while the provider is still processing it. */
  fetchRecording(recordingId: string): Promise<{ bytes: Uint8Array; mime: string } | undefined>
  close(roomId: string): Promise<void>
}

export interface LiveRoomAudio {
  /**
   * Audio of the other participants only, as 16-bit little-endian mono PCM at the agreed sample rate.
   * It never contains what was written through this bridge: the assistant must not hear itself.
   */
  onAudio(handler: (pcm16: Uint8Array) => void): void
  /**
   * Audio written here is heard by everyone in the room. The bridge queues it, re-frames it to the
   * provider's frame size and sends it in real time; callers do not pace.
   */
  write(pcm16: Uint8Array): void
  /**
   * Resolves when everything written so far has been sent to the room. Because the bridge paces in real time,
   * the devices play it out within network latency (typically 100 to 300 ms) after this resolves.
   */
  whenPlayed(): Promise<void>
  /** Barge-in: drop audio that was written but not sent yet and tell the provider to drop what it buffered. */
  clear(): void
  onClose(handler: () => void): void
  close(): void
}

/** A WebSocket-like duplex connection to one guest device. */
export interface LiveSocket {
  send(message: LiveServerMessage | Uint8Array): void
  onMessage(handler: (message: LiveClientMessage | Uint8Array) => void): void
  onClose(handler: () => void): void
  close(code?: number): void
}

/** Implemented by the live engine, called by the server. */
export interface LiveInspectionService {
  /**
   * The host supplies the reservation redactor for typed input, captions, history and recorded findings.
   * A guest who starts a native Gemini Live call shares their microphone audio before transcription and
   * preview frames while the camera is on. Recording consent separately controls evidence capture.
   */
  create(
    brief: LiveSessionBrief,
    opts?: { redact?: (text: string) => string; active?: () => boolean; audioOnly?: true; requestsTeamAudio?: (guestText: string) => boolean },
  ): Promise<{ sessionId: LiveSessionId; sessionToken: string; expiresAt: string }>
  /** Returns true only after authenticating the guest connection. Re-attaching with the same token resumes the session. */
  attach(sessionToken: string, socket: LiveSocket): boolean
  /** Admission can also wait for an ended session whose report is still being filed. */
  hasSession?(sessionId: LiveSessionId, includeFinishing?: boolean): boolean
  end(sessionId: LiveSessionId, reason: LiveEndReason): Promise<void>
}

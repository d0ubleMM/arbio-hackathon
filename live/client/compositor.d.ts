import type { LiveBox, LivePoint, LiveStep } from '../../src/core/contracts/live.ts'
import type { GestureEvent, HandFeedback, MediaRect } from './gesture.js'

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface StreamLayout {
  pad: number
  topBar: Rect
  pipRect: Rect | null
  promptCard: Rect
}

export interface ProgressModel {
  segments: ('done' | 'current' | 'upcoming')[]
  doneEvidence: number
  totalEvidence: number
}

export interface ReturnStreamState {
  cameraOn: boolean
  hasLiveVideo: boolean
  isFrozenFrame?: boolean
  mediaSource: CanvasImageSource | null
  mediaW: number
  mediaH: number
  phase: string
  phaseLabel?: string
  voiceActive: boolean
  recording: boolean
  cameraRequested?: boolean
  cameraRequestEyebrow?: string
  lockedBadgeText?: string
  defaultVoiceHeadline?: string
  eyebrow: string
  headline: string
  guestLine?: string
  cues?: string[]
  guideText?: string
  toastText?: string
  steps?: LiveStep[]
  evidence?: { id: string; description: string; done: boolean }[]
  highlight?: { box: LiveBox; label: string } | null
  committedMark?: GestureEvent | null
  committedMarkAlpha?: number
  trail?: LivePoint[]
  hand?: HandFeedback | null
}

export function computeStreamLayout(w: number, h: number, opts?: { hasPip?: boolean }): StreamLayout
export function highlightAnchor(box: LiveBox): { x: number; y: number; showBox: boolean }
export function pickLoupePlacement(
  pin: LivePoint,
  rect: MediaRect,
  radius: number,
  bounds?: { minY: number; maxY: number },
  avoidRect?: { x: number; y: number; w: number; h: number } | null,
): LivePoint
export function deriveProgressSegments(
  steps?: LiveStep[],
  evidence?: { id: string; description: string; done: boolean }[],
): ProgressModel
export function renderReturnStreamFrame(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  state: ReturnStreamState,
  nowMs?: number,
): StreamLayout

export class ReturnStreamCompositor {
  constructor(canvas: HTMLCanvasElement, getFrameState: (nowMs: number) => ReturnStreamState)
  start(): void
  stop(): void
  draw(ts?: number): void
  captureStream(fps?: number): MediaStream | null
}

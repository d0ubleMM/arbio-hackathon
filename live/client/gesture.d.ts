import type { LiveBox, LivePoint } from '../../src/core/contracts/live.ts'

export interface MediaRect {
  ox: number
  oy: number
  dw: number
  dh: number
}

export interface StageRect {
  left: number
  top: number
  width: number
  height: number
}

export interface HandGestureSample {
  gesture: 'point' | 'pinch' | 'none'
  tip: LivePoint | null
}

export interface GestureEvent {
  mode: 'point' | 'circle'
  source: 'hand' | 'pointer'
  x: number
  y: number
  box?: LiveBox
  path: LivePoint[]
}

export interface HandFeedback {
  active: boolean
  tip: LivePoint | null
  mode: 'idle' | 'dwell' | 'drawing' | 'cooldown'
  dwellProgress: number
  trail: LivePoint[]
}

export interface HandTrackerOptions {
  smoothAlpha?: number
  dwellRadius?: number
  dwellMs?: number
  circleMinPath?: number
  circleMinBox?: number
  loopCloseDist?: number
  pauseCompleteMs?: number
  lostGraceMs?: number
  cooldownMs?: number
}

export function clamp01(n: number): number
export function dist(a: LivePoint, b: LivePoint): number
export function mediaRect(stageW: number, stageH: number, mediaW: number, mediaH: number): MediaRect
export function clientToNormalized(clientX: number, clientY: number, stageRect: StageRect, mediaW: number, mediaH: number): LivePoint | null
export function trailLength(points: LivePoint[]): number
export function boundsOfPath(points: LivePoint[], pad?: number): LiveBox
export function simplifyPath(points: LivePoint[], maxPts?: number): LivePoint[]
export function classifyHandGesture(landmarks: readonly LivePoint[] | null | undefined): HandGestureSample

export class HandGestureTracker {
  constructor(opts?: HandTrackerOptions)
  reset(): void
  update(sample: HandGestureSample | null, now: number): { event: GestureEvent | null; feedback: HandFeedback }
}

export function classifyPointerStroke(points: LivePoint[]): GestureEvent | null
export function drawGestureMark(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  mark: GestureEvent,
  opts?: Partial<MediaRect> & { alpha?: number },
): void
export function drawLiveOverlay(ctx: CanvasRenderingContext2D, rect: MediaRect, state: { trail: LivePoint[]; hand: HandFeedback | null }): void

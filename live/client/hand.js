// Real-time browser hand tracking using self-hosted MediaPipe HandLandmarker.
// Lazily initializes only when the camera turns on; degrades silently if WASM/model is unavailable.

const MODULE_URL = new URL('./vendor/mediapipe/vision_bundle.mjs', import.meta.url).href
const WASM_BASE = new URL('./vendor/mediapipe/wasm', import.meta.url).href
const MODEL_URL = new URL('./models/hand_landmarker.task', import.meta.url).href

export class HandTracker {
  constructor(video, onLandmarks) {
    this.video = video
    this.onLandmarks = onLandmarks
    this.landmarker = null
    this.loading = null
    this.running = false
    this.raf = 0
    this.lastDetectAt = 0
    this.lastVideoTime = -1
    this.unavailable = false
  }

  async #ensureLoaded() {
    if (this.landmarker) return this.landmarker
    if (this.unavailable) return null
    if (this.loading) return this.loading
    this.loading = (async () => {
      try {
        const mod = await import(MODULE_URL)
        const { FilesetResolver, HandLandmarker } = mod
        const fileset = await FilesetResolver.forVisionTasks(WASM_BASE)
        const opts = (delegate) => ({
          baseOptions: { modelAssetPath: MODEL_URL, delegate },
          runningMode: 'VIDEO',
          numHands: 1,
          minHandDetectionConfidence: 0.55,
          minHandPresenceConfidence: 0.55,
          minTrackingConfidence: 0.5,
        })
        try {
          this.landmarker = await HandLandmarker.createFromOptions(fileset, opts('GPU'))
        } catch {
          this.landmarker = await HandLandmarker.createFromOptions(fileset, opts('CPU'))
        }
        return this.landmarker
      } catch (err) {
        this.unavailable = true
        console.info('[hand] client hand tracking unavailable, using pointer & Gemini vision', err?.message ?? err)
        return null
      } finally {
        this.loading = null
      }
    })()
    return this.loading
  }

  async start() {
    if (this.running) return
    this.running = true
    const lm = await this.#ensureLoaded()
    if (!lm || !this.running) return
    this.#loop()
  }

  stop() {
    this.running = false
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
    this.lastVideoTime = -1
    this.onLandmarks(null, performance.now())
  }

  #loop() {
    if (!this.running) return
    this.raf = requestAnimationFrame((now) => {
      this.#step(now)
      this.#loop()
    })
  }

  #step(now) {
    const v = this.video
    if (!this.landmarker || !v || v.readyState < 2 || !v.videoWidth || document.hidden) return
    // ~15 fps throttle keeps CPU & battery light on phones while air-drawing stays smooth.
    if (now - this.lastDetectAt < 65) return
    if (v.currentTime === this.lastVideoTime) return
    this.lastDetectAt = now
    this.lastVideoTime = v.currentTime
    try {
      const res = this.landmarker.detectForVideo(v, Math.round(now))
      const hand = res?.landmarks?.[0] ?? null
      this.onLandmarks(hand, now)
    } catch {
      /* ignore transient frame errors */
    }
  }
}

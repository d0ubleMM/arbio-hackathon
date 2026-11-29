// Post only the local microphone input. Remote playback is never connected to this node.
class CallMicrophoneProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.frame = new Float32Array(Math.round(sampleRate * 0.04))
    this.offset = 0
    this.startFrame = 0
    this.ending = false
    this.revision = undefined
    this.port.onmessage = ({data}) => {
      if (data && data.type === 'consent') {
        this.offset = 0
        this.revision = data.revision
        return
      }
      if (data !== 'flush') return
      this.ending = true
      if (this.offset) this.sendFrame(this.frame.slice(0, this.offset))
      this.port.postMessage('flushed')
    }
  }
  sendFrame(frame) {
    this.port.postMessage(this.revision === undefined ? frame : {frame, startFrame: this.startFrame, revision: this.revision}, [frame.buffer])
  }
  process(inputs) {
    if (this.ending) return false
    const input = inputs[0][0]
    if (!input) return true
    if (this.offset && this.startFrame + this.offset !== currentFrame) this.offset = 0
    let start = 0
    while (start < input.length) {
      if (this.offset === 0) this.startFrame = currentFrame + start
      const count = Math.min(this.frame.length - this.offset, input.length - start)
      this.frame.set(input.subarray(start, start + count), this.offset)
      this.offset += count
      start += count
      if (this.offset === this.frame.length) {
        this.sendFrame(this.frame)
        this.frame = new Float32Array(Math.round(sampleRate * 0.04))
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor('arbio-call-microphone', CallMicrophoneProcessor)

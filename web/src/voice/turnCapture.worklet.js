// Post only the local microphone input. Remote playback is never connected to this node.
class CallMicrophoneProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.frame = new Float32Array(Math.round(sampleRate * 0.04))
    this.offset = 0
    this.ending = false
    this.port.onmessage = () => {
      this.ending = true
      if (this.offset) this.port.postMessage(this.frame.slice(0, this.offset))
      this.port.postMessage('flushed')
    }
  }
  process(inputs) {
    if (this.ending) return false
    const input = inputs[0][0]
    if (!input) return true
    let start = 0
    while (start < input.length) {
      const count = Math.min(this.frame.length - this.offset, input.length - start)
      this.frame.set(input.subarray(start, start + count), this.offset)
      this.offset += count
      start += count
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame, [this.frame.buffer])
        this.frame = new Float32Array(Math.round(sampleRate * 0.04))
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor('arbio-call-microphone', CallMicrophoneProcessor)

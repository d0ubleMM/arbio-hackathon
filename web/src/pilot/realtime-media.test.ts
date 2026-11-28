import { describe, expect, it, vi } from 'vitest'
import { VoiceSegments } from '../voice/turnCapture'
import { base64Blob, liveFrame, LiveSpeaker } from './realtime-media'

describe('live call capture', () => {
  it('emits a single barge-in at speech onset and delivers the completed WAV after the pause', async () => {
    const started = vi.fn(), utterances: Blob[] = []
    const segments = new VoiceSegments(blob => utterances.push(blob),24000,started)
    const voiced = new Float32Array(960).fill(.12), silence = new Float32Array(960)
    for (let i=0;i<10;i++) segments.push(voiced)
    expect(started).toHaveBeenCalledTimes(1)
    expect(utterances).toHaveLength(0)
    for (let i=0;i<17;i++) segments.push(silence)
    expect(utterances).toHaveLength(1)
    expect(atob(await base64Blob(utterances[0])).slice(0,4)).toBe('RIFF')
  })
  it('samples only the latest decoded picture, preserves aspect ratio and bounds upload size', async () => {
    const drawImage = vi.fn(), toBlob = vi.fn()
      .mockImplementationOnce((fn: (b:Blob)=>void)=>fn(new Blob([new Uint8Array(130*1024)])))
      .mockImplementationOnce((fn: (b:Blob)=>void)=>fn(new Blob(['small JPEG'])))
    const canvas = {width:0,height:0, getContext:()=>({drawImage}),toBlob} as unknown as HTMLCanvasElement
    const video = {readyState:4,videoWidth:1920,videoHeight:1080} as HTMLVideoElement
    const blob = await liveFrame(video,canvas)
    expect(drawImage).toHaveBeenCalledWith(video,0,0,768,432)
    expect(await blob?.text()).toBe('small JPEG')
    expect(toBlob).toHaveBeenCalledTimes(2)
    expect(await liveFrame({...video,readyState:1} as HTMLVideoElement,canvas)).toBeUndefined()
  })
})
describe('streaming speech output', () => {
  it('schedules consecutive PCM chunks with no overlap, interrupts playback and releases its audio device', () => {
    const sources: {start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>}[] = []
    const playing = vi.fn()
    const context = {
      currentTime:5, close:vi.fn().mockResolvedValue(undefined),
      createBuffer: (_:number,size:number,rate:number) => ({duration:size/rate,getChannelData:()=>new Float32Array(size)}),
      createBufferSource: () => {const n={start:vi.fn(), stop:vi.fn(), connect:vi.fn(),disconnect:vi.fn()};sources.push(n);return n},
    }
    const speaker = new LiveSpeaker(context as unknown as AudioContext,playing)
    const data = btoa('\u0000'.repeat(4800))
    speaker.play(data,24000); speaker.play(data,24000)
    expect(sources[1].start.mock.calls[0][0]-sources[0].start.mock.calls[0][0]).toBeCloseTo(.1)
    expect(playing.mock.calls).toEqual([[true]])
    speaker.interrupt()
    expect(sources.every(s=>s.stop.mock.calls.length === 1)).toBe(true)
    expect(playing.mock.calls).toEqual([[true],[false]])
    speaker.close();speaker.play(data,24000)
    expect(context.close).toHaveBeenCalledOnce()
    expect(sources.length).toBe(2)
  })
})

import { afterEach, expect, test, vi } from 'vitest'
import { LiveServerMessage, type LiveConnectParameters, type LiveServerContent } from '@google/genai'
import { connectRealtimeProvider, type RealtimeProviderEvent } from './realtime-provider'

function fixture() {
  const controller = new AbortController()
  const events: RealtimeProviderEvent[] = []
  const socket = {
    sendRealtimeInput: vi.fn(), sendClientContent: vi.fn(), sendToolResponse: vi.fn(), close: vi.fn(),
  }
  let callbacks: LiveConnectParameters['callbacks']
  const connect = vi.fn(async (params: LiveConnectParameters) => { callbacks = params.callbacks; return socket })
  const open = () => connectRealtimeProvider({
    apiKey: 'dummy', context: undefined, language: 'de', signal: controller.signal,
    onEvent: event => events.push(event),
  }, connect)
  const server = (content: LiveServerContent) => callbacks.onmessage(Object.assign(new LiveServerMessage(), { serverContent: content }))
  const tool = (name: string, args: Record<string, unknown>) => callbacks.onmessage(Object.assign(new LiveServerMessage(), {toolCall: {functionCalls: [{id: 'tool-1', name, args}]}}))
  return { connect, controller, events, open, server, tool, socket }
}
const picture = (value: number) => Uint8Array.from([0xff, 0xd8, value, 0xff, 0xd9])
afterEach(() => vi.useRealTimers())

test('streams changed and unchanged frames on one socket and checks a changed scene without a guest prompt', async () => {
  vi.useFakeTimers()
  const f = fixture(), call = await f.open()
  call.frame(picture(1))
  call.frame(picture(2))
  vi.advanceTimersByTime(700)
  expect(f.socket.sendRealtimeInput).toHaveBeenCalledTimes(1)
  expect(f.socket.sendClientContent).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(1_000)
  call.frame(picture(1))
  expect(f.socket.sendRealtimeInput).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(4_000)
  call.frame(picture(2))
  expect(f.socket.sendClientContent).toHaveBeenCalledTimes(1) // allow the first reply to finish
  f.server({turnComplete: true})
  vi.advanceTimersByTime(1_000)
  call.frame(picture(2))
  vi.advanceTimersByTime(700)
  expect(f.socket.sendClientContent).toHaveBeenCalledTimes(2)
  f.server({turnComplete: true})
  vi.advanceTimersByTime(4_000)
  call.frame(picture(2))
  expect(f.socket.sendClientContent).toHaveBeenCalledTimes(2)
  expect(f.connect).toHaveBeenCalledTimes(1)
  f.controller.abort()
  call.frame(picture(3))
  expect(f.socket.close).toHaveBeenCalledTimes(1)
})

test('receives only spoken 24 kHz PCM and display transcription; accepts a single argument-free handoff', async () => {
  const f = fixture()
  await f.open()
  f.server({modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm;rate=24000',data:'AAABAA=='}},{thought:true,text:'private reasoning'}]},
    outputTranscription:{text:'Das Display zeigt 17 Grad.'},turnComplete:true})
  expect(f.events).toEqual([{type:'audio',data:'AAABAA=='},{type:'caption',text:'Das Display zeigt 17 Grad.'},{type:'turn_end'}])
  f.tool('request_human', {caseId:'unauthorized argument'})
  expect(f.socket.close).not.toHaveBeenCalled()
  f.tool('request_human', {})
  f.tool('request_human', {})
  expect(f.events.filter(e => e.type === 'handoff')).toHaveLength(1)
  expect(f.socket.close).toHaveBeenCalledTimes(1)
})

test('quiet observation acknowledges the model without inventing a guest message or a handoff', async () => {
  const f = fixture()
  await f.open()
  f.tool('keep_watching', {})
  expect(f.socket.sendToolResponse).toHaveBeenCalledWith({functionResponses:[{id:'tool-1',name:'keep_watching',response:{observing:true},scheduling:'SILENT'}]})
  expect(f.events).toEqual([])
  f.controller.abort()
})

test('aborting during setup closes a late socket without emitting an obsolete response', async () => {
  const f = fixture()
  const pending = f.open()
  f.controller.abort()
  await expect(pending).rejects.toThrow('Live session unavailable')
  expect(f.socket.close).toHaveBeenCalledTimes(1)
  f.server({outputTranscription:{text:'late'}})
  expect(f.events).toEqual([])
})

test('provider errors contain no socket URLs, credentials or case data', async () => {
  await expect(connectRealtimeProvider({apiKey:'dummy',language:'en',signal:new AbortController().signal,onEvent:vi.fn()},
    async () => { throw new Error('upstream URL with private details') })).rejects.toThrow(/^Live session unavailable$/)
})

test('a peer closing between a frame and its delayed visual turn tears down the call once', async () => {
  vi.useFakeTimers()
  const f = fixture()
  const call = await f.open()
  f.socket.sendClientContent.mockImplementationOnce(() => { throw new Error('socket closed') })
  call.frame(picture(1))
  vi.advanceTimersByTime(1000)
  expect(f.events).toEqual([{type:'closed'}])
  expect(f.socket.close).toHaveBeenCalledOnce()
  call.frame(picture(2))
  expect(f.socket.sendRealtimeInput).toHaveBeenCalledTimes(1)
})

test('a selected still starts a single spoken visual turn and a silent provider requests a human once',async()=>{
  vi.useFakeTimers()
  const f=fixture(), call=await f.open()
  call.frame(picture(1))
  call.selectedFrame(picture(2))
  call.frame(picture(3))
  expect(f.socket.sendRealtimeInput).toHaveBeenCalledTimes(2)
  expect(f.socket.sendRealtimeInput.mock.lastCall?.[0].video.data).toBe(Buffer.from(picture(2)).toString('base64'))
  vi.advanceTimersByTime(700)
  expect(f.socket.sendClientContent).toHaveBeenCalledTimes(1)
  expect(f.socket.sendClientContent.mock.lastCall?.[0].turns[0].parts[0].text).toContain('request_human')
  vi.advanceTimersByTime(18_000)
  expect(f.events.filter(e=>e.type==='handoff')).toHaveLength(1)
  expect(f.socket.close).toHaveBeenCalledOnce()
})

test.each(['speech','close','answer'])('a selected picture never triggers a late handoff following %s',async action=>{
  vi.useFakeTimers()
  const f=fixture(), call=await f.open()
  call.selectedFrame(picture(1))
  if (action==='speech') {call.interrupt?.();vi.advanceTimersByTime(700);expect(f.socket.sendClientContent).not.toHaveBeenCalled()}
  else {
    vi.advanceTimersByTime(700)
    if (action==='close') call.close()
    else f.server({modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm;rate=24000',data:'AAABAA=='}}]},turnComplete:true})
  }
  vi.advanceTimersByTime(19_000)
  expect(f.events.some(e=>e.type==='handoff')).toBe(false)
  f.controller.abort()
})

test('an empty transcription resumes a paused picture using the previously shared pixels',async()=>{
  vi.useFakeTimers()
  const f=fixture(), call=await f.open()
  call.selectedFrame(picture(1))
  call.interrupt?.()
  vi.advanceTimersByTime(5000)
  expect(f.socket.sendClientContent).not.toHaveBeenCalled()
  call.resumeAfterSilence?.()
  vi.advanceTimersByTime(700)
  expect(f.socket.sendClientContent).toHaveBeenCalledOnce()
  expect(f.socket.sendRealtimeInput).toHaveBeenCalledOnce()
  f.server({outputTranscription:{text:'The indicator is green.'},turnComplete:true})
  vi.advanceTimersByTime(18_000)
  expect(f.events.some(e=>e.type==='handoff')).toBe(false)
  f.controller.abort()
})

test('the preceding voice turn cannot satisfy the selected-picture deadline with stale audio',async()=>{
  vi.useFakeTimers()
  const f=fixture(), call=await f.open()
  call.frame(picture(1))
  vi.advanceTimersByTime(700)
  call.selectedFrame(picture(2))
  vi.advanceTimersByTime(700)
  f.server({modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm;rate=24000',data:'AAABAA=='}}]},turnComplete:true})
  expect(f.events.some(e=>e.type==='audio')).toBe(false)
  vi.advanceTimersByTime(18_000)
  expect(f.events.filter(e=>e.type==='handoff')).toHaveLength(1)
})

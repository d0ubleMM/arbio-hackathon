import type { ContactCallView } from '@core/contracts'
import { contactCallRequest } from '../api/client'
import { openCallMicrophone, type CallMicrophone } from '../voice/turnCapture'

/** Holds only not-yet-acknowledged audio in the tab. A retry reuses the segment number. */
export function contactMicrophone(
  question: string,
  id: string,
  display: (v: ContactCallView) => void,
  interrupted: () => void,
) {
  const controller = new AbortController()
  const queue: Blob[] = []
  let mic: CallMicrophone | undefined
  let ready = false,
    stopped = false,
    failed = false,
    count = 0
  let sending: Promise<void> | undefined
  const stop = async (flush: boolean) => {
    stopped = true
    if (mic) await mic.stop(flush)
  }
  function pump(): Promise<void> {
    if (sending) return sending
    sending = (async () => {
      while (queue.length && !controller.signal.aborted && !failed) {
        const send = () => contactCallRequest(question, '/' + id + '/audio/' + count, queue[0], controller.signal)
        let result = await send()
        for (const delay of [600, 1500, 3000]) {
          if (result.ok || ![0, 429, 502, 503, 504].includes(result.error.status) || controller.signal.aborted) break
          await new Promise((resolve) => window.setTimeout(resolve, delay))
          if (controller.signal.aborted) return
          result = await send()
        }
        if (controller.signal.aborted) return
        if (
          !result.ok ||
          result.data.call?.id !== id ||
          result.data.call.segments !== count + 1 ||
          !result.data.call.mine
        ) {
          failed = true
          interrupted()
          await stop(true)
          return
        }
        queue.shift()
        count++
        display(result.data)
      }
    })()
      .catch(() => {
        if (!controller.signal.aborted) {
          failed = true
          interrupted()
          void stop(true)
        }
      })
      .finally(() => {
        sending = undefined
      })
    return sending
  }
  return {
    async open() {
      mic = await openCallMicrophone(
        (blob) => {
          if (!ready || controller.signal.aborted) return
          queue.push(blob)
          if (queue.length >= 16 && !stopped) {
            interrupted()
            void stop(true)
          }
          if (!failed) void pump()
        },
        () => {
          interrupted()
          void stop(true)
        },
        undefined,
        () => ready && !controller.signal.aborted,
        controller.signal,
      )
      if (controller.signal.aborted) await mic.stop(false)
    },
    listen() {
      ready = true
    },
    async finish() {
      await stop(true)
      await sending
      if (failed) failed = false
      if (queue.length) await pump()
      if (failed || queue.length || controller.signal.aborted) throw Error('Unconfirmed audio')
      return count
    },
    dispose() {
      controller.abort()
      ready = false
      queue.length = 0
      void stop(false)
    },
  }
}

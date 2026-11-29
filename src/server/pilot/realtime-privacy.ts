import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'

export type FrameScreen = (jpeg: Uint8Array, signal: AbortSignal, reportUnavailable?: boolean) => Promise<boolean>

/** The operator builds the local Vision helper. No recognized text, pixels or process diagnostics are logged. */
export function localFrameScreen(binary?: string): FrameScreen {
  let running = 0
  return async (jpeg, signal, reportUnavailable) => {
    const unavailable = () => {
      if (reportUnavailable) throw new Error('Local frame screening unavailable')
      return false
    }
    if (!binary || !isAbsolute(binary) || process.platform !== 'darwin' || running >= 3 || signal.aborted) return unavailable()
    running++
    try {
      const verdict = await new Promise<string>(resolve => {
        const child = execFile(binary, [], { timeout: 2500, killSignal:'SIGKILL', signal, maxBuffer:1024 },
          (err, stdout) => resolve(err ? 'unavailable' : stdout.trim()))
        child.stdin?.on('error', () => resolve('unavailable'))
        child.stdin?.end(jpeg)
      })
      if (verdict === 'allow') return true
      return verdict === 'hold' ? false : unavailable()
    } finally { running-- }
  }
}

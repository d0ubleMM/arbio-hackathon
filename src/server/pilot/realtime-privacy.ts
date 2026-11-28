import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'

export type FrameScreen = (jpeg: Uint8Array, signal: AbortSignal) => Promise<boolean>

/** The operator builds the local Vision helper. No recognized text, pixels or process diagnostics are logged. */
export function localFrameScreen(binary?: string): FrameScreen {
  let running = 0
  return async (jpeg, signal) => {
    if (!binary || !isAbsolute(binary) || process.platform !== 'darwin' || running >= 3 || signal.aborted) return false
    running++
    try {
      return await new Promise<boolean>(resolve => {
        const child = execFile(binary, [], { timeout: 2500, killSignal:'SIGKILL', signal, maxBuffer:1024 },
          (err, stdout) => resolve(!err && stdout.trim() === 'allow'))
        child.stdin?.on('error', () => resolve(false))
        child.stdin?.end(jpeg)
      })
    } finally { running-- }
  }
}

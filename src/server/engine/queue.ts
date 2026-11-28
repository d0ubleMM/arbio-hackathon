/**
 * One promise chain through which all engine work runs, so that two calls never interleave. A failing job
 * rejects its own caller only; the chain goes on with the next job.
 */
export interface SerialQueue {
  run<T>(job: () => Promise<T>): Promise<T>
  /** Resolves once everything queued so far has finished. */
  idle(): Promise<void>
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve()

  return {
    run<T>(job: () => Promise<T>): Promise<T> {
      const result = tail.then(job)
      tail = result.catch(() => undefined)
      return result
    },
    idle(): Promise<void> {
      return tail.then(() => undefined)
    },
  }
}

import { API_KEY_HEADER } from './constants'
import { GradiumError, errorFromHttp, errorFromTransport } from './errors'

export interface PostRequest {
  path: string
  query?: Record<string, string>
  body: Uint8Array | string
  contentType: string
  timeoutMs: number
  /** What is being attempted, for error messages: "transcription" or "synthesis". */
  action: string
}

export interface GradiumHttp {
  /** Resolves with a 2xx response whose body has not been read yet. Everything else rejects with a GradiumError. */
  post(request: PostRequest): Promise<Response>
}

/** The provider's error bodies are one line; anything longer is cut before it is looked at. */
const ERROR_BODY_LIMIT = 4096

async function errorBody(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, ERROR_BODY_LIMIT)
  } catch {
    return ''
  }
}

/** "manual" yields the 3xx itself in Node and an opaque redirect (status 0) in browsers. */
function isRedirect(response: Response): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)
}

export function createGradiumHttp(input: { apiKey: string; baseUrl: string; fetch: typeof fetch }): GradiumHttp {
  return {
    async post(request) {
      const url = new URL(input.baseUrl + request.path)
      for (const [name, value] of Object.entries(request.query ?? {})) url.searchParams.set(name, value)
      let response: Response
      try {
        response = await input.fetch(url, {
          method: 'POST',
          // The key goes into this header and nowhere else: not into the URL, not into a log line.
          headers: { [API_KEY_HEADER]: input.apiKey, 'content-type': request.contentType },
          body: request.body,
          // A redirect is never followed: fetch would resend the key header to wherever it points.
          redirect: 'manual',
          // AbortSignal.timeout only takes whole, positive milliseconds.
          signal: AbortSignal.timeout(Math.max(1, Math.ceil(request.timeoutMs))),
        })
      } catch (error) {
        throw errorFromTransport(error, request.action)
      }
      if (isRedirect(response)) {
        await response.body?.cancel().catch(() => undefined)
        throw new GradiumError(
          'redirect',
          `Gradium answered the ${request.action} request with a redirect (HTTP ${response.status}); it was not followed. Check the endpoint path.`,
          { status: response.status },
        )
      }
      if (!response.ok) throw errorFromHttp(response.status, await errorBody(response), request.action, [input.apiKey])
      return response
    },
  }
}

/** Reads a whole binary body; a connection that breaks half-way becomes a typed error. */
export async function readBytes(response: Response, maxBytes: number, action: string): Promise<Uint8Array> {
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    throw errorFromTransport(error, action)
  }
  if (bytes.byteLength > maxBytes) throw new GradiumError('bad_response', `Gradium sent more data than expected for ${action}`)
  return bytes
}

function parseLine(line: string): unknown {
  const trimmed = line.trim()
  if (trimmed === '') return undefined
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return undefined
  }
}

/**
 * Reads a newline-delimited JSON body as it arrives and hands every parsed line to onValue. Lines that are
 * not JSON are skipped and counted. If onValue throws, reading stops, the connection is released and the
 * error is passed on.
 */
export async function readJsonLines(
  response: Response,
  onValue: (value: unknown) => void,
  limits: { maxBytes: number; action: string },
): Promise<{ skipped: number }> {
  const body = response.body
  if (body === null) return { skipped: 0 }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  let received = 0
  let skipped = 0

  const handle = (line: string): void => {
    if (line.trim() === '') return
    const value = parseLine(line)
    if (value === undefined) skipped += 1
    else onValue(value)
  }

  // Only a failing read is a transport error; what onValue throws (a provider error line, a bug in the
  // consumer) is passed on as it is.
  const read = async (): Promise<Uint8Array | undefined> => {
    try {
      const { done, value } = await reader.read()
      return done ? undefined : value
    } catch (error) {
      throw errorFromTransport(error, limits.action)
    }
  }

  try {
    for (let chunk = await read(); chunk !== undefined; chunk = await read()) {
      received += chunk.byteLength
      if (received > limits.maxBytes) throw new GradiumError('bad_response', `Gradium sent more data than expected for ${limits.action}`)
      pending += decoder.decode(chunk, { stream: true })
      let newline = pending.indexOf('\n')
      while (newline !== -1) {
        handle(pending.slice(0, newline))
        pending = pending.slice(newline + 1)
        newline = pending.indexOf('\n')
      }
    }
    handle(pending + decoder.decode())
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
  return { skipped }
}

export type LocalModelErrorCode =
  /** The configuration cannot be used (unparsable URL, missing model name). */
  | 'invalid_config'
  /** The URL points outside this machine and the private network and is not allow-listed. */
  | 'url_not_allowed'
  /** The model is served from somewhere else although the URL is local. */
  | 'model_not_local'
  | 'empty_menu'
  | 'timeout'
  | 'network'
  | 'http_error'
  /** The server answered, but not in the shape of its API. */
  | 'invalid_response'
  /** The model answered, but not with a valid choice. */
  | 'invalid_decision'

/**
 * Every failure of the local decision model. The message is fixed text about the kind of failure: it never
 * contains anything the model wrote and nothing from the prompt, so it can be logged as it is.
 */
export class LocalModelError extends Error {
  override readonly name = 'LocalModelError'
  readonly code: LocalModelErrorCode
  readonly status?: number

  constructor(code: LocalModelErrorCode, detail: string, status?: number) {
    super(`local decision model: ${detail}`)
    this.code = code
    if (status !== undefined) this.status = status
  }
}

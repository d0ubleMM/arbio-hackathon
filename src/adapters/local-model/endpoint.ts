import { BlockList, isIP } from 'node:net'
import { LocalModelError } from './errors'

/**
 * WHERE THE CONVERSATION MAY GO.
 *
 * This adapter exists so that guest conversations never leave the building. Two things can break that
 * promise, and both are refused here before any request is made:
 *
 * 1. A URL that points somewhere else. Accepted are "localhost", loopback addresses, the private ranges
 *    (10/8, 172.16/12, 192.168/16, fc00::/7), link-local addresses and host names that were allow-listed
 *    explicitly. Any other host name is refused, also ".local" and ".internal" ones: a name says nothing
 *    about where it resolves to.
 * 2. A model that is local in name only. Ollama also serves models running in its cloud through the local
 *    API, under names with the tag "cloud" or ending in "-cloud" ("gemma4:cloud", "gpt-oss:120b-cloud").
 *    Such a name is refused here. An alias of a cloud model is caught by the check in model.ts, which asks
 *    the server where the model runs. Set OLLAMA_NO_CLOUD=1 on the model machine as well.
 *
 * What cannot be seen from here: a proxy on the local machine that forwards to a cloud provider.
 */

export type LocalModelApi = 'openai' | 'ollama'

export interface LocalEndpoint {
  api: LocalModelApi
  /** Where chat requests go. */
  chatUrl: string
  /** Ollama's model description on the same server; tells whether a model is served remotely. */
  showUrl: string
  host: string
}

const OLLAMA_DEFAULT_PORT = '11434'
const OLLAMA_PATH = /\/api(?:\/(?:chat|generate))?$/
const OPENAI_CHAT_PATH = /\/chat\/completions$/
const VERSION_SEGMENT = /\/v\d+$/

const INSIDE = new BlockList()
INSIDE.addSubnet('127.0.0.0', 8, 'ipv4')
INSIDE.addSubnet('10.0.0.0', 8, 'ipv4')
INSIDE.addSubnet('172.16.0.0', 12, 'ipv4')
INSIDE.addSubnet('192.168.0.0', 16, 'ipv4')
INSIDE.addSubnet('169.254.0.0', 16, 'ipv4')
INSIDE.addAddress('::1', 'ipv6')
INSIDE.addSubnet('fc00::', 7, 'ipv6')
INSIDE.addSubnet('fe80::', 10, 'ipv6')

function normalizeHost(hostname: string): string {
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return bare.endsWith('.') ? bare.slice(0, -1) : bare
}

/**
 * The URL parser has already turned every spelling of an IPv4 address ("2130706433", "0x7f.1") into dotted
 * form, and the block list reads IPv4-mapped IPv6 addresses as the IPv4 address they carry.
 */
function isInsideAddress(host: string): boolean {
  const family = isIP(host)
  if (family === 4) return INSIDE.check(host, 'ipv4')
  return family === 6 && INSIDE.check(host, 'ipv6')
}

export function isLocalHost(hostname: string, allowedHosts: readonly string[] = []): boolean {
  const host = normalizeHost(hostname)
  if (host === 'localhost' || isInsideAddress(host)) return true
  return allowedHosts.some(allowed => allowed.trim() !== '' && normalizeHost(allowed) === host)
}

export function isCloudModelName(model: string): boolean {
  return /[:-]cloud$/i.test(model.trim())
}

function parseLocalUrl(rawUrl: string, allowedHosts: readonly string[]): URL {
  const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!URL.canParse(candidate)) throw new LocalModelError('invalid_config', 'the URL cannot be parsed')
  const url = new URL(candidate)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new LocalModelError('url_not_allowed', 'the URL must be http or https')
  if (url.username !== '' || url.password !== '') throw new LocalModelError('url_not_allowed', 'the URL must not contain credentials')
  if (!isLocalHost(url.hostname, allowedHosts)) {
    throw new LocalModelError('url_not_allowed', `host "${normalizeHost(url.hostname)}" is neither localhost nor a private network address nor allow-listed`)
  }
  return url
}

function detectApi(path: string, port: string): LocalModelApi {
  if (OLLAMA_PATH.test(path)) return 'ollama'
  if (OPENAI_CHAT_PATH.test(path) || /\/v\d+(?:\/|$)/.test(path)) return 'openai'
  return path === '' && port === OLLAMA_DEFAULT_PORT ? 'ollama' : 'openai'
}

/** The part of the path in front of the API: "" for a server at the root, "/llm" behind a reverse proxy. */
function serverPrefix(path: string): string {
  return path.replace(OPENAI_CHAT_PATH, '').replace(OLLAMA_PATH, '').replace(VERSION_SEGMENT, '')
}

function openAiChatPath(path: string): string {
  if (OPENAI_CHAT_PATH.test(path)) return path
  if (VERSION_SEGMENT.test(path)) return `${path}/chat/completions`
  const prefix = serverPrefix(path)
  // No version in the URL: every OpenAI-compatible server publishes the API under /v1.
  return prefix === path && path !== '' ? `${path}/chat/completions` : `${prefix}/v1/chat/completions`
}

/**
 * Checks the URL and works out where requests go. The API style follows the hint, otherwise the path
 * ("/api/chat" is Ollama, "/v1" is OpenAI-compatible), otherwise the port: a bare URL on Ollama's port is
 * taken as Ollama, any other bare URL as OpenAI-compatible. Query string and fragment are dropped.
 */
export function resolveEndpoint(rawUrl: string, options: { api?: LocalModelApi; allowedHosts?: readonly string[] } = {}): LocalEndpoint {
  const url = parseLocalUrl(rawUrl, options.allowedHosts ?? [])
  const path = url.pathname.replace(/\/+$/, '')
  // The hint may come straight from the environment; an unknown value counts as no hint.
  const hinted = options.api === 'ollama' || options.api === 'openai' ? options.api : undefined
  const api = hinted ?? detectApi(path, url.port)
  const prefix = serverPrefix(path)
  return {
    api,
    chatUrl: `${url.origin}${api === 'ollama' ? `${prefix}/api/chat` : openAiChatPath(path)}`,
    showUrl: `${url.origin}${prefix}/api/show`,
    host: normalizeHost(url.hostname),
  }
}

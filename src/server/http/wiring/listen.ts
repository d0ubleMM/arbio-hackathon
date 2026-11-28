import { isIP } from 'node:net'

/** Loopback only: the tunnel and the Vite dev proxy connect from this machine. */
export const DEFAULT_LISTEN_HOST = '127.0.0.1'

/**
 * The address the HTTP server binds to. Without a setting it is the loopback address, so that the server is
 * reachable through the tunnel (TLS) and from this machine, and not over plain HTTP from the local network.
 * HOST widens it on purpose, e.g. HOST=0.0.0.0 for every IPv4 interface or HOST=:: for all.
 *
 * Only an IP address or "localhost" is accepted. Some shells put the machine's name into HOST; binding to
 * that would open the server to the network without anyone having asked for it, so such a value is ignored.
 */
export function listenHost(value: string | undefined): { hostname: string; ignored: boolean } {
  const host = value?.trim() ?? ''
  if (host === '') return { hostname: DEFAULT_LISTEN_HOST, ignored: false }
  if (host === 'localhost' || isIP(host) !== 0) return { hostname: host, ignored: false }
  return { hostname: DEFAULT_LISTEN_HOST, ignored: true }
}

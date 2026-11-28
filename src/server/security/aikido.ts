import type { Logger } from '@core/contracts'

/**
 * Extension, prepared only: Aikido Zen, an in-app firewall that blocks injection attacks (SQL, shell, path
 * traversal, SSRF) at run time. The package is not a dependency of this project; it is loaded only if it is
 * installed and AIKIDO_TOKEN is set. AIKIDO_BLOCK=true makes it block instead of only report.
 *
 * Zen instruments other modules while they are loaded. Aikido's documentation for ES module applications
 * therefore asks for a preload:  node -r @aikidosec/firewall/instrument ...
 * Loading it here, after the application has started, covers only modules that are imported later. The
 * log line says which of the two happened.
 */

const PACKAGE_NAME = '@aikidosec/firewall'
const PRELOAD_MODULE = `${PACKAGE_NAME}/instrument`

export interface RuntimeFirewallStatus {
  active: boolean
  /** Why the firewall is not active. */
  reason?: 'no_token' | 'not_installed' | 'load_failed'
  /** true if the firewall was preloaded and therefore instruments the whole application. */
  preloaded?: boolean
}

export interface RuntimeFirewallOptions {
  env?: Record<string, string | undefined>
  execArgv?: readonly string[]
  /** Loads a module by name. Replaceable in tests. */
  load?: (moduleName: string) => Promise<unknown>
}

// The module name is a variable on purpose: type-checking and bundling must not require the package.
const loadModule = (moduleName: string): Promise<unknown> => import(/* @vite-ignore */ moduleName)

function isMissingModule(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = 'code' in error ? error.code : undefined
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
}

export async function startRuntimeFirewall(logger: Logger, options: RuntimeFirewallOptions = {}): Promise<RuntimeFirewallStatus> {
  const env = options.env ?? process.env
  const execArgv = options.execArgv ?? process.execArgv
  const token = env.AIKIDO_TOKEN
  if (token === undefined || token.trim() === '') {
    logger.info('runtime firewall inactive', { reason: 'no_token' })
    return { active: false, reason: 'no_token' }
  }
  try {
    await (options.load ?? loadModule)(PACKAGE_NAME)
  } catch (error) {
    const reason = isMissingModule(error) ? 'not_installed' : 'load_failed'
    logger.warn('runtime firewall inactive', { reason, package: PACKAGE_NAME })
    return { active: false, reason }
  }
  const preloaded = [...execArgv, env.NODE_OPTIONS ?? ''].some((argument) => argument.includes(PRELOAD_MODULE))
  logger.info('runtime firewall active', { package: PACKAGE_NAME, preloaded, blocking: env.AIKIDO_BLOCK === 'true' })
  return { active: true, preloaded }
}

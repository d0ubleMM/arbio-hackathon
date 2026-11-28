/**
 * Reads what matters for staff out of a C2PA manifest store (the JSON a C2PA reader returns).
 *
 * The store comes out of an uploaded file, so every value in it is untrusted: it is walked with fixed
 * bounds, and the few strings that are passed on are reduced to a harmless alphabet first.
 */

/**
 * - trusted: valid, and the signer is on the trust list the reader was given.
 * - valid: no problem reported.
 * - untrusted_signer: intact, but the signer is on no trust list. Normal as long as none is configured.
 * - content_changed: a hash or signature does not match, the file was altered after it was signed.
 * - invalid: another validation failure.
 * - not_reported: the reader said nothing about validation.
 */
export type C2paValidation = 'trusted' | 'valid' | 'untrusted_signer' | 'content_changed' | 'invalid' | 'not_reported'

export interface ManifestSummary {
  /** A manifest in the store declares content made or edited with generative AI. */
  aiDeclared: boolean
  /** IPTC digital source types named anywhere in the store, e.g. "digitalCapture". */
  sourceTypes: string[]
  generator?: string
  signer?: string
  validation: C2paValidation
}

const DIGITAL_SOURCE_TYPE = /^https?:\/\/cv\.iptc\.org\/newscodes\/digitalsourcetype\/([A-Za-z]{1,60})$/
const AI_SOURCE_TYPES = ['trainedAlgorithmicMedia', 'compositeWithTrainedAlgorithmicMedia']
/** Says that the signer is unknown to the reader, not that anything is wrong with the file. */
const TRUST_ONLY_CODES = ['signingCredential.untrusted']
const MAX_NODES = 20_000
const MAX_DEPTH = 24
const MAX_LABEL_CHARS = 60

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function childrenOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return isRecord(value) ? Object.values(value) : []
}

/** The source type is stated in action assertions and in metadata assertions; both are plain strings somewhere in the tree. */
function collectSourceTypes(root: unknown): string[] {
  const found = new Set<string>()
  const pending: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }]
  for (let visited = 0; visited < MAX_NODES; visited += 1) {
    const next = pending.pop()
    if (!next) break
    if (typeof next.value === 'string') {
      const sourceType = DIGITAL_SOURCE_TYPE.exec(next.value.trim())?.[1]
      if (sourceType !== undefined) found.add(sourceType)
    } else if (next.depth < MAX_DEPTH) {
      for (const child of childrenOf(next.value)) pending.push({ value: child, depth: next.depth + 1 })
    }
  }
  return [...found].sort()
}

function label(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    .slice(0, 400)
    .replace(/[^\p{L}\p{N} ._/()+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LABEL_CHARS)
    .trim()
  return cleaned === '' ? undefined : cleaned
}

function codesOf(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return list.slice(0, 200).flatMap(entry => (isRecord(entry) && typeof entry.code === 'string' ? [entry.code] : []))
}

function validationOf(store: Record<string, unknown>): C2paValidation {
  const results = isRecord(store.validation_results) && isRecord(store.validation_results.activeManifest) ? store.validation_results.activeManifest : {}
  const failures = [...codesOf(store.validation_status), ...codesOf(results.failure)]
  const state = typeof store.validation_state === 'string' ? store.validation_state.toLowerCase() : ''

  if (failures.some(code => /mismatch/i.test(code))) return 'content_changed'
  if (state === 'invalid' || failures.some(code => !TRUST_ONLY_CODES.includes(code))) return 'invalid'
  if (state === 'trusted' || codesOf(results.success).includes('signingCredential.trusted')) return 'trusted'
  if (failures.length > 0) return 'untrusted_signer'
  return state === 'valid' ? 'valid' : 'not_reported'
}

function generatorOf(manifest: Record<string, unknown>): string | undefined {
  const info = Array.isArray(manifest.claim_generator_info) ? manifest.claim_generator_info.find(isRecord) : undefined
  return label(info?.name) ?? label(manifest.claim_generator)
}

function signerOf(manifest: Record<string, unknown>): string | undefined {
  const signature = isRecord(manifest.signature_info) ? manifest.signature_info : {}
  return label(signature.issuer) ?? label(signature.common_name)
}

/** Undefined if the value is no manifest store or holds no manifest. */
export function summarizeManifestStore(store: unknown): ManifestSummary | undefined {
  if (!isRecord(store) || !isRecord(store.manifests)) return undefined
  const manifests = store.manifests
  if (!Object.values(manifests).some(isRecord)) return undefined

  // All manifests are searched, not only the active one: a generated picture stays generated after an edit.
  const sourceTypes = collectSourceTypes(manifests)
  const summary: ManifestSummary = {
    aiDeclared: sourceTypes.some(type => AI_SOURCE_TYPES.includes(type)),
    sourceTypes,
    validation: validationOf(store),
  }
  const active = typeof store.active_manifest === 'string' && Object.hasOwn(manifests, store.active_manifest) ? manifests[store.active_manifest] : undefined
  if (!isRecord(active)) return summary
  const generator = generatorOf(active)
  if (generator !== undefined) summary.generator = generator
  const signer = signerOf(active)
  if (signer !== undefined) summary.signer = signer
  return summary
}

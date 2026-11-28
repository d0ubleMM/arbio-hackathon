import type { Directory, KnowledgeRow, WorldState } from '@core/contracts'
import { liveEntries } from './lookup'
import { scopeLabel } from './scope'

/** What the system currently knows, newest first, each entry with a readable scope label. */
export function list(world: WorldState, directory: Directory): KnowledgeRow[] {
  return liveEntries(world)
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (a.entry.at === b.entry.at ? b.index - a.index : a.entry.at < b.entry.at ? 1 : -1))
    .map(({ entry }) => ({
      knowledgeId: entry.id,
      kind: entry.kind,
      key: entry.key,
      value: entry.value,
      scope: entry.scope,
      scopeLabel: scopeLabel(entry.scope, directory),
      at: entry.at,
      ...(entry.note === undefined ? {} : { note: entry.note }),
    }))
}

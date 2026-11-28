import type { CaseCategory, CoreDeps, IssueDetected, KnowledgeArticle, KnowledgeScope, Unit, WorldState } from '@core/contracts'
import { allUnits } from './context'
import type { ScanContext } from './context'
import { asCategory, BRAND_GROUPS, EQUIPMENT_CATEGORY, mentionsAny, termsOf } from './vocabulary'

/** One contradiction between an entry and the unit data: the names the entry uses and what is installed. */
export interface StaleMention {
  slug: string
  named: string[]
  installed: string
}

function installedText(unit: Unit, slug: string): string {
  const brand = unit.attributes[`equipment.${slug}.brand`]
  const model = unit.attributes[`equipment.${slug}.model`]
  return [brand, model].filter((part): part is string => typeof part === 'string' && part.trim() !== '').join(' ')
}

function slugsWithBrandOrModel(unit: Unit): string[] {
  const slugs = Object.keys(unit.attributes).flatMap((key) => {
    const match = /^equipment\.([a-z0-9_]+)\.(brand|model)$/.exec(key)
    return match?.[1] === undefined ? [] : [match[1]]
  })
  return [...new Set(slugs)].sort()
}

/** The entry is about the item and names a maker or model that the unit's own brand and model do not match. */
export function staleMentions(article: KnowledgeArticle, unit: Unit): StaleMention[] {
  const text = `${article.title}\n${article.bodyMarkdown}`
  return slugsWithBrandOrModel(unit).flatMap((slug): StaleMention[] => {
    const groups = BRAND_GROUPS[slug]
    const installed = installedText(unit, slug)
    if (groups === undefined || installed === '' || !mentionsAny(text, termsOf(slug))) return []
    const named = groups.filter((group) => mentionsAny(text, group) && !mentionsAny(installed, group)).map((group) => group[0] ?? '')
    return named.length === 0 ? [] : [{ slug, named, installed }]
  })
}

export function articleCategory(article: KnowledgeArticle, mentions: StaleMention[]): CaseCategory {
  const fromTag = article.tags.map(asCategory).find((category) => category !== undefined)
  if (fromTag !== undefined) return fromTag
  const fromSlug = mentions.map((mention) => EQUIPMENT_CATEGORY[mention.slug]).find((category) => category !== undefined)
  return fromSlug ?? 'other'
}

export function unitScope(unit: Unit): KnowledgeScope {
  return { level: 'unit', unitId: unit.id, buildingId: unit.buildingId }
}

/** Where the correction question for a stale entry is bundled; also how scan finds out it was answered. */
export function staleQuestionBundle(deps: CoreDeps, issueKey: string, articleId: string, unit: Unit): string {
  return deps.knowledge.bundleKey({ kind: 'knowledge', knowledgeKey: `article.${articleId}.correction`, topic: issueKey, scope: unitScope(unit) })
}

function questionSettled(world: WorldState, bundleKey: string): boolean {
  return Object.values(world.questions).some((question) => question.bundleKey === bundleKey && question.status !== 'open')
}

export function staleIssueKey(articleId: string, unit: Unit): string {
  return `stale_knowledge:${articleId}:${unit.id}`
}

/**
 * stale_knowledge: a knowledge entry for a unit names a brand or model that contradicts the unit's equipment
 * (S09: "Kanalblick 1.2 internet" tells guests to restart a Vodafone Station; the flat has had an AVM FRITZ!Box
 * 5590 Fiber since 15 November). Once the back office answered the correction question, the issue is handled.
 */
export function detectStaleKnowledge(ctx: ScanContext): IssueDetected[] {
  return allUnits(ctx.directory).flatMap((unit) =>
    ctx.directory.listArticles(unit.id).flatMap((article): IssueDetected[] => {
      const mentions = staleMentions(article, unit)
      if (mentions.length === 0) return []
      const issueKey = staleIssueKey(article.id, unit)
      if (questionSettled(ctx.world, staleQuestionBundle(ctx.deps, issueKey, article.id, unit))) return []
      const what = mentions.map((mention) => `${mention.named.join(', ')} instead of ${mention.installed}`).join('; ')
      return [
        {
          type: 'issue.detected',
          issueKey,
          kind: 'stale_knowledge',
          category: articleCategory(article, mentions),
          unitId: unit.id,
          buildingId: unit.buildingId,
          reservationIds: [],
          priority: 'low',
          summary: `Knowledge entry "${article.title}" contradicts the unit data of ${unit.label}: ${what}.`,
          evidence: [`knowledge:${article.id}`, `unit:${unit.id}`, ...mentions.map((mention) => `equipment:${mention.slug}`)],
        },
      ]
    }),
  )
}

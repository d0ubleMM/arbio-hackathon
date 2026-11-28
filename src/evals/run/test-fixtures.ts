import type {
  CaseCategory,
  ClassificationResult,
  ContractorInterpretation,
  DecisionContext,
  DecisionModel,
  Directory,
  EvalCase,
  EvalDeps,
  EvalResult,
  FactExtraction,
  FactSpec,
  IsoTime,
  KnowledgeGap,
  ModelDecision,
  PerceptionModel,
  Playbook,
  PlaybookSet,
  RedactedText,
} from '@core/contracts'

export function playbook(id: string, category: CaseCategory, facts: FactSpec[] = []): Playbook {
  return {
    id,
    version: 1,
    category,
    title: { en: id },
    description: `About ${category}`,
    examples: [],
    safety: { emergency: false, alwaysHuman: false },
    facts,
    selfHelp: [
      {
        id: `${id}.step`,
        when: { always: true },
        instruction: { en: 'Try this.' },
        requiresAttributes: [`${category}.attr`],
        maxAttempts: 1,
        liveCoachable: false,
      },
    ],
    evidence: [],
    work: [],
    compensation: [{ id: `${id}.comp`, when: { always: true }, kind: 'refund', basis: { type: 'percent_of_nightly_rate', percent: 10 }, offer: 'on_request' }],
    systemActions: [],
    guestMessaging: { neverSay: [] },
    handoverWhen: [],
  }
}

export const HEATING_FACTS: FactSpec[] = [
  { key: 'heating.all_rooms', type: 'boolean', description: 'All rooms cold', source: 'guest', requiredFor: ['plan'] },
  { key: 'heating.since', type: 'text', description: 'Since when', source: 'guest', requiredFor: ['plan'] },
  { key: 'heating.thermostat', type: 'enum', options: ['on', 'off'], description: 'Thermostat', source: 'guest', requiredFor: ['self_help'] },
]

export function playbookSet(): PlaybookSet {
  const all = [playbook('pb.heating', 'heating', HEATING_FACTS), playbook('pb.wifi', 'wifi')]
  return { all, byId: Object.fromEntries(all.map((entry) => [entry.id, entry])) }
}

export const redacted: string[] = []

export function deps(): EvalDeps {
  return {
    // The runner never reads the directory; a stub that fails loudly if that changes.
    directory: new Proxy({} as Directory, {
      get(_target, property) {
        throw new Error(`directory.${String(property)} not expected in evals`)
      },
    }),
    playbooks: playbookSet(),
    redactor: {
      forReservation: () => (text: string) => text as RedactedText,
      generic: (text: string) => {
        redacted.push(text)
        return text.replace(/\S+@\S+/g, '[EMAIL]') as RedactedText
      },
    },
  }
}

type Handler<I, O> = (input: I) => Promise<O>

export interface FakePerceptionHandlers {
  classify?: Handler<Parameters<PerceptionModel['classify']>[0], ClassificationResult>
  extractFacts?: Handler<Parameters<PerceptionModel['extractFacts']>[0], FactExtraction>
  interpretContractorMessage?: Handler<Parameters<PerceptionModel['interpretContractorMessage']>[0], ContractorInterpretation>
}

const notUsed = (name: string) => async (): Promise<never> => {
  throw new Error(`${name} not faked`)
}

export function fakePerception(handlers: FakePerceptionHandlers): PerceptionModel {
  return {
    ref: { provider: 'fake', model: 'perception' },
    classify: handlers.classify ?? notUsed('classify'),
    extractFacts: handlers.extractFacts ?? notUsed('extractFacts'),
    analyzeMedia: notUsed('analyzeMedia'),
    interpretContractorMessage: handlers.interpretContractorMessage ?? notUsed('interpretContractorMessage'),
    restateStaffAnswer: notUsed('restateStaffAnswer'),
    interpretExternalMessage: notUsed('interpretExternalMessage'),
  }
}

export function fakeDecision(choose: (context: DecisionContext) => number | Promise<number>): DecisionModel {
  return {
    ref: { provider: 'fake', model: 'decision' },
    async decide(context: DecisionContext): Promise<ModelDecision> {
      return { choice: await choose(context), confidence: 0.9, rationale: 'fake' }
    },
  }
}

export function extraction(facts: { key: string; value: FactExtraction['facts'][number]['value'] }[], suspectedInjection = false): FactExtraction {
  return {
    facts: facts.map((fact) => ({ ...fact, confidence: 0.9 })),
    guestSummary: [],
    wantsHuman: false,
    tone: 'calm',
    suspectedInjection,
  }
}

export function evalCase(partial: Pick<EvalCase, 'id' | 'input' | 'expected'> & Partial<EvalCase>): EvalCase {
  return {
    target: partial.input.target,
    origin: 'handwritten',
    language: 'en',
    label: 'playbook_rule',
    tags: [],
    ...partial,
  }
}

export function result(partial: Pick<EvalResult, 'caseId' | 'target' | 'passed'> & Partial<EvalResult>): EvalResult {
  return {
    model: { provider: 'fake', model: 'perception' },
    score: partial.passed ? 1 : 0,
    got: null,
    latencyMs: 1,
    at: '2026-11-28T09:00:00.000Z' as IsoTime,
    ...partial,
  }
}

export function gap(id: string, partial: Partial<KnowledgeGap> = {}): KnowledgeGap {
  return {
    id,
    kind: 'no_playbook',
    key: id,
    scope: { level: 'case' },
    occurrences: 1,
    firstSeen: '2026-11-28T09:00:00.000Z' as IsoTime,
    lastSeen: '2026-11-28T09:00:00.000Z' as IsoTime,
    evidence: [],
    guestWaitMinutes: 0,
    status: 'open',
    ...partial,
  }
}

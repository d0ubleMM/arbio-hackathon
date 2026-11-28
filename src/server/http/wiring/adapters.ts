import type {
  AdapterDeps,
  Analytics,
  AppConfig,
  DecisionModel,
  EventSink,
  ExternalLookup,
  MediaAuthenticity,
  MessagingChannel,
  PerceptionModel,
  SpeechToText,
  TextToSpeech,
  TicketSystem,
  VerificationService,
} from '@core/contracts'
import {
  createMemoryAnalytics,
  createMemorySink,
  createMockLookup,
  createMockMessaging,
  createMockPerception,
  createMockSpeechToText,
  createMockTextToSpeech,
  createMockVerification,
  createRuleBasedDecisionModel,
  createSimulatedTicketSystem,
  type MockMessaging,
} from '@adapters/mock'
import { createGeminiDecisionModel, createGeminiPerception } from '@adapters/gemini'
import { createGradiumSpeechToText, createGradiumTextToSpeech, createLocalSpeechToText } from '@adapters/gradium'
import { createVonageMessaging, createVonageVerification } from '@adapters/vonage'
import { createClickHouseAnalytics, createClickHouseSink } from '@adapters/clickhouse'
import { createTavilyLookup } from '@adapters/tavily'
import { createLocalDecisionModel } from '@adapters/local-model'
import { createC2paAuthenticity } from '@adapters/authenticity'

/**
 * Which adapter serves each port: the real one where its configuration exists, the mock otherwise. Mocks are
 * refused outside demo mode. The report names each choice for the start-up log (never a key).
 */

export interface AdapterChoice {
  port: string
  adapter: string
  real: boolean
}

export interface Adapters {
  perception: PerceptionModel
  decision: DecisionModel
  speechToText: SpeechToText
  textToSpeech: TextToSpeech
  contractor: MessagingChannel
  verification: VerificationService
  analyticsSink: EventSink
  analytics: Analytics
  tickets: TicketSystem
  lookup?: ExternalLookup
  authenticity?: MediaAuthenticity
  /** The mock channel the day replayer's technicians write through; the contractor channel itself in pure demo mode. */
  replayChannel: MockMessaging
  report: AdapterChoice[]
}

export class MockRefusedError extends Error {
  override readonly name = 'MockRefusedError'
}

/** Ports whose mock would mean "the system pretends" outside a demo. Tickets are always the simulated system. */
const REQUIRED_REAL = ['perception', 'speech', 'messaging', 'analytics'] as const

function models(config: AppConfig, deps: AdapterDeps, report: AdapterChoice[]) {
  const gemini = config.gemini
  const perception = gemini ? createGeminiPerception(gemini, deps) : createMockPerception()
  report.push({ port: 'perception', adapter: gemini ? `gemini ${gemini.modelFast} / ${gemini.modelStrong}` : 'mock', real: gemini !== undefined })

  let decision: DecisionModel
  if (config.features.localDecisionModel && config.localModel) {
    decision = createLocalDecisionModel(config.localModel, deps)
    report.push({ port: 'decision', adapter: `local ${config.localModel.model}`, real: true })
  } else if (gemini) {
    decision = createGeminiDecisionModel(gemini, deps)
    report.push({ port: 'decision', adapter: `gemini ${gemini.modelDecision ?? gemini.modelFast}`, real: true })
  } else {
    decision = createRuleBasedDecisionModel()
    report.push({ port: 'decision', adapter: 'rules (first allowed action)', real: false })
  }

  return { perception, decision, ...speech(config, deps, report) }
}

/** Gradium for hearing and speaking; without it, whisper.cpp on this machine can still hear. */
function speech(config: AppConfig, deps: AdapterDeps, report: AdapterChoice[]): { speechToText: SpeechToText; textToSpeech: TextToSpeech } {
  const { gradium, localWhisper } = config
  if (gradium) {
    report.push({ port: 'speech', adapter: 'gradium', real: true })
    return { speechToText: createGradiumSpeechToText(gradium, deps), textToSpeech: createGradiumTextToSpeech(gradium, deps) }
  }
  report.push({ port: 'speech', adapter: localWhisper ? 'local whisper.cpp (voice output mocked)' : 'mock', real: false })
  return {
    speechToText: localWhisper ? createLocalSpeechToText(localWhisper, deps) : createMockSpeechToText(),
    textToSpeech: createMockTextToSpeech(),
  }
}

function channels(config: AppConfig, deps: AdapterDeps, report: AdapterChoice[]) {
  const replayChannel = createMockMessaging(deps.clock === undefined ? {} : { clock: deps.clock })
  const vonage = config.vonage
  const verify = config.vonageVerify ?? vonage
  report.push({ port: 'messaging', adapter: vonage ? `vonage whatsapp${vonage.sandbox ? ' (sandbox)' : ''}` : 'mock', real: vonage !== undefined })
  report.push({ port: 'verification', adapter: verify ? 'vonage verify v2' : 'mock', real: !!verify })
  return {
    replayChannel,
    contractor: vonage ? createVonageMessaging(vonage, deps) : replayChannel,
    verification: verify ? createVonageVerification(verify, deps) : createMockVerification(deps.clock === undefined ? {} : { clock: deps.clock }),
  }
}

function analytics(config: AppConfig, deps: AdapterDeps, report: AdapterChoice[]) {
  const clickhouse = config.clickhouse
  report.push({ port: 'analytics', adapter: clickhouse ? 'clickhouse' : 'memory', real: clickhouse !== undefined })
  if (clickhouse) return { analyticsSink: createClickHouseSink(clickhouse, deps), analytics: createClickHouseAnalytics(clickhouse, deps) }
  const sink = createMemorySink()
  return { analyticsSink: sink, analytics: createMemoryAnalytics(sink) }
}

function extensions(config: AppConfig, deps: AdapterDeps, report: AdapterChoice[]): { lookup?: ExternalLookup; authenticity?: MediaAuthenticity } {
  const result: { lookup?: ExternalLookup; authenticity?: MediaAuthenticity } = {}
  if (config.features.externalLookup) {
    result.lookup = config.tavily ? createTavilyLookup(config.tavily, deps) : createMockLookup()
    report.push({ port: 'lookup', adapter: config.tavily ? 'tavily' : 'mock', real: config.tavily !== undefined })
  }
  if (config.features.mediaAuthenticity) {
    result.authenticity = createC2paAuthenticity(deps)
    report.push({ port: 'authenticity', adapter: 'c2pa', real: true })
  }
  return result
}

export function selectAdapters(config: AppConfig, deps: AdapterDeps): Adapters {
  const report: AdapterChoice[] = []
  const chosen = {
    ...models(config, deps, report),
    ...channels(config, deps, report),
    ...analytics(config, deps, report),
    ...extensions(config, deps, report),
    tickets: createSimulatedTicketSystem(),
  }
  report.push({ port: 'tickets', adapter: 'simulated ticket system', real: false })
  if (!config.demoMode) {
    const mustBeReal = new Set<string>([...REQUIRED_REAL, 'lookup'])
    const missing = report.filter((choice) => !choice.real && mustBeReal.has(choice.port))
    if (missing.length > 0) {
      throw new MockRefusedError(`Outside demo mode every partner needs its configuration. Missing: ${missing.map((choice) => choice.port).join(', ')}.`)
    }
  }
  return { ...chosen, report }
}

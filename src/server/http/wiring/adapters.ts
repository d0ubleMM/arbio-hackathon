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
  type MockMessaging,
} from '@adapters/mock'
import { createGeminiDecisionModel, createGeminiPerception } from '@adapters/gemini'
import { createGradiumSpeechToText, createGradiumTextToSpeech, createLocalSpeechToText } from '@adapters/gradium'
import { createVonageVerification } from '@adapters/vonage'
import { createClickHouseAnalytics, createClickHouseSink } from '@adapters/clickhouse'
import { createTavilyLookup } from '@adapters/tavily'
import { createLocalDecisionModel } from '@adapters/local-model'
import { createC2paAuthenticity } from '@adapters/authenticity'

/**
 * Which adapter serves each port: the real one where its configuration exists, the mock otherwise. Mocks are
 * refused outside demo mode. The report names each choice for the start-up log (never a key).
 *
 * Two things about the mocks for people matter for a demo behind a tunnel:
 * - the mock contractor channel never verifies a webhook, so the webhook routes answer 401 while it is in use
 *   (the replayer and the dev route hand craftsman messages to the engine directly);
 * - the mock verification draws its one-time codes at random and shows each one on this machine's terminal
 *   only, never in an answer to a client and never in the log.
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
  localSpeechToText?: SpeechToText
  textToSpeech: TextToSpeech
  contractor: MessagingChannel
  verification: VerificationService
  analyticsSink: EventSink & { clear(): Promise<boolean> }
  analytics: Analytics
  lookup?: ExternalLookup
  authenticity?: MediaAuthenticity
  /** The mock channel the day replayer's technicians write through; the contractor channel itself in pure demo mode. */
  replayChannel: MockMessaging
  report: AdapterChoice[]
}

export interface AdapterOptions {
  ticketDesk?: boolean
  /**
   * Where the mock verification shows a one-time code to the person running the demo. Default: the terminal of
   * this process. Must stay a place only a person at this machine can read.
   */
  showMockCode?: (line: string) => void
}

function toTerminal(line: string): void {
  process.stdout.write(line)
}

export class MockRefusedError extends Error {
  override readonly name = 'MockRefusedError'
}

/** Ports whose mock would mean "the system pretends" outside a demo. */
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
function speech(config: AppConfig, deps: AdapterDeps, report: AdapterChoice[]): Pick<Adapters, 'speechToText' | 'localSpeechToText' | 'textToSpeech'> {
  const { gradium, localWhisper } = config
  const localSpeechToText = localWhisper ? createLocalSpeechToText(localWhisper, deps) : undefined
  report.push({ port: 'local_speech_input', adapter: localWhisper ? 'whisper.cpp' : 'unconfigured', real: !!localSpeechToText })
  if (gradium) {
    report.push({ port: 'speech', adapter: localWhisper ? 'local whisper.cpp + gradium' : 'gradium', real: true })
    return { localSpeechToText, speechToText: localSpeechToText ?? createGradiumSpeechToText(gradium, deps), textToSpeech: createGradiumTextToSpeech(gradium, deps) }
  }
  report.push({ port: 'speech', adapter: localWhisper ? 'local whisper.cpp (voice output mocked)' : 'mock', real: false })
  return {
    localSpeechToText,
    speechToText: localSpeechToText ?? createMockSpeechToText(),
    textToSpeech: createMockTextToSpeech(),
  }
}

/** Random codes, shown to the person at this machine: without a provider there is no phone they could go to. */
function mockVerification(deps: AdapterDeps, show: (line: string) => void): VerificationService {
  return createMockVerification({
    ...(deps.clock === undefined ? {} : { clock: deps.clock }),
    onCode: (_requestId, code) => show(`\n  One-time code for the guest's confirmation (no SMS provider configured; shown only here): ${code}\n\n`),
  })
}

function channels(config: AppConfig, deps: AdapterDeps, report: AdapterChoice[], options: AdapterOptions) {
  const replayChannel = createMockMessaging(deps.clock === undefined ? {} : { clock: deps.clock })
  const verify = config.vonageVerify
  const page: MessagingChannel = {
    channel: 'web',
    async send() { throw new Error('Page deliveries must be addressed by case or contractor ID') },
    verifyWebhook: () => false,
    parseInbound: () => [],
    parseStatus: () => [],
    async downloadMedia() { throw new Error('Unsupported page media reference') },
  }
  report.push({ port: 'messaging', adapter: 'crew page', real: true })
  report.push({ port: 'verification', adapter: verify ? 'vonage verify v2' : 'mock', real: !!verify })
  return {
    replayChannel,
    contractor: page,
    verification: verify ? createVonageVerification(verify, deps) : mockVerification(deps, options.showMockCode ?? toTerminal),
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

export function selectAdapters(config: AppConfig, deps: AdapterDeps, options: AdapterOptions = {}): Adapters {
  const report: AdapterChoice[] = []
  const chosen = {
    ...models(config, deps, report),
    ...channels(config, deps, report, options),
    ...analytics(config, deps, report),
    ...extensions(config, deps, report),
  }
  report.push({ port: 'tickets', adapter: 'Arbio case ledger', real: true })
  if (options.ticketDesk && !config.demoMode) {
    const unavailable = async (): Promise<never> => { throw new Error('This provider is unavailable') }
    if (!config.gemini) {
      chosen.perception = {...chosen.perception,ref:{provider:'local',model:'playbook-text-rules'},analyzeMedia:unavailable}
      if (!config.localModel) chosen.decision = {...chosen.decision,ref:{provider:'local',model:'playbook-actions'}}
    }
    if (!config.gradium) {
      const ref = {provider:'unavailable',model:'unconfigured'}
      if (!config.localWhisper) chosen.speechToText = {ref,transcribe:unavailable}
      chosen.textToSpeech = {ref,synthesize:unavailable}
    }
    if (!config.vonageVerify) chosen.verification = {start:unavailable,check:unavailable,cancel:unavailable}
    // A ticket desk can operate with recorded text, a human inbox and the case ledger.
    if (!config.tavily) delete chosen.lookup
    if (!config.gemini) {
      const text = report.find(row => row.port === 'perception')!
      Object.assign(text,{adapter:'local playbook text rules',real:true})
    }
    for (const row of report) {
      if (!row.real && ['speech','verification','lookup'].includes(row.port)) row.adapter = 'unconfigured'
    }
  } else if (!config.demoMode) {
    const mustBeReal = new Set<string>([...REQUIRED_REAL, 'lookup'])
    const missing = report.filter((choice) => !choice.real && mustBeReal.has(choice.port))
    if (missing.length > 0) {
      throw new MockRefusedError(`Outside demo mode every partner needs its configuration. Missing: ${missing.map((choice) => choice.port).join(', ')}.`)
    }
  }
  return { ...chosen, report }
}

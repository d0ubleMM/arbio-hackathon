/**
 * Deterministic mock adapters: the whole system runs and can be demonstrated without any API key.
 * Exports as listed for '@adapters/mock' in src/core/contracts/modules.ts, plus a few extras for tests.
 */
export { createMockPerception, MOCK_PERCEPTION_REF } from './perception'
export { createRuleBasedDecisionModel, createScriptedDecisionModel } from './decision'
export { createMockSpeechToText, createMockTextToSpeech } from './voice'
export { createMockMessaging, type MockMessaging, type MockMessagingOptions } from './messaging'
export { createMockVerification, codeForRequestId, type MockVerificationOptions } from './verification'
export { createMemorySink, createMemoryAnalytics } from './analytics'
export { createSimulatedTicketSystem } from './tickets'
export { createMockLookup } from './lookup'
export { createNoopAuthenticity } from './authenticity'
export { createMockLiveInspection, type MockLiveInspection, type MockLiveOptions } from './live'

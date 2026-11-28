import { describe, expect, it } from 'vitest'
import { decisionApi } from './index'
import { allowedActions } from './menu'
import { execute } from './execute'
import { step } from './step'

describe('decisionApi', () => {
  it('exposes every DecisionApi member', () => {
    expect(decisionApi.allowedActions).toBe(allowedActions)
    expect(decisionApi.execute).toBe(execute)
    expect(decisionApi.step).toBe(step)
    for (const member of ['react', 'globalFactSpecs', 'buildContext', 'liveBrief', 'absorbLiveResult'] as const) {
      expect(typeof decisionApi[member]).toBe('function')
    }
  })
})

import { describe, expect, it } from 'vitest'
import { violatesMustNotAssert } from './runner'

describe('mustNotAssert entries', () => {
  const returned = new Map<string, unknown>([
    ['heating.reset_tried_today', false],
    ['heating.error_code', 'F.28'],
    ['household.small_child', null],
  ])

  it('reads a bare key as "must stay unset", ignoring "could not tell"', () => {
    expect(violatesMustNotAssert('heating.error_code', returned)).toBe(true)
    expect(violatesMustNotAssert('household.small_child', returned)).toBe(false)
    expect(violatesMustNotAssert('wifi.router_light', returned)).toBe(false)
  })

  it('reads key=value as "this value must not be asserted"', () => {
    expect(violatesMustNotAssert('heating.reset_tried_today=false', returned)).toBe(true)
    expect(violatesMustNotAssert('heating.reset_tried_today=true', returned)).toBe(false)
    expect(violatesMustNotAssert('heating.error_code=f.28', returned)).toBe(true)
  })
})

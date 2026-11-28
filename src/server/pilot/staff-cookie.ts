import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { PILOT_DIRECT_COOKIE } from './login-transport'

export const PILOT_MIGRATED_COOKIE = 'arbio_pilot_legacy'

// The proxy sends only its pilot credential under the legacy wire name. Old standalone
// grants use that spelling too. A migration response can arrive after a login in
// another tab, so its cookie is separate and always subordinate to an explicit login.
export function pilotStaffToken(c: Context) {
  return getCookie(c,PILOT_DIRECT_COOKIE) ?? getCookie(c,PILOT_MIGRATED_COOKIE) ?? getCookie(c,'arbio_staff')
}

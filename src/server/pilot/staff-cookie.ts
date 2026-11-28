import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { PILOT_DIRECT_COOKIE } from './login-transport'

// The proxy sends only its pilot credential under the legacy wire name. Old standalone
// grants use that spelling too; either credential must still verify in the pilot store.
export function pilotStaffToken(c: Context) {
  return getCookie(c,PILOT_DIRECT_COOKIE) ?? getCookie(c,'arbio_staff')
}

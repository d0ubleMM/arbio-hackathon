import { createHash } from 'node:crypto'
import { getSignedCookie, setSignedCookie } from 'hono/cookie'
import type { Context, Hono } from 'hono'
import { asId, isoTime, type EffectId, type HttpDeps } from '@core/contracts'
import { guestOwnsCase } from '@core/guest-access'
import { guestRelease } from '@core/visibility/guest-releases'
import { secretInstant } from '../engine/io/outbound'
import { COST, guestCaseGrant, own, type GuestCaseGrant } from './guards'
import { on } from './route'
import { fail } from './respond'
import type { AppEnv } from './types'

type Grant = Extract<GuestCaseGrant, {ok:true}>
const cookie = 'arbio_release'
const lifetime = 600

function binding(c: Context<AppEnv>, grant: Grant) {
  return createHash('sha256').update(JSON.stringify(['guest-release-v1', c.req.param('token'), grant.reservationId, grant.caseId])).digest('hex')
}

export async function grantRelease(c: Context<AppEnv>, deps: HttpDeps, grant: Grant) {
  const expiry = Date.now() + lifetime * 1000
  await setSignedCookie(c, cookie, binding(c,grant) + '.' + expiry, deps.config.secrets.app, {
    path: c.req.path.slice(0, c.req.path.lastIndexOf('/verification/')) + '/releases/',
    sameSite:'Strict', httpOnly:true, secure:deps.config.publicBaseUrl.startsWith('https:'), maxAge:lifetime,
  })
}

export function registerGuestRelease(app: Hono<AppEnv>, deps: HttpDeps) {
  on(app, 'guestReveal', async c => {
    const grant = guestCaseGrant(c, deps, COST.read)
    if (!grant.ok) return grant.response
    c.header('Cache-Control','private, no-store')
    if (c.req.header('x-requested-with') !== 'guest') return fail(c, 'forbidden')
    const id = asId<EffectId>(c.req.param('effectId') ?? '')
    const effect = own(deps.engine.world().effects, id)
    const now = deps.clock.now()
    const ref = effect && guestRelease(effect, grant.caseState, deps.directory, now)
    if (!ref || !deps.secrets) return fail(c,'not_found')
    if (ref.name !== 'wifi_password' || deps.policyRules.systemActions.share_wifi_credentials.verification) {
      const proof = await getSignedCookie(c, deps.config.secrets.app, cookie)
      const [subject, until] = typeof proof === 'string' ? proof.split('.') : []
      if (subject !== binding(c,grant) || !(Number(until) > Date.now())) return fail(c,'forbidden')
    }
    const stay = deps.directory.getReservation(grant.reservationId)
    if (!stay || !guestOwnsCase(grant.caseState,stay) || deps.tokens.verifyGuestToken(c.req.param('token') ?? '')?.reservationId !== stay.id) return fail(c,'not_found')
    const value = deps.secrets.resolve(ref, secretInstant(isoTime(now), stay.checkIn))
    const ssid = ref.name === 'wifi_password' ? deps.directory.getUnit(stay.unitId)?.attributes['wifi.ssid'] : undefined
    return value ? c.json({value,...(typeof ssid === 'string' && ssid ? {ssid} : {})}) : fail(c,'not_found')
  })
}

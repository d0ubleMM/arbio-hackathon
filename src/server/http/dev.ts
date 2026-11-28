import type { Hono } from 'hono'
import { isoTime } from '@core/contracts'
import type {
  DevLinksResponse,
  DevOutboxResponse,
  Directory,
  HttpDeps,
  InboundChannelMessage,
  OkResponse,
  Reservation,
  ReservationId,
  TokenService,
  WorldState,
} from '@core/contracts'
import type { AppEnv, RouteContext } from './types'
import { readJson } from './body'
import { fail } from './respond'
import { isDirectLocalRequest } from './client-address'
import { own } from './guards'
import { on } from './route'
import * as schema from './schemas'

/** Guest app paths of the web client (web/src/app/App.tsx). */
export const GUEST_PATH = '/c/'
export const STAFF_PATH = '/staff'

const STATUS_ORDER: Record<Reservation['status'], number> = { in_house: 0, upcoming: 1, checked_out: 2, cancelled: 3 }

/** Reservations that have a case which is not resolved: their links come first. */
export function reservationsWithOpenCases(world: WorldState): Set<ReservationId> {
  return new Set(Object.values(world.cases).filter((item) => item.status !== 'resolved').map((item) => item.reservationId))
}

/**
 * One guest link per reservation that is in house or about to arrive: reservations with an open case first,
 * then in-house guests, then arrivals. Used by the devLinks route and by the start-up banner in demo mode.
 * Contains link tokens: demo mode only.
 */
export function guestLinks(input: { directory: Directory; tokens: TokenService; publicBaseUrl: string; openCases?: Set<ReservationId> }): DevLinksResponse {
  const open = input.openCases ?? new Set<ReservationId>()
  const rank = (reservation: Reservation): number => (open.has(reservation.id) ? 0 : 1)
  const reservations = input.directory
    .listReservations()
    .filter((reservation) => reservation.status === 'in_house' || reservation.status === 'upcoming')
    .sort((a, b) => rank(a) - rank(b) || STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.checkIn.localeCompare(b.checkIn))
  const links: DevLinksResponse['links'] = []
  for (const reservation of reservations) {
    const unit = input.directory.getUnit(reservation.unitId)
    const building = unit === undefined ? undefined : input.directory.getBuilding(unit.buildingId)
    const guest = input.directory.getGuest(reservation.guestId)
    if (unit === undefined || building === undefined) continue
    const { token } = input.tokens.issueGuestToken(reservation.id)
    links.push({
      reservationId: reservation.id,
      unitLabel: unit.label,
      buildingName: building.name,
      guestName: guest?.displayName ?? '',
      url: `${input.publicBaseUrl}${GUEST_PATH}${encodeURIComponent(token)}`,
    })
  }
  return { links, staffUrl: `${input.publicBaseUrl}${STAFF_PATH}` }
}

function contractorMessage(deps: HttpDeps, body: { contractorId: string; text?: string; quickReplyId?: string; replyTo?: string }, fromE164: string): InboundChannelMessage {
  const message: InboundChannelMessage = {
    providerMessageId: `dev-${deps.ids.next('message')}`,
    fromE164,
    at: isoTime(deps.clock.now()),
  }
  if (body.text !== undefined) message.text = body.text
  if (body.quickReplyId !== undefined) message.quickReplyId = body.quickReplyId
  if (body.replyTo !== undefined) message.replyToProviderMessageId = body.replyTo
  return message
}

/** The demo helpers. Registered only when config.demoMode is true and deps.demo is present. */
export function registerDevRoutes(app: Hono<AppEnv>, ctx: RouteContext, demo: NonNullable<HttpDeps['demo']>): void {
  const { deps } = ctx

  // The demo helpers hand out guest links and can reset the system or move the replayer's clock. They answer
  // only a request made directly on this machine (the replayer and the dev page run here). Through a tunnel they
  // do not exist, with or without a back-office session: a session that was handed out to try the back office
  // must not be able to wipe the log or to mint guest links. The mounted /api/dev/sim routes sit behind this too.
  app.use('/api/dev/*', async (c, next) => {
    if (isDirectLocalRequest(c.env, c.req.raw.headers)) return next()
    return fail(c, 'forbidden')
  })

  on(app, 'devLinks', (c) =>
    c.json(guestLinks({
      directory: deps.directory,
      tokens: deps.tokens,
      publicBaseUrl: deps.config.publicBaseUrl,
      openCases: reservationsWithOpenCases(deps.engine.world()),
    })))

  on(app, 'devReset', async (c) => {
    const body = await readJson(c, schema.empty)
    if (!body.ok) return body.response
    await demo.reset()
    return c.json<OkResponse>({ ok: true })
  })

  on(app, 'devContractorReply', async (c) => {
    const body = await readJson(c, schema.devContractorReply)
    if (!body.ok) return body.response
    const contractor = deps.directory.getContractor(body.data.contractorId)
    const ticket = own(deps.engine.world().tickets, body.data.ticketId)
    if (contractor === undefined || (body.data.ticketId !== undefined && ticket === undefined)) return fail(c, 'not_found')
    const replyTo = ticket?.channelMessageIds.at(-1)
    const message = contractorMessage(deps, { ...body.data, ...(replyTo === undefined ? {} : { replyTo }) }, contractor.contact.addressE164)
    await demo.simulateContractorMessage(message)
    return c.json<OkResponse>({ ok: true })
  })

  on(app, 'devOutbox', (c) => c.json<DevOutboxResponse>({ messages: demo.outbox() }))
}

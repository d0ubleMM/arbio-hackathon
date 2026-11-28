import type { DevLinksResponse } from '@core/contracts'

/**
 * The start-up text of demo mode, for the terminal the operator sits at.
 *
 * It is written to the terminal directly and never through the structured logger: log lines are kept, shipped
 * and read by others, and a guest link is a credential. The full text (generated passcode, guest names, links
 * with their tokens) is printed only to a terminal; when the output goes to a file or a pipe, and whenever the
 * operator asks for the short one (a projected terminal), the text names where to get the links instead.
 */

export type BannerMode = 'full' | 'short'

/** DEMO_BANNER=full or =short decides; otherwise full on a terminal, short when the output is redirected. */
export function bannerMode(setting: string | undefined, isTerminal: boolean): BannerMode {
  const value = setting?.trim().toLowerCase()
  if (value === 'full' || value === 'short') return value
  return isTerminal ? 'full' : 'short'
}

export interface BannerInput {
  mode: BannerMode
  links: DevLinksResponse
  /** Reservations with an open case: marked with a star. */
  openReservations: ReadonlySet<string>
  snapshotAt: string
  port: number
  /** The passcode and whether it was generated for this run (a configured one is never printed). */
  passcode: { value: string; generated: boolean }
}

const MAX_LINKS = 20

export function demoBanner(input: BannerInput): string {
  const { links, mode } = input
  const localLinks = `http://127.0.0.1:${input.port}/api/dev/links`
  const passcode = !input.passcode.generated
    ? '  Staff passcode: as set in STAFF_PASSCODE'
    : mode === 'full'
      ? `  Staff passcode (generated for this run): ${input.passcode.value}`
      : '  Staff passcode: generated for this run and not shown here. Set STAFF_PASSCODE, or start with DEMO_BANNER=full in a terminal.'
  const guests =
    mode === 'full'
      ? [
          '  Guest links (* = open case):',
          ...links.links.slice(0, MAX_LINKS).map((link) => `   ${input.openReservations.has(link.reservationId) ? '*' : ' '} ${link.guestName}, ${link.unitLabel} (${link.buildingName}): ${link.url}`),
          ...(links.links.length > MAX_LINKS ? [`    ... and ${links.links.length - MAX_LINKS} more at ${localLinks} (from this machine only)`] : []),
        ]
      : [`  Guest links: ${links.links.length}, not shown here. From this machine: ${localLinks}`]
  const lines = [
    '',
    'Arbio case engine, demo mode',
    `  Back office: ${links.staffUrl}`,
    passcode,
    `  Snapshot time: ${input.snapshotAt}`,
    ...guests,
    `  Day replayer: point sim/ at http://127.0.0.1:${input.port} (endpoints under /api/dev/sim, from this machine only)`,
    '',
  ]
  return `${lines.join('\n')}\n`
}

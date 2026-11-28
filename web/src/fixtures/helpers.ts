import { asId, type Brand, type IsoTime } from '@core/contracts'

/** Berlin local time on a day of November/December 2026 as an ISO instant (CET = UTC+1). */
export function at(day: number, hour: number, minute = 0, month: 11 | 12 = 11): IsoTime {
  return new Date(Date.UTC(2026, month - 1, day, hour - 1, minute)).toISOString() as IsoTime
}

export function id<T extends Brand<string, string>>(value: string): T {
  return asId<T>(value)
}

export const eur = (euros: number) => ({ amountMinor: Math.round(euros * 100), currency: 'EUR' as const })

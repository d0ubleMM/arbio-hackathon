/**
 * Keys of AnalyticsEvent.labels and AnalyticsEvent.numbers that the reports understand. What each key
 * means and which report reads it is written down at the top of analytics.ts.
 */
export const ANALYTICS_LABEL_KEYS = ['outcome', 'reason', 'status', 'model'] as const

export const ANALYTICS_NUMBER_KEYS = [
  'minutes_to_accept',
  'minutes_to_resolve',
  'on_time',
  'reopened',
  'autonomous',
  'amount_minor',
  'confidence',
] as const

export type AnalyticsLabelKey = (typeof ANALYTICS_LABEL_KEYS)[number]
export type AnalyticsNumberKey = (typeof ANALYTICS_NUMBER_KEYS)[number]

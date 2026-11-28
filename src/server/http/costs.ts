/** Cost of one request against the shared token bucket, by kind of work. */
export const COST = {
  read: 1,
  write: 2,
  upload: 10,
  verification: 10,
  /** One upgrade request (a WebSocket of the live inspection), per client address. */
  upgrade: 10,
  /** One start of a phone verification, against the bucket of its case and purpose: three at once, then one in 20 s. */
  verificationStart: 100,
} as const

/**
 * Every default and where it comes from. "unmeasured" means a starting value the bench
 * (`packages/bench`, docs/defaults.md) has not confirmed yet.
 */
export const DEFAULTS = {
  /** the earlier engine's INBOX_BATCH_MS. */
  settleMs: 2_000,
  /** unmeasured */
  maxWaitMs: 30_000,
  /** unmeasured */
  maxEvents: 50,
  /** the earlier engine's outbox engine. */
  retryAttempts: 5,
  /** unmeasured: 1s, 2s, 4s, 8s… capped at 5 minutes. */
  retryBaseMs: 1_000,
  retryMaxMs: 300_000,
  /** unmeasured */
  classifyLeaseMs: 30_000,
  /** unmeasured */
  classifyBatch: 10,
  /** unmeasured */
  triageTimeoutMs: 10_000,
  /** unmeasured */
  enrichTimeoutMs: 10_000,
  /** unmeasured: eve's send returns once the turn is queued, not when it finishes. */
  deliveryTimeoutMs: 60_000,
  /** unmeasured: webhook bodies from Linear, Resend and PostHog are a few KB. */
  maxBodyBytes: 1_048_576,
  /** Linear's documented webhook timestamp window. */
  maxSkewMs: 60_000,
} as const;

export function backoffMs(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

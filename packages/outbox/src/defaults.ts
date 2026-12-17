/** Every outbox default and where it comes from. "unmeasured" means docs/defaults.md hasn't confirmed it yet. */
export const OUTBOX_DEFAULTS = {
  /** the earlier engine's pacingMs: 1 message per 15 minutes per recipient. unmeasured */
  pacing: { messages: 1, perMs: 900_000 },
  /** the earlier engine's digestAfterMs. unmeasured */
  digestAfterMs: 3_600_000,
  /** unmeasured: the design's "start quiet" advice (section 7) gives no number; 5 a day for the first 14 days. */
  startQuiet: { perDay: 5, days: 14 },
  /** Customer email waits for a person's yes (AGENTS.md security rules). */
  requiresApproval: ["email"] as readonly string[],
  /** unmeasured: longer than a provider call with its timeout. */
  leaseMs: 60_000,
  /** unmeasured: half the lease, so a send is abandoned before another worker can claim the row. */
  sendTimeoutMs: 30_000,
  /** unmeasured */
  dispatchLimit: 100,
} as const;

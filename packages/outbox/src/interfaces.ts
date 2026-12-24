import type { Approval, OutboxMessage, OutboxStatus } from "./types.js";

export interface DispatchInput {
  message: OutboxMessage;
  /** Stable across retries of the same message: pass it to the provider's idempotency header. */
  idempotencyKey: string;
  /** Aborted at `sendTimeoutMs`; pass it to `fetch`. A send still running then counts as failed. */
  signal: AbortSignal;
}

export interface DispatchResult {
  /** The provider's id for the message, kept in the ledger when there is one. */
  providerMessageId?: string | undefined;
}

/**
 * Sends one message to one kind of destination: a built-in, or your own `{ kind, send }` that hands the message to
 * the app's code. Resolving means "sent", with or without a result. Throwing means "not sent": the message is
 * retried, or dead-lettered at once for a `PermanentDispatchError`.
 */
export interface Dispatcher {
  /** For example `slack`, `email`, `webhook`. `requiresApproval` matches it. */
  readonly kind: string;
  /**
   * Names of the settings that weren't given, such as `token`. A build runs with no secrets, so that's allowed at
   * construction; `outbox.send` refuses the destination until they're set.
   */
  readonly unset?: readonly string[];
  // biome-ignore lint/suspicious/noConfusingVoidType: an app's own function often returns Promise<void>.
  send(input: DispatchInput): Promise<DispatchResult | void>;
}

/** Throw from a dispatcher when retrying can't help; the message goes straight to the dead letter. */
export class PermanentDispatchError extends Error {
  override readonly name = "PermanentDispatchError";
}

export type OutboxPatch = Partial<
  Pick<
    OutboxMessage,
    | "subject"
    | "body"
    | "status"
    | "reason"
    | "error"
    | "approval"
    | "decidedBy"
    | "notBefore"
    | "attempts"
    | "providerMessageId"
    | "sentAt"
    | "paced"
    | "digestId"
    | "claimToken"
    | "leaseUntil"
  >
>;

/** Every field given must match the stored row for an update to apply. */
export interface OutboxExpectation {
  claimToken?: string | null;
  /** The status, or a list to match any of. */
  status?: OutboxStatus | OutboxStatus[];
  approval?: Approval;
  attempts?: number;
}

export interface OutboxQuery {
  tenant: string;
  ids?: string[];
  destination?: string;
  recipient?: string;
  status?: OutboxStatus[];
  limit?: number;
}

export type OutboxLockResult<T> = { acquired: true; value: T } | { acquired: false };

/**
 * Where the outbox keeps its rows. Every method takes the tenant, or filters by it; no row is ever read or
 * written across tenants. A Postgres implementation keeps these rules with row updates guarded by their
 * `WHERE` clause, `FOR UPDATE SKIP LOCKED` for claims and leased lock rows for `withRecipientLock`.
 */
export interface OutboxStorage {
  /** Inserts unless `(tenant, idempotencyKey)` exists; a repeat only bumps `duplicates`. Returns the stored row. */
  insert(message: OutboxMessage): Promise<{ inserted: boolean; message: OutboxMessage }>;
  /**
   * Claims up to `limit` messages, oldest first: any with no live claim (`leaseUntil` null or not after
   * `now`) that is `sending` (a dispatch that crashed), `waiting_approval` with a `claimToken` (a process that
   * stopped while asking; without one, a person is still to answer), or `queued`, `held` or `failed` with
   * `notBefore` null or not after `now`. Sets `claimToken = token` and `leaseUntil`, and changes nothing else.
   * Two callers never get the same message while its lease is live. `ids` comes with `tenant`.
   */
  claim(input: {
    now: Date;
    leaseUntil: Date;
    token: string;
    limit: number;
    tenant?: string;
    ids?: string[];
  }): Promise<OutboxMessage[]>;
  /** Applies `patch` only if the row still matches `expect`; returns whether it did. */
  update(tenant: string, id: string, expect: OutboxExpectation, patch: OutboxPatch): Promise<boolean>;
  /**
   * In one transaction: inserts `digest`, and moves every member to `merged` with `digestId = digest.id`,
   * `claimToken` and `leaseUntil` null. Only if the digest's `(tenant, idempotencyKey)` is new and every
   * member still has `claimToken = token`; otherwise changes nothing and returns false.
   */
  mergeDigest(digest: OutboxMessage, memberIds: string[], token: string): Promise<boolean>;
  /** When each message to this recipient at this destination was sent, since `since`. */
  sentTimes(tenant: string, destination: string, recipient: string, since: Date): Promise<Date[]>;
  /** When the first message to this recipient at this destination was sent, or null. */
  firstSentAt(tenant: string, destination: string, recipient: string): Promise<Date | null>;
  /** Runs `fn` holding the recipient's lock, or returns `acquired: false` at once if another caller holds it. */
  withRecipientLock<T>(
    tenant: string,
    destination: string,
    recipient: string,
    fn: () => Promise<T>,
  ): Promise<OutboxLockResult<T>>;
  /** The newest `limit` matches (default all), oldest of them first. */
  list(query: OutboxQuery): Promise<OutboxMessage[]>;
}

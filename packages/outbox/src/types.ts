import type { JsonObject, Urgency } from "@dholliday3/open-inbox-core";

/**
 * Where a message stands. `queued` → `sent`, or on the way: `refused` (beforeSend), `waiting_approval` →
 * `declined` or back to `queued`, `held` (quiet hours, pacing, start-quiet budget, a beforeSend or approval call that threw),
 * `merged` into a digest, `sending` while a dispatch is in flight, `failed` (retried) → `dead`.
 */
export type OutboxStatus =
  | "queued"
  | "waiting_approval"
  | "held"
  | "sending"
  | "sent"
  | "failed"
  | "refused"
  | "declined"
  | "merged"
  | "dead";

/** Statuses a message never leaves. */
export const FINAL_OUTBOX_STATUSES: readonly OutboxStatus[] = [
  "sent",
  "refused",
  "declined",
  "merged",
  "dead",
];

/** `unchecked`: beforeSend and approval haven't run yet. The rest is the approval step's outcome. */
export type Approval = "unchecked" | "not_required" | "pending" | "yes" | "no";

/** Why a message is `held`. */
export type HoldReason = "quiet_hours" | "pacing" | "start_quiet" | "check_failed";

/** One outward message as the outbox stores it. */
export interface OutboxMessage {
  id: string;
  tenant: string;
  /** The destination's name in the `destinations` option. */
  destination: string;
  /** Slack channel id, email address, or whatever the destination's dispatcher takes. */
  recipient: string;
  /** `digest` rows are made by the outbox from over-pace messages; `memberIds` lists them. */
  kind: "message" | "digest";
  subject: string | null;
  body: string;
  /** Dispatcher-specific fields, for example `{ threadTs }` for Slack. */
  meta: JsonObject | null;
  urgency: Urgency;
  status: OutboxStatus;
  /** The last decision's reason: a hold reason, a refusal code, an error code. */
  reason: string | null;
  /** The last dispatch error, as `name: message`. Never a body or a secret. */
  error: string | null;
  approval: Approval;
  /** Who answered the approval, when `decide` was told. */
  decidedBy: string | null;
  /** Not before this time: a hold's end or the next retry. */
  notBefore: Date | null;
  /** Dispatch attempts, and checks that threw. Retries pass quiet hours and the budget again. */
  attempts: number;
  /** Unique per tenant. */
  idempotencyKey: string;
  /** A hash of what `send` was given, so a reused key with other content is refused. */
  inputHash: string;
  providerMessageId: string | null;
  sentAt: Date | null;
  createdAt: Date;
  /** Held once for pacing: it goes out with the recipient's next digest. */
  paced: boolean;
  /** For a merged message, the digest it went out in. */
  digestId: string | null;
  /** For a digest, the messages it carries, oldest first. */
  memberIds: string[];
  /** Repeat `send` calls with the same idempotency key that were ignored. */
  duplicates: number;
  /** The current claim. A claim is live while `leaseUntil` is in the future. */
  claimToken: string | null;
  leaseUntil: Date | null;
}

export interface SendInput {
  tenant?: string;
  destination: string;
  recipient: string;
  body: string;
  subject?: string;
  meta?: JsonObject;
  urgency?: Urgency;
  /** Required. One message per `(tenant, idempotencyKey)`; repeats return the stored message. */
  idempotencyKey: string;
}

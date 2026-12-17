export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** `internal`: your own systems. `untrusted`: anything a stranger can write (outside email, form posts). */
export type Trust = "internal" | "untrusted";

export type Urgency = "normal" | "high";

/**
 * Where an event stands. `received` → classified into `dropped`, `kept`, `ignored`, `stale` or `pending`;
 * `pending` → `delivering` → `delivered`, or `failed` (retried) → `dead`.
 */
export type EventStatus =
  | "received"
  | "classifying"
  | "dropped"
  | "kept"
  | "ignored"
  | "stale"
  | "pending"
  | "delivering"
  | "delivered"
  | "failed"
  | "dead";

/** Statuses an event never leaves on its own. */
export const FINAL_STATUSES: readonly EventStatus[] = [
  "dropped",
  "kept",
  "ignored",
  "stale",
  "delivered",
  "dead",
];

export interface Actor {
  id?: string;
  name?: string;
  email?: string;
  isBot?: boolean;
}

/** What a source pack produces from one request, before the ledger gives it an id. */
export interface IncomingEvent {
  /** The provider's own id for this event (Linear-Delivery, Resend email_id, PostHog uuid). The dedupe key. */
  sourceEventId: string;
  type: string;
  /** What the event is about, for example `linear:issue:ENG-123`. */
  subject?: string;
  actor?: Actor;
  trust: Trust;
  occurredAt: Date;
  payload: JsonObject;
  /** The pack's suggested route key. A rule or the `routeKey` option can override it. */
  routeKey?: string;
  /** A version that only grows for one subject (Linear's `updatedAt`), so a late older event is marked stale. */
  subjectVersion?: string;
  urgency?: Urgency;
}

/** One normalised event as the ledger stores it. */
export interface InboxEvent {
  id: string;
  tenant: string;
  source: string;
  sourceEventId: string;
  type: string;
  subject: string | null;
  actor: Actor | null;
  trust: Trust;
  urgency: Urgency;
  occurredAt: Date;
  receivedAt: Date;
  payload: JsonObject;
  /** Set once rules or the pack decide it. */
  routeKey: string | null;
  subjectVersion: string | null;
  status: EventStatus;
  /** Why it's in its status: a rule name, a triage reason, an error code. */
  reason: string | null;
  rule: string | null;
  batchId: string | null;
  /** Repeat deliveries of the same provider event that were ignored. */
  duplicates: number;
  /** Classify attempts (enrich failures retry). */
  attempts: number;
  /** Not before this time: the classify lease, or a spend-guard hold. */
  notBefore: Date | null;
}

export type BatchStatus = "delivering" | "delivered" | "failed" | "dead";

/** All pending events for one route key, delivered as one turn. Its id is the runtime's idempotency key. */
export interface Batch {
  id: string;
  tenant: string;
  routeKey: string;
  eventIds: string[];
  sources: string[];
  urgency: Urgency;
  status: BatchStatus;
  /** Delivery attempts started, counted before the runtime is called so a crash counts too. */
  attempts: number;
  createdAt: Date;
  nextAttemptAt: Date | null;
  deliveredAt: Date | null;
  error: string | null;
  sessionId: string | null;
}

/** The stored state of one route key: where its conversation lives. */
export interface Route {
  tenant: string;
  routeKey: string;
  /** Adapter-owned JSON, for example `{ channelId, threadTs }`. */
  destination: JsonObject | null;
  sessionId: string | null;
  lastDeliveredAt: Date | null;
  paused: boolean;
}

/** The tenant every row uses when tenancy is off. */
export const DEFAULT_TENANT = "default";

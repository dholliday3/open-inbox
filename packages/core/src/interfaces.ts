import type { StoredRule } from "./rules.js";
import type {
  Batch,
  BatchStatus,
  EventStatus,
  InboxEvent,
  IncomingEvent,
  JsonObject,
  Route,
  Trust,
  Urgency,
} from "./types.js";

/** One verified-or-not webhook request, as a source pack sees it. The body is raw: verify before parsing. */
export interface SourceRequest {
  headers: Headers;
  rawBody: Uint8Array;
  url: URL;
  tenant: string;
  now: Date;
}

export interface EnrichContext {
  now: Date;
  /** Aborted when the enrich timeout passes. */
  signal: AbortSignal;
}

/** What `enrich` may change. It may mark an event untrusted, never trusted. */
export interface EnrichResult {
  payload?: JsonObject;
  trust?: "untrusted";
}

/** Everything open-inbox knows about one source: how to verify, parse, route and enrich its events. */
export interface SourcePack {
  readonly name: string;
  /** False only for a pack built with `allowUnsigned`, which production refuses. */
  readonly signed: boolean;
  /** Throws a `Refusal` (`bad_signature`, `stale_timestamp`, `tenant_mismatch`) if the request isn't authentic. */
  verify(request: SourceRequest): void | Promise<void>;
  parse(request: SourceRequest): IncomingEvent[] | Promise<IncomingEvent[]>;
  routeKey?(event: InboxEvent): string | undefined;
  /** Runs in the drain, never in the handler: slow work such as fetching an email body. */
  enrich?(event: InboxEvent, context: EnrichContext): Promise<EnrichResult | undefined>;
}

export interface DeliveryInput {
  batch: Batch;
  /** Aborted when the delivery timeout passes; the batch is then retried with the same id. */
  signal: AbortSignal;
  /** In order: `occurredAt`, then `receivedAt`. */
  events: InboxEvent[];
  route: Route;
}

export interface DeliveryResult {
  sessionId?: string | null;
  /** Adapter-owned JSON saved on the route, for example the Slack thread the session opened. */
  destination?: JsonObject | null;
}

/** How a batch reaches an agent. Throwing means "not delivered": the batch is retried with the same id. */
export interface RuntimeAdapter {
  deliver(input: DeliveryInput): Promise<DeliveryResult>;
}

/** Throw from a runtime adapter when retrying can't help; the batch goes straight to the dead letter. */
export class PermanentDeliveryError extends Error {
  override readonly name = "PermanentDeliveryError";
}

/** Throw when the runtime can't take a turn yet; the batch is retried after `retry.baseMs` without using an attempt. */
export class DeliveryNotReadyError extends Error {
  override name = "DeliveryNotReadyError";
  readonly notReady = true;
}

export interface TriageDecision {
  action: "deliver" | "ignore";
  urgency?: Urgency;
  reason: string;
}

/** A cheap check after the rules: is this worth a turn? Unsure must return `deliver`. */
export type Triage = (
  event: Readonly<InboxEvent>,
  context: { signal: AbortSignal },
) => Promise<TriageDecision>;

export interface Clock {
  now(): Date;
  /** Runs `fn` after `ms`; returns a function that cancels it. */
  setTimer(fn: () => void, ms: number): () => void;
}

export type LogFields = Record<string, string | number | boolean | null | undefined>;

/** Logs carry ids, sources, statuses and reasons; never payloads or secrets. */
export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export interface EventPatch {
  status?: EventStatus;
  reason?: string | null;
  rule?: string | null;
  routeKey?: string | null;
  urgency?: Urgency;
  trust?: Trust;
  payload?: JsonObject;
  notBefore?: Date | null;
  attempts?: number;
}

export interface EventExpectation {
  status: EventStatus;
  /** Compared to the millisecond, so a claim that expired and was taken again can't be finished twice. */
  notBefore?: Date | null;
}

export interface BatchPatch {
  status: BatchStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  deliveredAt: Date | null;
  error: string | null;
  sessionId: string | null;
}

export interface EventQuery {
  tenant: string;
  routeKey?: string;
  source?: string;
  status?: EventStatus[];
  eventIds?: string[];
  since?: Date;
  limit?: number;
}

export interface BatchQuery {
  tenant: string;
  routeKey?: string;
  batchIds?: string[];
  limit?: number;
}

export type LockResult<T> = { acquired: true; value: T } | { acquired: false };

export interface RouteRef {
  tenant: string;
  routeKey: string;
}

/**
 * The ledger. Every method takes the tenant; no row is ever read or written across tenants.
 * `testing/conformance` checks an implementation against these rules.
 */
export interface Storage {
  /** Inserts unless `(tenant, source, sourceEventId)` exists; a duplicate only bumps `duplicates`. */
  insertEvent(event: InboxEvent): Promise<{ inserted: boolean; event: InboxEvent }>;
  getEvents(tenant: string, ids: string[]): Promise<InboxEvent[]>;
  /**
   * Moves up to `limit` events that are `received`, or `classifying` with an expired lease, to `classifying`
   * with `notBefore = leaseUntil`, and returns them. Two callers never get the same event.
   */
  claimForClassify(input: {
    now: Date;
    leaseUntil: Date;
    limit: number;
    tenant?: string;
    ids?: string[];
  }): Promise<InboxEvent[]>;
  /** Applies `patch` only if the event still matches `expect`; returns whether it did. */
  updateEvent(tenant: string, id: string, expect: EventExpectation, patch: EventPatch): Promise<boolean>;
  /** Records `version` for a subject. False if a greater version was already seen (the event is stale). */
  advanceSubjectVersion(tenant: string, source: string, subject: string, version: string): Promise<boolean>;
  /** The tenant's stored rules, by `position` then name. */
  listRules(tenant: string): Promise<StoredRule[]>;
  /** Adds the rule, or replaces the one with its name. */
  putRule(tenant: string, rule: StoredRule): Promise<void>;
  /** Whether a rule by that name was there. */
  deleteRule(tenant: string, name: string): Promise<boolean>;
  /** Runs `fn` holding the route key's lock, or returns `acquired: false` at once if another drain holds it. */
  withRouteLock<T>(tenant: string, routeKey: string, fn: () => Promise<T>): Promise<LockResult<T>>;
  /** Runs `fn` holding the tenant's spend lock, waiting for it if another drain holds it. */
  withSpendLock<T>(tenant: string, fn: () => Promise<T>): Promise<T>;
  /** Events in `pending` for one route. */
  pendingEvents(tenant: string, routeKey: string): Promise<InboxEvent[]>;
  /** The route's batch that is `delivering` or `failed`, if any. There is at most one. */
  openBatch(tenant: string, routeKey: string): Promise<Batch | null>;
  /**
   * Saves the batch and moves its events that are still `pending` to `delivering`. When none is, saves nothing and
   * returns false: another drain took them after this one's lock ran out.
   */
  createBatch(batch: Batch): Promise<boolean>;
  /**
   * Saves the batch's outcome and gives the events still in this batch the same status. A delivered batch is
   * final: a later patch from a drain whose lock ran out does nothing.
   */
  settleBatch(tenant: string, batchId: string, patch: BatchPatch): Promise<void>;
  getRoute(tenant: string, routeKey: string): Promise<Route | null>;
  saveRoute(route: Route): Promise<void>;
  /** Records a delivery on the route, creating it if needed; leaves `paused` and other fields alone. */
  recordDelivery(
    tenant: string,
    routeKey: string,
    delivery: { sessionId: string | null; destination?: JsonObject | null; deliveredAt: Date },
  ): Promise<void>;
  /**
   * Routes with work due at `now`: pending events past their hold, a `delivering` batch, or a `failed` batch
   * whose retry is due. Paused routes are left out. Most overdue first, so routes past `limit` aren't starved.
   */
  activeRoutes(now: Date, limit: number): Promise<RouteRef[]>;
  /** Events that are `received`, or `classifying` with an expired lease, for the sweep. */
  unclassifiedCount(now: Date): Promise<number>;
  /** When each batch since `since` was created, for one route or one source. */
  batchTimes(tenant: string, since: Date, by: { routeKey: string } | { source: string }): Promise<Date[]>;
  /** The newest `limit` matches (default 100), oldest of them first. */
  listEvents(query: EventQuery): Promise<InboxEvent[]>;
  /** The newest `limit` matches (default 100), oldest of them first. */
  listBatches(query: BatchQuery): Promise<Batch[]>;
  /**
   * For replay: events in a final status go back to `received`, with batch, rule, reason, hold, attempts and subject
   * version cleared, so a newer event on the subject doesn't make them stale. Events still in flight are left
   * alone. Returns how many were reset.
   */
  resetEvents(tenant: string, ids: string[]): Promise<number>;
}

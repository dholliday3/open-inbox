import { cleanStrings, fitRouteKey } from "./clean.js";
import { backoffMs } from "./defaults.js";
import { isRefusal, OpenInboxError, Refusal } from "./errors.js";
import { type Inspection, type InspectQuery, inspectLedger } from "./inspect.js";
import type {
  DeliveryInput,
  DeliveryResult,
  RouteRef,
  RuntimeAdapter,
  SourceRequest,
  TriageDecision,
} from "./interfaces.js";
import { byTime } from "./memory-storage.js";
import { type InboxOptions, type ResolvedOptions, resolveOptions } from "./options.js";
import { applyRules, type Rule, type RuleOutcome, type StoredRule, storedRuleProblems } from "./rules.js";
import {
  type Batch,
  DEFAULT_TENANT,
  type EventStatus,
  type InboxEvent,
  type IncomingEvent,
  type Route,
} from "./types.js";

export interface InboxEventMap {
  received: { event: InboxEvent };
  duplicate: { event: InboxEvent };
  dropped: { event: InboxEvent };
  kept: { event: InboxEvent };
  ignored: { event: InboxEvent };
  stale: { event: InboxEvent };
  pending: { event: InboxEvent };
  held: { tenant: string; routeKey: string; eventIds: string[]; until: Date; reason: string };
  delivered: { batch: Batch; events: InboxEvent[] };
  failed: { batch: Batch; events: InboxEvent[]; error: string };
  dead: { batch: Batch; events: InboxEvent[]; error: string };
}
export type InboxEventName = keyof InboxEventMap;

export interface IngestResult {
  accepted: InboxEvent[];
  duplicates: InboxEvent[];
}

export type DrainResult =
  | { status: "busy" }
  | { status: "idle"; delivered: number }
  | { status: "paused"; delivered: number }
  | { status: "settling" | "held" | "retrying"; delivered: number; until: Date };

export interface SweepResult {
  classified: number;
  /** `error`: draining that route threw. The other routes still ran, and the next sweep tries it again. */
  routes: Array<RouteRef & { result: DrainResult | { status: "error"; error: string } }>;
}

export interface HandleOptions {
  /** The source pack's name, usually from the URL path. */
  source: string;
  /** Your platform's way to keep work alive after the response (Vercel, eve route context). */
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface Inbox {
  /** A webhook handler: verifies, records, acknowledges, then classifies and drains in the background. */
  handle(request: Request, options: HandleOptions): Promise<Response>;
  /** Records events that didn't come through `handle` (timers, your own code). The source must be configured. */
  ingest(
    events: IncomingEvent | IncomingEvent[],
    options: { source: string; tenant?: string },
  ): Promise<IngestResult>;
  /** Classifies waiting events: rules, enrich, triage. Returns how many it finished. */
  process(options?: { tenant?: string; ids?: string[]; limit?: number }): Promise<number>;
  /** Delivers whatever is due on one route. */
  drain(route: { tenant?: string; routeKey: string }): Promise<DrainResult>;
  /** Picks up anything a crash or a missed timer left behind. Run it on a schedule. */
  sweep(options?: { limit?: number }): Promise<SweepResult>;
  inspect(query?: InspectQuery): Promise<Inspection>;
  /** Classifies events in a final status again from the start, as if they had just arrived. Events in flight are skipped. */
  replay(options: { tenant?: string; eventIds: string[] }): Promise<number>;
  /**
   * Rules kept in storage, changed without a deploy. They run after the rules in code (so code rules are the
   * guards), in `position` order, and apply to events classified from then on.
   */
  rules: {
    list(options?: { tenant?: string }): Promise<StoredRule[]>;
    put(rule: StoredRule, options?: { tenant?: string }): Promise<void>;
    remove(name: string, options?: { tenant?: string }): Promise<boolean>;
  };
  on<N extends InboxEventName>(name: N, handler: (payload: InboxEventMap[N]) => void): () => void;
  /** Resolves when background work started so far has finished. */
  idle(): Promise<void>;
  /** Stops timers and waits for work in flight. */
  close(): Promise<void>;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function readBody(request: Request, max: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw tooLarge(max);
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw tooLarge(max);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function tooLarge(max: number): Refusal {
  return new Refusal(
    "too_large",
    `The request body is over ${max} bytes. Raise maxBodyBytes if this source sends bigger events.`,
  );
}

function errorText(error: unknown): string {
  if (error instanceof Error) return cleanStrings(`${error.name}: ${error.message}`.slice(0, 500));
  return "non-error thrown";
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

const routeId = (tenant: string, routeKey: string) => JSON.stringify([tenant, routeKey]);

const PROTECTED = [
  "id",
  "tenant",
  "source",
  "sourceEventId",
  "receivedAt",
  "status",
  "batchId",
  "attempts",
  "notBefore",
  "duplicates",
] as const;

/** Problems with one parsed event, as field names; empty when it can be recorded. */
function incomingProblems(event: unknown): string[] {
  if (typeof event !== "object" || event === null) return ["event"];
  const e = event as Record<string, unknown>;
  const bad: string[] = [];
  if (typeof e.sourceEventId !== "string" || e.sourceEventId === "") bad.push("sourceEventId");
  if (typeof e.type !== "string" || e.type === "") bad.push("type");
  if (e.trust !== "internal" && e.trust !== "untrusted") bad.push("trust");
  if (!(e.occurredAt instanceof Date) || Number.isNaN(e.occurredAt.getTime())) bad.push("occurredAt");
  if (typeof e.payload !== "object" || e.payload === null || Array.isArray(e.payload)) bad.push("payload");
  if (e.urgency !== undefined && e.urgency !== "normal" && e.urgency !== "high") bad.push("urgency");
  for (const key of ["subject", "routeKey", "subjectVersion"]) {
    if (e[key] !== undefined && typeof e[key] !== "string") bad.push(key);
  }
  return bad;
}

/** A frozen copy, so a hook can't change the event it's shown. */
function frozen(event: InboxEvent): Readonly<InboxEvent> {
  return Object.freeze(structuredClone(event));
}

/** The reason's category for logs: model-written text after the first `:` stays out. */
function reasonCategory(reason: string | null): string | null {
  return reason === null ? null : (reason.split(":")[0] ?? null);
}

/** unmeasured: keeps a busy route's waiters from spinning when `settleMs` is 0. */
const BUSY_RETRY_MS = 100;

/** Ends a classify with this outcome; false if another worker took the event over. */
type Finish = (status: EventStatus, patch: Partial<InboxEvent>, name?: InboxEventName) => Promise<boolean>;
/** Classifies the event again after a backoff, or dead-letters it when its attempts are used up. */
type RetryLater = (reason: string, error: unknown) => Promise<null>;

export function openInbox(options: InboxOptions): Inbox {
  const o: ResolvedOptions = resolveOptions(options);
  const { storage, clock, logger } = o;
  const handlers = new Map<InboxEventName, Set<(payload: never) => void>>();
  const inflight = new Set<Promise<unknown>>();
  const timers = new Map<string, { at: number; cancel: () => void }>();
  const dirty = new Set<string>();
  const sleepers = new Set<() => void>();
  let warnedNoWaitUntil = false;
  let classifyTimer: { at: number; cancel: () => void } | undefined;
  let closed = false;

  function emit<N extends InboxEventName>(name: N, payload: InboxEventMap[N]): void {
    for (const handler of handlers.get(name) ?? []) {
      try {
        (handler as (p: InboxEventMap[N]) => void)(payload);
      } catch (error) {
        logger.error("event handler threw", { event: name, error: errorName(error) });
      }
    }
  }

  function track(promise: Promise<unknown>): Promise<unknown> {
    const tracked = promise.catch((error) =>
      logger.error("background work failed", { error: errorName(error) }),
    );
    inflight.add(tracked);
    void tracked.finally(() => inflight.delete(tracked));
    return tracked;
  }

  function tenantOf(tenant: string | undefined): string {
    if (tenant !== undefined) return tenant;
    if (o.tenancy) {
      throw new OpenInboxError("config_error", "Tenancy is on, so pass the tenant.", ["tenant"]);
    }
    return DEFAULT_TENANT;
  }

  function scheduleDrain(ref: RouteRef, at: Date): void {
    // Serverless: a timer would freeze with the function. `settle` waits inside the request instead.
    if (!o.autoDrain || o.serverless || closed) return;
    const id = routeId(ref.tenant, ref.routeKey);
    const existing = timers.get(id);
    if (existing && existing.at <= at.getTime()) return;
    existing?.cancel();
    const cancel = clock.setTimer(
      () => {
        timers.delete(id);
        void track(drain(ref));
      },
      Math.max(0, at.getTime() - clock.now().getTime()),
    );
    timers.set(id, { at: at.getTime(), cancel });
  }

  function scheduleClassify(at: Date): void {
    if (!o.autoDrain || o.serverless || closed) return;
    if (classifyTimer && classifyTimer.at <= at.getTime()) return;
    classifyTimer?.cancel();
    const cancel = clock.setTimer(
      () => {
        classifyTimer = undefined;
        void track(work());
      },
      Math.max(0, at.getTime() - clock.now().getTime()),
    );
    classifyTimer = { at: at.getTime(), cancel };
  }

  async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
    const controller = new AbortController();
    let cancel: () => void = () => {};
    const timeout = new Promise<never>((_, reject) => {
      cancel = clock.setTimer(() => {
        controller.abort();
        reject(new Error(`timed out after ${ms} ms`));
      }, ms);
    });
    try {
      return await Promise.race([fn(controller.signal), timeout]);
    } finally {
      cancel();
    }
  }

  async function ingest(
    input: IncomingEvent | IncomingEvent[],
    opts: { source: string; tenant?: string },
  ): Promise<IngestResult> {
    if (!o.sources.has(opts.source)) {
      throw new Refusal("unknown_source", `No source named "${opts.source}" is configured.`);
    }
    const tenant = tenantOf(opts.tenant);
    const list = Array.isArray(input) ? input : [input];
    list.forEach((incoming, i) => {
      const problems = incomingProblems(incoming);
      if (problems.length > 0) {
        throw new Refusal(
          "bad_request",
          `Event ${i} from ${opts.source} is missing or has a bad ${problems.join(", ")}.`,
        );
      }
    });
    const result: IngestResult = { accepted: [], duplicates: [] };
    for (const raw of list) {
      const incoming = cleanStrings(raw);
      let event: InboxEvent = {
        id: o.ids(),
        tenant,
        source: opts.source,
        sourceEventId: incoming.sourceEventId,
        type: incoming.type,
        subject: incoming.subject ?? null,
        actor: incoming.actor ?? null,
        trust: incoming.trust,
        urgency: incoming.urgency ?? "normal",
        occurredAt: incoming.occurredAt,
        receivedAt: clock.now(),
        payload: incoming.payload,
        routeKey: incoming.routeKey ?? null,
        subjectVersion: incoming.subjectVersion ?? null,
        status: "received",
        reason: null,
        rule: null,
        batchId: null,
        duplicates: 0,
        attempts: 0,
        notBefore: null,
      };
      if (o.redact) {
        const redacted = o.redact(frozen(event));
        const kept = Object.fromEntries(PROTECTED.map((key) => [key, event[key]]));
        const trust = event.trust === "untrusted" ? "untrusted" : redacted.trust;
        event = { ...cleanStrings(structuredClone(redacted)), ...kept, trust } as InboxEvent;
      }
      const { inserted, event: stored } = await storage.insertEvent(event);
      if (inserted) {
        result.accepted.push(stored);
        logger.info("event received", { id: stored.id, source: stored.source, type: stored.type });
        emit("received", { event: stored });
      } else {
        result.duplicates.push(stored);
        logger.info("duplicate event", { id: stored.id, source: stored.source });
        emit("duplicate", { event: stored });
      }
    }
    return result;
  }

  /** Classifies one claimed event. Returns the route it went pending on, if any. */
  async function classify(
    event: InboxEvent,
    storedRules: (tenant: string) => Promise<StoredRule[]>,
  ): Promise<RouteRef | null> {
    const expect = { status: "classifying" as const, notBefore: event.notBefore };
    const finish: Finish = async (status, patch, name) => {
      const ok = await storage.updateEvent(event.tenant, event.id, expect, {
        ...patch,
        status,
        notBefore: null,
      });
      if (!ok) {
        logger.warn("classify lost its claim", { id: event.id });
        return false;
      }
      Object.assign(event, patch, { status, notBefore: null });
      logger.info(`event ${status}`, {
        id: event.id,
        source: event.source,
        rule: event.rule,
        reason: reasonCategory(event.reason),
      });
      if (name) emit(name as "dropped", { event });
      return true;
    };
    const retryLater: RetryLater = async (reason, error) => {
      const attempts = event.attempts + 1;
      logger.warn(`${reason}`, {
        id: event.id,
        source: event.source,
        attempt: attempts,
        error: errorName(error),
      });
      if (attempts >= o.retry.attempts) {
        await finish("dead", { attempts, reason });
        return null;
      }
      const at = new Date(clock.now().getTime() + backoffMs(attempts, o.retry.baseMs, o.retry.maxMs));
      const ok = await storage.updateEvent(event.tenant, event.id, expect, {
        status: "received",
        attempts,
        reason,
        notBefore: at,
      });
      if (ok) scheduleClassify(at);
      return null;
    };
    try {
      return await decide(event, storedRules, finish, retryLater);
    } catch (error) {
      // Something the ledger can't save would otherwise be classified, and triaged, again forever.
      return retryLater("classify_failed", error);
    }
  }

  async function decide(
    event: InboxEvent,
    storedRules: (tenant: string) => Promise<StoredRule[]>,
    finish: Finish,
    retryLater: RetryLater,
  ): Promise<RouteRef | null> {
    if (event.subject !== null && event.subjectVersion !== null) {
      const current = await storage.advanceSubjectVersion(
        event.tenant,
        event.source,
        event.subject,
        event.subjectVersion,
      );
      if (!current) {
        await finish("stale", { reason: "older_version" }, "stale");
        return null;
      }
    }

    const pack = o.sources.get(event.source);
    const finishWithoutTurn = async ({ action, rule }: RuleOutcome, extra: Partial<InboxEvent> = {}) => {
      const status = action === "drop" ? "dropped" : "kept";
      await finish(status, { ...extra, rule, reason: rule ?? "default_action" }, status);
      return null;
    };
    const arrived = { payload: event.payload, trust: event.trust };
    let rules: Rule[];
    let outcome: RuleOutcome;
    try {
      // Code rules first: they are the guards a stored rule can't get past.
      rules = [...o.rules, ...(await storedRules(event.tenant))];
      outcome = applyRules(rules, frozen(event), o.defaultAction);
    } catch (error) {
      return retryLater("rule_failed", error);
    }
    if (outcome.action !== "deliver") return finishWithoutTurn(outcome);

    let enrichFailed = false;
    if (pack?.enrich) {
      const enrich = pack.enrich.bind(pack);
      try {
        const enriched = await withTimeout(
          (signal) => enrich(frozen(event), { now: clock.now(), signal }),
          o.enrichTimeoutMs,
        );
        if (enriched?.payload) event.payload = cleanStrings(structuredClone(enriched.payload));
        if (enriched?.trust === "untrusted") event.trust = "untrusted";
      } catch (error) {
        if (event.attempts + 1 < o.retry.attempts) return retryLater("enrich_failed", error);
        // Enrich may be what checks the sender, so an event it couldn't check is delivered as untrusted.
        event.trust = "untrusted";
        logger.warn("enrich failed; delivering without it, as untrusted", {
          id: event.id,
          source: event.source,
          error: errorName(error),
        });
        enrichFailed = true;
      }
    }
    if (event.trust !== arrived.trust) {
      // The rules decided on a trust that didn't hold, so they decide again, on the event as it arrived otherwise.
      try {
        outcome = applyRules(rules, frozen({ ...event, payload: arrived.payload }), o.defaultAction);
      } catch (error) {
        return retryLater("rule_failed", error);
      }
      if (outcome.action !== "deliver") {
        if (enrichFailed) {
          // Nobody learned whether the sender is genuine, so it isn't filed as forged: a replay checks again.
          await finish("dead", { attempts: event.attempts + 1, rule: outcome.rule, reason: "enrich_failed" });
          return null;
        }
        return finishWithoutTurn(outcome, { payload: event.payload, trust: event.trust });
      }
    }
    let reason: string | null = enrichFailed ? "enrich_failed" : outcome.rule;

    let routeKey: string;
    try {
      const view = frozen(event);
      routeKey = fitRouteKey(
        outcome.routeKey ??
          o.routeKey?.(view) ??
          pack?.routeKey?.(view) ??
          event.routeKey ??
          event.subject ??
          `source:${event.source}`,
      );
    } catch (error) {
      return retryLater("route_key_failed", error);
    }

    if (outcome.urgency) event.urgency = outcome.urgency;
    if (o.triage) {
      const triage = o.triage;
      let decision: TriageDecision | undefined;
      try {
        decision = await withTimeout((signal) => triage(frozen(event), { signal }), o.triageTimeoutMs);
      } catch (error) {
        logger.warn("triage failed; delivering", { id: event.id, error: errorName(error) });
      }
      const why = `triage:${cleanStrings(String(decision?.reason))}`;
      if (decision?.action === "ignore") {
        await finish(
          "ignored",
          {
            rule: outcome.rule,
            reason: why,
            payload: event.payload,
            trust: event.trust,
          },
          "ignored",
        );
        return null;
      }
      if (decision?.action === "deliver") {
        if (decision.urgency === "high") event.urgency = "high";
        reason = why;
      } else {
        reason = "triage_unsure";
      }
    }

    const ok = await finish(
      "pending",
      {
        rule: outcome.rule,
        reason,
        routeKey,
        urgency: event.urgency,
        payload: event.payload,
        trust: event.trust,
      },
      "pending",
    );
    return ok ? { tenant: event.tenant, routeKey } : null;
  }

  async function processEvents(opts: { tenant?: string; ids?: string[]; limit?: number } = {}): Promise<{
    claimed: number;
    count: number;
    routes: RouteRef[];
  }> {
    const routes = new Map<string, RouteRef>();
    let count = 0;
    let claimedTotal = 0;
    const limit = opts.limit ?? o.classifyBatch;
    // Stored rules are read once per tenant per pass, so a change applies to the next events classified.
    const stored = new Map<string, Promise<StoredRule[]>>();
    const storedRules = (tenant: string) => {
      let rules = stored.get(tenant);
      if (!rules) {
        // A row written outside `rules.put` (by hand, or by another version) is skipped, never half-applied.
        rules = storage.listRules(tenant).then((found) =>
          found.filter((rule) => {
            const problems = storedRuleProblems(rule);
            if (problems.length > 0)
              logger.warn("stored rule skipped", { rule: String(rule?.name), problems: problems.join(", ") });
            return problems.length === 0;
          }),
        );
        rules.catch(() => stored.delete(tenant));
        stored.set(tenant, rules);
      }
      return rules;
    };
    while (claimedTotal < limit) {
      const now = clock.now();
      const claimed = await storage.claimForClassify({
        now,
        leaseUntil: new Date(now.getTime() + o.leases.classifyMs),
        limit: Math.min(o.classifyBatch, limit - claimedTotal),
        ...(opts.tenant !== undefined ? { tenant: opts.tenant } : {}),
        ...(opts.ids !== undefined ? { ids: opts.ids } : {}),
      });
      if (claimed.length === 0) break;
      claimedTotal += claimed.length;
      for (const event of claimed) {
        try {
          const route = await classify(event, storedRules);
          count += 1;
          if (route) routes.set(routeId(route.tenant, route.routeKey), route);
        } catch (error) {
          logger.error("classify threw", { id: event.id, error: errorName(error) });
        }
      }
    }
    return { claimed: claimedTotal, count, routes: [...routes.values()] };
  }

  async function work(ids?: string[]): Promise<void> {
    const { routes } = await processEvents(ids ? { ids, limit: ids.length } : {});
    if (o.serverless) {
      // Every route's loop finishes inside waitUntil, even when another one fails.
      const results = await Promise.allSettled(routes.map(settle));
      for (const r of results) {
        if (r.status === "rejected") logger.error("drain failed", { error: errorName(r.reason) });
      }
    } else for (const route of routes) await tryDrain(route);
  }

  /** A wait that `close` ends early. */
  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        sleepers.delete(wake);
        cancel();
        resolve();
      };
      const cancel = clock.setTimer(wake, ms);
      sleepers.add(wake);
    });
  }

  /** Drains until the route has nothing due, waiting out settle windows and busy drains in this call. */
  async function settle(ref: RouteRef): Promise<DrainResult> {
    const deadline = clock.now().getTime() + o.batch.maxWaitMs + o.batch.settleMs;
    for (;;) {
      const result = await drain(ref);
      const now = clock.now().getTime();
      // A busy route is tried again after one settle window (at least BUSY_RETRY_MS): its holder may have missed our events.
      const until =
        result.status === "busy"
          ? now + Math.max(o.batch.settleMs, BUSY_RETRY_MS)
          : result.status === "settling" || result.status === "held" || result.status === "retrying"
            ? result.until.getTime()
            : undefined;
      if (until === undefined || until > deadline || closed) return result;
      await sleep(Math.max(0, until - now));
      if (closed) return result;
    }
  }

  /** Delivers one batch. Returns its outcome. */
  async function deliver(
    batch: Batch,
    events: InboxEvent[],
    route: Route,
  ): Promise<"delivered" | "failed" | "dead"> {
    const attempts = batch.attempts + 1;
    const started = { ...batch, attempts, status: "delivering" as const };
    await storage.settleBatch(batch.tenant, batch.id, {
      status: "delivering",
      attempts,
      nextAttemptAt: null,
      deliveredAt: null,
      error: batch.error,
      sessionId: batch.sessionId,
    });
    let result: DeliveryResult;
    try {
      const runtime = o.runtime;
      result =
        (await withTimeout(
          (signal) =>
            runtime.deliver({
              batch: started,
              events: events.map(frozen),
              route: structuredClone(route),
              signal,
            }),
          o.deliveryTimeoutMs,
        )) ?? {};
    } catch (error) {
      const now = clock.now();
      const name = error instanceof Error ? error.name : "";
      const notReady = (error as { notReady?: unknown } | null)?.notReady === true;
      const counted = notReady ? batch.attempts : attempts;
      const dead = !notReady && (name === "PermanentDeliveryError" || attempts >= o.retry.attempts);
      const text = errorText(error);
      const nextAttemptAt = dead
        ? null
        : new Date(
            now.getTime() + (notReady ? o.retry.baseMs : backoffMs(attempts, o.retry.baseMs, o.retry.maxMs)),
          );
      await storage.settleBatch(batch.tenant, batch.id, {
        status: dead ? "dead" : "failed",
        attempts: counted,
        nextAttemptAt,
        deliveredAt: null,
        error: text,
        sessionId: batch.sessionId,
      });
      const settled = {
        ...started,
        attempts: counted,
        status: dead ? ("dead" as const) : ("failed" as const),
        nextAttemptAt,
        error: text,
      };
      logger.warn(dead ? "batch dead" : "batch failed", {
        batch: batch.id,
        routeKey: batch.routeKey,
        attempt: counted,
        error: errorName(error),
      });
      if (dead) emit("dead", { batch: settled, events, error: text });
      else {
        emit("failed", { batch: settled, events, error: text });
        if (nextAttemptAt) scheduleDrain(batch, nextAttemptAt);
      }
      return dead ? "dead" : "failed";
    }
    const deliveredAt = clock.now();
    const sessionId = result.sessionId !== undefined ? result.sessionId : route.sessionId;
    await storage.settleBatch(batch.tenant, batch.id, {
      status: "delivered",
      attempts,
      nextAttemptAt: null,
      deliveredAt,
      error: null,
      sessionId,
    });
    await storage.recordDelivery(batch.tenant, batch.routeKey, {
      sessionId,
      ...(result.destination !== undefined ? { destination: result.destination } : {}),
      deliveredAt,
    });
    logger.info("batch delivered", { batch: batch.id, routeKey: batch.routeKey, events: events.length });
    emit("delivered", {
      batch: { ...started, status: "delivered", deliveredAt, sessionId, error: null },
      events,
    });
    return "delivered";
  }

  /** Dead-letters a batch whose earlier attempts used up the limit (a crash mid-delivery counts). */
  async function deadLetter(batch: Batch, events: InboxEvent[]): Promise<void> {
    const text = batch.error ?? "delivery never finished";
    await storage.settleBatch(batch.tenant, batch.id, {
      status: "dead",
      attempts: batch.attempts,
      nextAttemptAt: null,
      deliveredAt: null,
      error: text,
      sessionId: batch.sessionId,
    });
    logger.warn("batch dead", { batch: batch.id, routeKey: batch.routeKey, attempt: batch.attempts });
    emit("dead", { batch: { ...batch, status: "dead", error: text }, events, error: text });
  }

  async function heldBySpend(
    tenant: string,
    routeKey: string,
    events: InboxEvent[],
    now: Date,
  ): Promise<InboxEvent[]> {
    const windowStart = new Date(now.getTime() - 3_600_000 + 1);
    const release = (times: Date[]) => new Date(Math.min(...times.map((t) => t.getTime())) + 3_600_000);
    const hold = async (held: InboxEvent[], until: Date, why: string) => {
      for (const e of held) {
        const reason = e.reason?.includes(why) ? e.reason : e.reason ? `${e.reason}; ${why}` : why;
        await storage.updateEvent(tenant, e.id, { status: "pending" }, { notBefore: until, reason });
      }
      logger.info("events held", { routeKey, count: held.length, reason: why });
      emit("held", { tenant, routeKey, eventIds: held.map((e) => e.id), until, reason: why });
    };
    let rest = events.filter((e) => e.urgency !== "high");
    if (rest.length > 0 && o.spend.turnsPerRoutePerHour !== undefined) {
      const times = await storage.batchTimes(tenant, windowStart, { routeKey });
      if (times.length >= o.spend.turnsPerRoutePerHour) {
        await hold(rest, release(times), "held:over_budget_route");
        rest = [];
      }
    }
    if (rest.length > 0 && o.spend.turnsPerSourcePerHour !== undefined) {
      for (const source of new Set(rest.map((e) => e.source))) {
        const times = await storage.batchTimes(tenant, windowStart, { source });
        if (times.length < o.spend.turnsPerSourcePerHour) continue;
        await hold(
          rest.filter((e) => e.source === source),
          release(times),
          "held:over_budget_source",
        );
        rest = rest.filter((e) => e.source !== source);
      }
    }
    return events.filter((e) => e.urgency === "high" || rest.includes(e));
  }

  async function drainLocked(tenant: string, routeKey: string): Promise<DrainResult> {
    let delivered = 0;
    for (;;) {
      dirty.delete(routeId(tenant, routeKey));
      const now = clock.now();
      const route: Route = (await storage.getRoute(tenant, routeKey)) ?? {
        tenant,
        routeKey,
        destination: null,
        sessionId: null,
        lastDeliveredAt: null,
        paused: false,
      };
      if (route.paused) return { status: "paused", delivered };

      const open = await storage.openBatch(tenant, routeKey);
      if (open) {
        if (open.status === "failed" && open.nextAttemptAt && open.nextAttemptAt > now) {
          scheduleDrain({ tenant, routeKey }, open.nextAttemptAt);
          return { status: "retrying", delivered, until: open.nextAttemptAt };
        }
        const events = (await storage.getEvents(tenant, open.eventIds))
          .filter((e) => e.batchId === open.id)
          .sort(byTime);
        if (open.attempts >= o.retry.attempts) {
          await deadLetter(open, events);
          continue;
        }
        const outcome = await deliver(open, events, route);
        if (outcome === "delivered") delivered += 1;
        continue;
      }

      const pending = await storage.pendingEvents(tenant, routeKey);
      const eligible = pending.filter((e) => e.notBefore === null || e.notBefore <= now);
      if (eligible.length === 0) {
        const holds = pending.flatMap((e) => (e.notBefore ? [e.notBefore.getTime()] : []));
        if (holds.length === 0) return { status: "idle", delivered };
        const until = new Date(Math.min(...holds));
        scheduleDrain({ tenant, routeKey }, until);
        return { status: "held", delivered, until };
      }

      const received = eligible.map((e) => e.receivedAt.getTime());
      const first = Math.min(...received);
      const last = Math.max(...received);
      const due =
        eligible.some((e) => e.urgency === "high") ||
        eligible.length >= o.batch.maxEvents ||
        now.getTime() >= last + o.batch.settleMs ||
        now.getTime() >= first + o.batch.maxWaitMs;
      if (!due) {
        const until = new Date(Math.min(last + o.batch.settleMs, first + o.batch.maxWaitMs));
        scheduleDrain({ tenant, routeKey }, until);
        return { status: "settling", delivered, until };
      }

      const urgentFirst = [
        ...eligible.filter((e) => e.urgency === "high"),
        ...eligible.filter((e) => e.urgency !== "high"),
      ];
      // The source budget spans routes, so counting and creating the batch happen under the tenant's spend lock.
      const guard = <T>(fn: () => Promise<T>) =>
        o.spend.turnsPerSourcePerHour === undefined ? fn() : storage.withSpendLock(tenant, fn);
      const batch = await guard(async () => {
        const keep = (
          await heldBySpend(tenant, routeKey, urgentFirst.slice(0, o.batch.maxEvents), clock.now())
        ).sort(byTime);
        if (keep.length === 0) return null;
        const created: Batch = {
          id: o.ids(),
          tenant,
          routeKey,
          eventIds: keep.map((e) => e.id),
          sources: [...new Set(keep.map((e) => e.source))],
          urgency: keep.some((e) => e.urgency === "high") ? "high" : "normal",
          status: "delivering",
          attempts: 0,
          createdAt: clock.now(),
          nextAttemptAt: null,
          deliveredAt: null,
          error: null,
          sessionId: route.sessionId,
        };
        await storage.createBatch(created);
        return created;
      });
      if (!batch) continue;
      const events = (await storage.getEvents(tenant, batch.eventIds))
        .filter((e) => e.batchId === batch.id)
        .sort(byTime);
      if (events.length === 0) continue;
      if (events.length !== batch.eventIds.length) batch.eventIds = events.map((e) => e.id);
      const outcome = await deliver(batch, events, route);
      if (outcome === "delivered") delivered += 1;
    }
  }

  /** Takes the key as stored: a row from before long keys were shortened keeps its own. */
  async function drain({ tenant, routeKey }: RouteRef): Promise<DrainResult> {
    const id = routeId(tenant, routeKey);
    for (;;) {
      dirty.add(id);
      const locked = await storage.withRouteLock(tenant, routeKey, () => drainLocked(tenant, routeKey));
      if (!locked.acquired) return { status: "busy" };
      if (!dirty.has(id)) return locked.value;
    }
  }

  /** Drains one route of several: its failure is a result, so the routes after it still run. */
  async function tryDrain(ref: RouteRef): Promise<SweepResult["routes"][number]["result"]> {
    try {
      return await drain(ref);
    } catch (error) {
      logger.error("drain failed", { routeKey: ref.routeKey, error: errorName(error) });
      return { status: "error", error: errorText(error) };
    }
  }

  async function sweep(opts: { limit?: number } = {}): Promise<SweepResult> {
    const limit = opts.limit ?? 100;
    const { count } = await processEvents({ limit });
    const routes: SweepResult["routes"] = [];
    for (const ref of await storage.activeRoutes(clock.now(), limit)) {
      routes.push({ ...ref, result: await tryDrain(ref) });
    }
    return { classified: count, routes };
  }

  async function handle(request: Request, opts: HandleOptions): Promise<Response> {
    try {
      const pack = o.sources.get(opts.source);
      if (!pack) throw new Refusal("unknown_source", `No source named "${opts.source}" is configured.`);
      let tenant = DEFAULT_TENANT;
      if (o.tenancy) {
        const found = await o.tenancy.from(request);
        if (found === undefined || found === "") {
          throw new Refusal("tenant_mismatch", "This request doesn't name a tenant open-inbox knows.");
        }
        tenant = found;
      }
      const rawBody = await readBody(request, o.maxBodyBytes);
      const sourceRequest: SourceRequest = {
        headers: request.headers,
        rawBody,
        url: new URL(request.url),
        tenant,
        now: clock.now(),
      };
      await pack.verify(sourceRequest);
      let incoming: IncomingEvent[];
      try {
        incoming = await pack.parse(sourceRequest);
      } catch (error) {
        if (isRefusal(error)) throw error;
        throw new Refusal("bad_request", `The ${pack.name} request couldn't be read as an event.`);
      }
      if (!Array.isArray(incoming))
        throw new Refusal("bad_request", `The ${pack.name} pack didn't return a list of events.`);
      const result = await ingest(incoming, { source: pack.name, tenant });
      if (o.autoDrain && result.accepted.length > 0 && !closed) {
        const background = track(work(result.accepted.map((e) => e.id)));
        if (opts.waitUntil) opts.waitUntil(background);
        else if (o.serverless && !warnedNoWaitUntil) {
          warnedNoWaitUntil = true;
          logger.warn("serverless is on but handle got no waitUntil; batches may wait for the sweep", {});
        }
      }
      return json(200, { accepted: result.accepted.length, duplicates: result.duplicates.length });
    } catch (error) {
      if (isRefusal(error)) {
        logger.warn("request refused", { source: opts.source, code: error.code });
        return json(error.status, { error: error.toJSON() });
      }
      logger.error("request failed", { source: opts.source, error: errorName(error) });
      return json(500, {
        error: { code: "internal", message: "open-inbox couldn't record this event; retry." },
      });
    }
  }

  return {
    handle,
    ingest: async (input, opts) => {
      const result = await ingest(input, opts);
      if (o.autoDrain && result.accepted.length > 0 && !closed)
        void track(work(result.accepted.map((e) => e.id)));
      return result;
    },
    async process(opts) {
      return (await processEvents(opts)).count;
    },
    drain: async (ref) => drain({ tenant: tenantOf(ref.tenant), routeKey: fitRouteKey(ref.routeKey) }),
    sweep,
    async inspect(query = {}) {
      const { tenant, ...rest } = query;
      return inspectLedger(storage, tenantOf(tenant), rest);
    },
    async replay({ tenant, eventIds }) {
      const t = tenantOf(tenant);
      const count = await storage.resetEvents(t, eventIds);
      logger.info("events replayed", { count });
      if (o.autoDrain && count > 0 && !closed) void track(work(eventIds));
      return count;
    },
    rules: {
      list: (opts = {}) => storage.listRules(tenantOf(opts.tenant)),
      async put(rule, opts = {}) {
        const problems = storedRuleProblems(rule);
        if (problems.length > 0) {
          throw new OpenInboxError(
            "config_error",
            `The rule is invalid: ${problems.join(", ")}. A stored rule is plain data: a name, a match object, then (deliver, keep or drop), a whole-number position, and optionally a routeKey string and urgency.`,
            problems,
          );
        }
        const { name, match, then, position, routeKey, urgency } = rule;
        const clean: StoredRule = JSON.parse(
          JSON.stringify({
            name,
            match,
            then,
            position,
            ...(routeKey !== undefined ? { routeKey } : {}),
            ...(urgency !== undefined ? { urgency } : {}),
          }),
        );
        await storage.putRule(tenantOf(opts.tenant), clean);
        logger.info("rule saved", { rule: name });
      },
      async remove(name, opts = {}) {
        const removed = await storage.deleteRule(tenantOf(opts.tenant), name);
        if (removed) logger.info("rule removed", { rule: name });
        return removed;
      },
    },
    on(name, handler) {
      let set = handlers.get(name);
      if (!set) {
        set = new Set();
        handlers.set(name, set);
      }
      set.add(handler as (payload: never) => void);
      return () => set.delete(handler as (payload: never) => void);
    },
    async idle() {
      while (inflight.size > 0) await Promise.all([...inflight]);
    },
    async close() {
      closed = true;
      for (const timer of timers.values()) timer.cancel();
      timers.clear();
      for (const wake of [...sleepers]) wake();
      classifyTimer?.cancel();
      while (inflight.size > 0) await Promise.all([...inflight]);
    },
  };
}

/** A runtime that calls your function: for tests, scripts, or a runtime we don't ship. */
export function callbackRuntime(
  fn: (input: DeliveryInput) => Promise<DeliveryResult | undefined> | Promise<void>,
): RuntimeAdapter {
  return {
    async deliver(input) {
      return (await fn(input)) ?? {};
    },
  };
}

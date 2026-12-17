import { backoffMs } from "./defaults.js";
import { isRefusal, OpenInboxError, Refusal } from "./errors.js";
import type {
  DeliveryInput,
  DeliveryResult,
  RouteRef,
  RuntimeAdapter,
  SourcePack,
  SourceRequest,
} from "./interfaces.js";
import { type InboxOptions, type ResolvedOptions, resolveOptions } from "./options.js";
import { applyRules } from "./rules.js";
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
  routes: Array<RouteRef & { result: DrainResult }>;
}

export interface InspectQuery {
  tenant?: string;
  routeKey?: string;
  source?: string;
  status?: EventStatus[];
  eventIds?: string[];
  limit?: number;
}

export interface Inspection {
  events: InboxEvent[];
  batches: Batch[];
  route: Route | null;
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
  /** Classifies events again from the start, as if they had just arrived. */
  replay(options: { tenant?: string; eventIds: string[] }): Promise<number>;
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
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 500);
  return "non-error thrown";
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

const routeId = (tenant: string, routeKey: string) => JSON.stringify([tenant, routeKey]);

export function openInbox(options: InboxOptions): Inbox {
  const o: ResolvedOptions = resolveOptions(options);
  const { storage, clock, logger } = o;
  const handlers = new Map<InboxEventName, Set<(payload: never) => void>>();
  const inflight = new Set<Promise<unknown>>();
  const timers = new Map<string, { at: number; cancel: () => void }>();
  const dirty = new Set<string>();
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
    if (!o.autoDrain || closed) return;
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
    if (!o.autoDrain || closed) return;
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

  async function ingest(
    input: IncomingEvent | IncomingEvent[],
    opts: { source: string; tenant?: string },
  ): Promise<IngestResult> {
    if (!o.sources.has(opts.source)) {
      throw new Refusal("unknown_source", `No source named "${opts.source}" is configured.`);
    }
    const tenant = tenantOf(opts.tenant);
    const result: IngestResult = { accepted: [], duplicates: [] };
    for (const incoming of Array.isArray(input) ? input : [input]) {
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
      if (o.redact)
        event = { ...o.redact(event), id: event.id, tenant, source: opts.source, status: "received" };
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

  async function routeKeyFor(
    event: InboxEvent,
    pack: SourcePack | undefined,
    ruleKey: string | undefined,
  ): Promise<string> {
    return (
      ruleKey ??
      o.routeKey?.(event) ??
      pack?.routeKey?.(event) ??
      event.routeKey ??
      event.subject ??
      `source:${event.source}`
    );
  }

  async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
    const controller = new AbortController();
    let cancel: () => void = () => {};
    const timeout = new Promise<never>((_, reject) => {
      cancel = clock.setTimer(() => {
        controller.abort();
        reject(new Error("timed out"));
      }, ms);
    });
    try {
      return await Promise.race([fn(controller.signal), timeout]);
    } finally {
      cancel();
    }
  }

  /** Classifies one claimed event. Returns the route it went pending on, if any. */
  async function classify(claimed: InboxEvent): Promise<RouteRef | null> {
    const expect = { status: "classifying" as const, notBefore: claimed.notBefore };
    const event = claimed;
    const finish = async (status: EventStatus, patch: Partial<InboxEvent>, name?: InboxEventName) => {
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
        reason: event.reason,
      });
      if (name) emit(name as "dropped", { event });
      return true;
    };

    if (event.subject !== null && event.subjectVersion !== null && event.attempts === 0) {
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

    const outcome = applyRules(o.rules, event, o.defaultAction);
    if (outcome.action === "drop") {
      await finish("dropped", { rule: outcome.rule, reason: outcome.rule ?? "default_action" }, "dropped");
      return null;
    }
    if (outcome.action === "keep") {
      await finish("kept", { rule: outcome.rule, reason: outcome.rule ?? "default_action" }, "kept");
      return null;
    }

    const pack = o.sources.get(event.source);
    let reason: string | null = outcome.rule;
    if (pack?.enrich) {
      try {
        const enriched = await pack.enrich(event, { now: clock.now() });
        if (enriched?.payload) event.payload = enriched.payload;
        if (enriched?.trust === "untrusted") event.trust = "untrusted";
      } catch (error) {
        const attempts = event.attempts + 1;
        logger.warn("enrich failed", {
          id: event.id,
          source: event.source,
          attempt: attempts,
          error: errorName(error),
        });
        if (attempts < o.retry.attempts) {
          const at = new Date(clock.now().getTime() + backoffMs(attempts, o.retry.baseMs, o.retry.maxMs));
          const ok = await storage.updateEvent(event.tenant, event.id, expect, {
            status: "received",
            attempts,
            reason: "enrich_failed",
            notBefore: at,
          });
          if (ok) scheduleClassify(at);
          return null;
        }
        reason = "enrich_failed";
      }
    }

    if (outcome.urgency) event.urgency = outcome.urgency;
    if (o.triage) {
      let decision: Awaited<ReturnType<NonNullable<typeof o.triage>>> | undefined;
      try {
        decision = await withTimeout(
          (signal) => o.triage?.(event, { signal }) as Promise<typeof decision>,
          o.triageTimeoutMs,
        );
      } catch (error) {
        logger.warn("triage failed; delivering", { id: event.id, error: errorName(error) });
      }
      if (decision && (decision.action === "ignore" || decision.action === "deliver")) {
        if (decision.action === "ignore") {
          await finish(
            "ignored",
            {
              rule: outcome.rule,
              reason: `triage:${decision.reason}`,
              payload: event.payload,
              trust: event.trust,
            },
            "ignored",
          );
          return null;
        }
        if (decision.urgency === "high") event.urgency = "high";
        reason = `triage:${decision.reason}`;
      } else {
        reason = "triage_unsure";
      }
    }

    const routeKey = await routeKeyFor(event, pack, outcome.routeKey);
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
    count: number;
    routes: RouteRef[];
  }> {
    const now = clock.now();
    const claimed = await storage.claimForClassify({
      now,
      leaseUntil: new Date(now.getTime() + o.leases.classifyMs),
      limit: opts.limit ?? 100,
      ...(opts.tenant !== undefined ? { tenant: opts.tenant } : {}),
      ...(opts.ids !== undefined ? { ids: opts.ids } : {}),
    });
    const routes = new Map<string, RouteRef>();
    let count = 0;
    for (const event of claimed) {
      try {
        const route = await classify(event);
        count += 1;
        if (route) routes.set(routeId(route.tenant, route.routeKey), route);
      } catch (error) {
        logger.error("classify threw", { id: event.id, error: errorName(error) });
      }
    }
    return { count, routes: [...routes.values()] };
  }

  async function work(ids?: string[]): Promise<void> {
    const { routes } = await processEvents(ids ? { ids, limit: ids.length } : {});
    for (const route of routes) await drain(route);
  }

  async function deliver(batch: Batch, events: InboxEvent[], route: Route): Promise<boolean> {
    const attempts = batch.attempts + 1;
    const now = clock.now();
    let result: DeliveryResult | undefined;
    try {
      result = (await o.runtime.deliver({ batch: { ...batch, attempts }, events, route })) ?? {};
    } catch (error) {
      const permanent = error instanceof Error && error.name === "PermanentDeliveryError";
      const dead = permanent || attempts >= o.retry.attempts;
      const text = errorText(error);
      const nextAttemptAt = dead
        ? null
        : new Date(now.getTime() + backoffMs(attempts, o.retry.baseMs, o.retry.maxMs));
      await storage.settleBatch(batch.tenant, batch.id, {
        status: dead ? "dead" : "failed",
        attempts,
        nextAttemptAt,
        deliveredAt: null,
        error: text,
        sessionId: batch.sessionId,
      });
      const settled = {
        ...batch,
        attempts,
        status: dead ? ("dead" as const) : ("failed" as const),
        nextAttemptAt,
        error: text,
      };
      logger.warn(dead ? "batch dead" : "batch failed", {
        batch: batch.id,
        routeKey: batch.routeKey,
        attempt: attempts,
        error: errorName(error),
      });
      if (dead) emit("dead", { batch: settled, events, error: text });
      else {
        emit("failed", { batch: settled, events, error: text });
        if (nextAttemptAt) scheduleDrain(batch, nextAttemptAt);
      }
      return false;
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
    await storage.saveRoute({
      ...route,
      sessionId,
      destination: result.destination !== undefined ? result.destination : route.destination,
      lastDeliveredAt: deliveredAt,
    });
    logger.info("batch delivered", { batch: batch.id, routeKey: batch.routeKey, events: events.length });
    emit("delivered", { batch: { ...batch, attempts, status: "delivered", deliveredAt, sessionId }, events });
    return true;
  }

  async function heldBySpend(
    tenant: string,
    routeKey: string,
    events: InboxEvent[],
    now: Date,
  ): Promise<{
    keep: InboxEvent[];
    until: Date | null;
  }> {
    const hourAgo = new Date(now.getTime() - 3_600_000 + 1);
    const release = (times: Date[]) => new Date(Math.min(...times.map((t) => t.getTime())) + 3_600_000);
    const hold = async (held: InboxEvent[], until: Date, reason: string) => {
      for (const e of held) {
        await storage.updateEvent(tenant, e.id, { status: "pending" }, { notBefore: until, reason });
      }
      logger.info("events held", { routeKey, count: held.length, reason });
      emit("held", { tenant, routeKey, eventIds: held.map((e) => e.id), until, reason });
    };
    const urgent = events.filter((e) => e.urgency === "high");
    let rest = events.filter((e) => e.urgency !== "high");
    let until: Date | null = null;
    if (rest.length > 0 && o.spend.turnsPerRoutePerHour !== undefined) {
      const times = await storage.batchTimes(tenant, hourAgo, { routeKey });
      if (times.length >= o.spend.turnsPerRoutePerHour) {
        until = release(times);
        await hold(rest, until, "held:over_budget_route");
        rest = [];
      }
    }
    if (rest.length > 0 && o.spend.turnsPerSourcePerHour !== undefined) {
      for (const source of new Set(rest.map((e) => e.source))) {
        const times = await storage.batchTimes(tenant, hourAgo, { source });
        if (times.length < o.spend.turnsPerSourcePerHour) continue;
        const at = release(times);
        await hold(
          rest.filter((e) => e.source === source),
          at,
          "held:over_budget_source",
        );
        rest = rest.filter((e) => e.source !== source);
        until = until && until < at ? until : at;
      }
    }
    return { keep: [...urgent, ...rest].sort((a, b) => events.indexOf(a) - events.indexOf(b)), until };
  }

  async function drainLocked(tenant: string, routeKey: string): Promise<DrainResult> {
    let delivered = 0;
    for (;;) {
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
        const events = await storage.getEvents(tenant, open.eventIds);
        if (!(await deliver(open, events, route))) return { status: "idle", delivered };
        delivered += 1;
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

      const { keep, until } = await heldBySpend(tenant, routeKey, eligible.slice(0, o.batch.maxEvents), now);
      if (keep.length === 0) {
        if (until) scheduleDrain({ tenant, routeKey }, until);
        return until ? { status: "held", delivered, until } : { status: "idle", delivered };
      }

      const batch: Batch = {
        id: o.ids(),
        tenant,
        routeKey,
        eventIds: keep.map((e) => e.id),
        sources: [...new Set(keep.map((e) => e.source))],
        urgency: keep.some((e) => e.urgency === "high") ? "high" : "normal",
        status: "delivering",
        attempts: 0,
        createdAt: now,
        nextAttemptAt: null,
        deliveredAt: null,
        error: null,
        sessionId: route.sessionId,
      };
      await storage.createBatch(batch);
      const events = keep.map((e) => ({
        ...e,
        status: "delivering" as const,
        batchId: batch.id,
        notBefore: null,
      }));
      if (!(await deliver(batch, events, route))) return { status: "idle", delivered };
      delivered += 1;
    }
  }

  async function drain(ref: { tenant?: string; routeKey: string }): Promise<DrainResult> {
    const tenant = tenantOf(ref.tenant);
    const id = routeId(tenant, ref.routeKey);
    for (;;) {
      dirty.delete(id);
      const locked = await storage.withRouteLock(tenant, ref.routeKey, () =>
        drainLocked(tenant, ref.routeKey),
      );
      if (!locked.acquired) {
        dirty.add(id);
        return { status: "busy" };
      }
      if (!dirty.has(id)) return locked.value;
    }
  }

  async function sweep(opts: { limit?: number } = {}): Promise<SweepResult> {
    const limit = opts.limit ?? 100;
    let classified = 0;
    for (;;) {
      const { count } = await processEvents({ limit });
      classified += count;
      if (count < limit) break;
    }
    const routes: SweepResult["routes"] = [];
    for (const ref of await storage.activeRoutes(limit)) {
      routes.push({ ...ref, result: await drain(ref) });
    }
    return { classified, routes };
  }

  async function handle(request: Request, opts: HandleOptions): Promise<Response> {
    try {
      const pack = o.sources.get(opts.source);
      if (!pack) throw new Refusal("unknown_source", `No source named "${opts.source}" is configured.`);
      let tenant = DEFAULT_TENANT;
      if (o.tenancy) {
        let found: string | undefined;
        try {
          found = await o.tenancy.from(request);
        } catch (error) {
          if (isRefusal(error)) throw error;
        }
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
      const result = await ingest(incoming, { source: pack.name, tenant });
      if (o.autoDrain && result.accepted.length > 0 && !closed) {
        const background = track(work(result.accepted.map((e) => e.id)));
        opts.waitUntil?.(background);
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
    drain,
    sweep,
    async inspect(query = {}) {
      const tenant = tenantOf(query.tenant);
      const events = await storage.listEvents({
        tenant,
        ...(query.routeKey !== undefined ? { routeKey: query.routeKey } : {}),
        ...(query.source !== undefined ? { source: query.source } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.eventIds !== undefined ? { eventIds: query.eventIds } : {}),
        limit: query.limit ?? 100,
      });
      const batchIds = [...new Set(events.flatMap((e) => (e.batchId ? [e.batchId] : [])))];
      const batches =
        query.routeKey !== undefined
          ? await storage.listBatches({ tenant, routeKey: query.routeKey, limit: query.limit ?? 100 })
          : batchIds.length > 0
            ? await storage.listBatches({ tenant, batchIds })
            : [];
      const route = query.routeKey !== undefined ? await storage.getRoute(tenant, query.routeKey) : null;
      return { events, batches, route };
    },
    async replay({ tenant, eventIds }) {
      const t = tenantOf(tenant);
      const count = await storage.resetEvents(t, eventIds);
      logger.info("events replayed", { count });
      if (o.autoDrain && count > 0 && !closed) void track(work(eventIds));
      return count;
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

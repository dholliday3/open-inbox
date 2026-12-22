import type {
  BatchPatch,
  BatchQuery,
  EventExpectation,
  EventPatch,
  EventQuery,
  LockResult,
  RouteRef,
  Storage,
} from "./interfaces.js";
import type { StoredRule } from "./rules.js";
import {
  type Batch,
  type BatchStatus,
  type EventStatus,
  FINAL_STATUSES,
  type InboxEvent,
  type Route,
} from "./types.js";

const k = (...parts: string[]) => JSON.stringify(parts);

export function byTime(a: InboxEvent, b: InboxEvent): number {
  return a.occurredAt.getTime() - b.occurredAt.getTime() || a.receivedAt.getTime() - b.receivedAt.getTime();
}

/** Compares numbers as numbers, anything else as text (ISO timestamps sort as text). */
export function compareVersions(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (a.trim() !== "" && b.trim() !== "" && Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

const BATCH_TO_EVENT: Record<BatchStatus, EventStatus> = {
  delivering: "delivering",
  delivered: "delivered",
  failed: "failed",
  dead: "dead",
};

/** Storage in this process's memory: for tests, examples and trying things out. Lost on restart. */
export function memoryStorage(): Storage {
  const events = new Map<string, InboxEvent>();
  const byDedupe = new Map<string, string>();
  const batches = new Map<string, Batch>();
  const routes = new Map<string, Route>();
  const rules = new Map<string, Map<string, StoredRule>>();
  const versions = new Map<string, string>();
  const locks = new Set<string>();
  const spendLocks = new Map<string, Promise<void>>();
  const copy = <T>(value: T): T => structuredClone(value);

  const eventIn = (tenant: string, id: string) => {
    const event = events.get(id);
    return event && event.tenant === tenant ? event : undefined;
  };
  const claimable = (event: InboxEvent, now: Date) =>
    (event.status === "received" || event.status === "classifying") &&
    (event.notBefore === null || event.notBefore.getTime() <= now.getTime());

  return {
    async insertEvent(event) {
      const key = k(event.tenant, event.source, event.sourceEventId);
      const existingId = byDedupe.get(key);
      const existing = existingId ? events.get(existingId) : undefined;
      if (existing) {
        existing.duplicates += 1;
        return { inserted: false, event: copy(existing) };
      }
      events.set(event.id, copy(event));
      byDedupe.set(key, event.id);
      return { inserted: true, event: copy(event) };
    },

    async getEvents(tenant, ids) {
      return ids.flatMap((id) => {
        const event = eventIn(tenant, id);
        return event ? [copy(event)] : [];
      });
    },

    async claimForClassify({ now, leaseUntil, limit, tenant, ids }) {
      const pool = ids ? ids.flatMap((id) => events.get(id) ?? []) : [...events.values()];
      const claimed: InboxEvent[] = [];
      for (const event of pool.sort(byTime)) {
        if (claimed.length >= limit) break;
        if (tenant !== undefined && event.tenant !== tenant) continue;
        if (!claimable(event, now)) continue;
        event.status = "classifying";
        event.notBefore = leaseUntil;
        claimed.push(copy(event));
      }
      return claimed;
    },

    async updateEvent(tenant, id, expect: EventExpectation, patch: EventPatch) {
      const event = eventIn(tenant, id);
      if (!event || event.status !== expect.status) return false;
      if (
        expect.notBefore !== undefined &&
        (event.notBefore?.getTime() ?? null) !== (expect.notBefore?.getTime() ?? null)
      ) {
        return false;
      }
      Object.assign(event, copy(patch));
      return true;
    },

    async advanceSubjectVersion(tenant, source, subject, version) {
      const key = k(tenant, source, subject);
      const seen = versions.get(key);
      if (seen !== undefined && compareVersions(seen, version) > 0) return false;
      versions.set(key, version);
      return true;
    },

    async listRules(tenant) {
      return [...(rules.get(tenant)?.values() ?? [])]
        .map((r) => structuredClone(r))
        .sort((a, b) => a.position - b.position || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },

    async putRule(tenant, rule) {
      let own = rules.get(tenant);
      if (!own) {
        own = new Map();
        rules.set(tenant, own);
      }
      own.set(rule.name, structuredClone(rule));
    },

    async deleteRule(tenant, name) {
      return rules.get(tenant)?.delete(name) ?? false;
    },

    async withRouteLock<T>(tenant: string, routeKey: string, fn: () => Promise<T>): Promise<LockResult<T>> {
      const key = k(tenant, routeKey);
      if (locks.has(key)) return { acquired: false };
      locks.add(key);
      try {
        return { acquired: true, value: await fn() };
      } finally {
        locks.delete(key);
      }
    },

    async withSpendLock<T>(tenant: string, fn: () => Promise<T>): Promise<T> {
      const before = spendLocks.get(tenant) ?? Promise.resolve();
      const run = before.then(fn);
      const tail = run.then(
        () => {},
        () => {},
      );
      spendLocks.set(tenant, tail);
      try {
        return await run;
      } finally {
        if (spendLocks.get(tenant) === tail) spendLocks.delete(tenant);
      }
    },

    async pendingEvents(tenant, routeKey) {
      return [...events.values()]
        .filter((e) => e.tenant === tenant && e.routeKey === routeKey && e.status === "pending")
        .sort(byTime)
        .map(copy);
    },

    async openBatch(tenant, routeKey) {
      for (const batch of batches.values()) {
        if (
          batch.tenant === tenant &&
          batch.routeKey === routeKey &&
          (batch.status === "delivering" || batch.status === "failed")
        ) {
          return copy(batch);
        }
      }
      return null;
    },

    async createBatch(batch) {
      const pending = batch.eventIds.flatMap((id) => {
        const event = eventIn(batch.tenant, id);
        return event?.status === "pending" ? [event] : [];
      });
      if (pending.length === 0) return false;
      batches.set(batch.id, copy(batch));
      for (const event of pending)
        Object.assign(event, { status: "delivering", batchId: batch.id, notBefore: null });
      return true;
    },

    async settleBatch(tenant, batchId, patch: BatchPatch) {
      const batch = batches.get(batchId);
      if (!batch || batch.tenant !== tenant || batch.status === "delivered") return;
      Object.assign(batch, copy(patch));
      for (const id of batch.eventIds) {
        const event = eventIn(tenant, id);
        if (event?.batchId === batchId) event.status = BATCH_TO_EVENT[patch.status];
      }
    },

    async getRoute(tenant, routeKey) {
      const route = routes.get(k(tenant, routeKey));
      return route ? copy(route) : null;
    },

    async saveRoute(route) {
      routes.set(k(route.tenant, route.routeKey), copy(route));
    },

    async recordDelivery(tenant, routeKey, delivery) {
      const key = k(tenant, routeKey);
      const route = routes.get(key) ?? {
        tenant,
        routeKey,
        destination: null,
        sessionId: null,
        lastDeliveredAt: null,
        paused: false,
      };
      route.sessionId = delivery.sessionId;
      if (delivery.destination !== undefined) route.destination = copy(delivery.destination);
      route.lastDeliveredAt = new Date(delivery.deliveredAt);
      routes.set(key, route);
    },

    async activeRoutes(now, limit) {
      const due = new Map<string, RouteRef & { at: number }>();
      const add = (tenant: string, routeKey: string, at: number) => {
        const key = k(tenant, routeKey);
        const seen = due.get(key);
        if (!seen || at < seen.at) due.set(key, { tenant, routeKey, at });
      };
      for (const e of events.values()) {
        if (e.status !== "pending" || e.routeKey === null) continue;
        const at = e.notBefore?.getTime() ?? e.receivedAt.getTime();
        if (at <= now.getTime()) add(e.tenant, e.routeKey, at);
      }
      for (const b of batches.values()) {
        const at =
          b.status === "delivering"
            ? Math.min(b.createdAt.getTime(), now.getTime())
            : b.status === "failed"
              ? (b.nextAttemptAt?.getTime() ?? 0)
              : Number.POSITIVE_INFINITY;
        if (at <= now.getTime()) add(b.tenant, b.routeKey, at);
      }
      return [...due.values()]
        .filter((r) => !routes.get(k(r.tenant, r.routeKey))?.paused)
        .sort((a, b) => a.at - b.at)
        .slice(0, limit)
        .map(({ tenant, routeKey }) => ({ tenant, routeKey }));
    },

    async unclassifiedCount(now) {
      let count = 0;
      for (const event of events.values()) if (claimable(event, now)) count += 1;
      return count;
    },

    async batchTimes(tenant, since, by) {
      const times: Date[] = [];
      for (const b of batches.values()) {
        if (b.tenant !== tenant || b.createdAt.getTime() < since.getTime()) continue;
        if ("routeKey" in by ? b.routeKey === by.routeKey : b.sources.includes(by.source))
          times.push(new Date(b.createdAt));
      }
      return times;
    },

    async listEvents(query: EventQuery) {
      const ids = query.eventIds ? new Set(query.eventIds) : undefined;
      return [...events.values()]
        .filter(
          (e) =>
            e.tenant === query.tenant &&
            (ids === undefined || ids.has(e.id)) &&
            (query.routeKey === undefined || e.routeKey === query.routeKey) &&
            (query.source === undefined || e.source === query.source) &&
            (query.status === undefined || query.status.includes(e.status)) &&
            (query.since === undefined || e.receivedAt.getTime() >= query.since.getTime()),
        )
        .sort(byTime)
        .slice(-(query.limit ?? 100))
        .map(copy);
    },

    async listBatches(query: BatchQuery) {
      const ids = query.batchIds ? new Set(query.batchIds) : undefined;
      return [...batches.values()]
        .filter(
          (b) =>
            b.tenant === query.tenant &&
            (ids === undefined || ids.has(b.id)) &&
            (query.routeKey === undefined || b.routeKey === query.routeKey),
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(-(query.limit ?? 100))
        .map(copy);
    },

    async resetEvents(tenant, ids) {
      let count = 0;
      for (const id of ids) {
        const event = eventIn(tenant, id);
        if (!event || !FINAL_STATUSES.includes(event.status)) continue;
        Object.assign(event, {
          status: "received",
          batchId: null,
          rule: null,
          reason: null,
          notBefore: null,
          attempts: 0,
          subjectVersion: null,
        });
        count += 1;
      }
      return count;
    },
  };
}

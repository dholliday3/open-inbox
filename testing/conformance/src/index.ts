import type { Batch, BatchPatch, InboxEvent, Route, Storage } from "@dholliday3/open-inbox-core";
import { describe, expect, it } from "vitest";

export { incoming, ManualClock, request, SECRET, sign, testPack } from "./helpers.js";

export interface ConformanceOptions {
  /** A second handle on the same data, as another process would open it. Default: the same storage. */
  reopen?: (storage: Storage) => Storage;
}

const T0 = Date.parse("2026-12-17T09:00:00.000Z");
/** A time `ms` after the suite's start; most carry milliseconds, to catch precision loss. */
export const at = (ms: number) => new Date(T0 + ms);

let counter = 0;

/** A valid event for the suite; override any field. */
export function sampleEvent(over: Partial<InboxEvent> = {}): InboxEvent {
  counter += 1;
  return {
    id: `evt-${counter}`,
    tenant: "a",
    source: "test",
    sourceEventId: `src-${counter}`,
    type: "thing.happened",
    subject: null,
    actor: null,
    trust: "internal",
    urgency: "normal",
    occurredAt: at(counter * 1_000 + 1),
    receivedAt: at(counter * 1_000 + 2),
    payload: {},
    routeKey: null,
    subjectVersion: null,
    status: "received",
    reason: null,
    rule: null,
    batchId: null,
    duplicates: 0,
    attempts: 0,
    notBefore: null,
    ...over,
  };
}

export function sampleBatch(over: Partial<Batch> = {}): Batch {
  counter += 1;
  return {
    id: `batch-${counter}`,
    tenant: "a",
    routeKey: "r",
    eventIds: [],
    sources: ["test"],
    urgency: "normal",
    status: "delivering",
    attempts: 0,
    createdAt: at(counter * 1_000 + 3),
    nextAttemptAt: null,
    deliveredAt: null,
    error: null,
    sessionId: null,
    ...over,
  };
}

const sampleRoute = (over: Partial<Route> = {}): Route => ({
  tenant: "a",
  routeKey: "r",
  destination: { channelId: "C1", threadTs: "1.2" },
  sessionId: "s-1",
  lastDeliveredAt: at(5_123),
  paused: false,
  ...over,
});

const outcome = (batch: Batch, over: Partial<BatchPatch>): BatchPatch => ({
  status: batch.status,
  attempts: batch.attempts,
  nextAttemptAt: batch.nextAttemptAt,
  deliveredAt: batch.deliveredAt,
  error: batch.error,
  sessionId: batch.sessionId,
  ...over,
});

async function insert(storage: Storage, ...events: InboxEvent[]): Promise<void> {
  for (const event of events) await storage.insertEvent(event);
}

/** Saves a batch of one pending event. */
async function insertBatch(storage: Storage, over: Partial<Batch> = {}): Promise<Batch> {
  const { tenant = "a", routeKey = "r" } = over;
  const event = sampleEvent({ tenant, routeKey, status: "pending" });
  await insert(storage, event);
  const batch = sampleBatch({ ...over, eventIds: [event.id] });
  expect(await storage.createBatch(batch)).toBe(true);
  return batch;
}

const ids = (events: InboxEvent[]) => events.map((e) => e.id);
const times = (dates: Date[]) => dates.map((d) => d.getTime()).sort((x, y) => x - y);

/** Registers a `describe` block that checks a `Storage` against the contract in core's `interfaces.ts`. */
export function storageConformance(
  name: string,
  makeStorage: () => Storage | Promise<Storage>,
  options: ConformanceOptions = {},
): void {
  const other = (storage: Storage) => options.reopen?.(storage) ?? storage;

  describe(`${name}: storage conformance`, () => {
    it("records an event once per tenant, source and source id, and counts duplicates", async () => {
      const s = await makeStorage();
      const e = sampleEvent({
        actor: { id: "u-1", name: "Ana", isBot: false },
        payload: { title: "Bug", nested: { list: [1, "two", null, true] } },
        subject: "linear:issue:ENG-1",
        subjectVersion: "2026-12-17T08:00:00.000Z",
        notBefore: at(1_234),
      });
      expect(await s.insertEvent(e)).toEqual({ inserted: true, event: e });
      expect(await s.insertEvent({ ...e, id: "retry-1" })).toEqual({
        inserted: false,
        event: { ...e, duplicates: 1 },
      });
      await s.insertEvent({ ...e, id: "retry-2" });
      expect(await s.getEvents("a", [e.id, "retry-1"])).toEqual([{ ...e, duplicates: 2 }]);
      expect((await s.insertEvent({ ...e, id: "in-b", tenant: "b" })).inserted).toBe(true);
      expect((await s.insertEvent({ ...e, id: "other-source", source: "other" })).inserted).toBe(true);
    });

    it("keeps stored rules per tenant, in position then name order, and replaces by name", async () => {
      const s = await makeStorage();
      const rule = (name: string, position: number, then: "deliver" | "drop" = "deliver") => ({
        name,
        position,
        then,
        match: { source: "linear", "payload.data.labels.name": ["dwight"] },
      });
      await s.putRule("a", rule("b-second", 1));
      await s.putRule("a", rule("a-second", 1));
      await s.putRule("a", rule("first", 0));
      await s.putRule("b", rule("other-tenant", 0));
      expect((await s.listRules("a")).map((r) => r.name)).toEqual(["first", "a-second", "b-second"]);
      await s.putRule("a", rule("first", 5, "drop"));
      expect(await s.listRules("a")).toEqual([
        rule("a-second", 1),
        rule("b-second", 1),
        rule("first", 5, "drop"),
      ]);
      expect(await s.deleteRule("a", "first")).toBe(true);
      expect(await s.deleteRule("a", "first")).toBe(false);
      expect(await s.deleteRule("a", "other-tenant")).toBe(false);
      expect((await s.listRules("b")).map((r) => r.name)).toEqual(["other-tenant"]);
    });

    it("never reads or writes across tenants", async () => {
      const s = await makeStorage();
      const inBatch = sampleEvent({ routeKey: "r", status: "pending" });
      const pending = sampleEvent({ routeKey: "r2", status: "pending" });
      const fresh = sampleEvent();
      await insert(s, inBatch, pending, fresh);
      const batch = sampleBatch({ eventIds: [inBatch.id] });
      await s.createBatch(batch);
      await s.saveRoute(sampleRoute());
      expect(await s.advanceSubjectVersion("a", "test", "ENG-1", "5")).toBe(true);
      const before = await s.listEvents({ tenant: "a" });

      expect(await s.getEvents("b", ids(before))).toEqual([]);
      expect(await s.listEvents({ tenant: "b" })).toEqual([]);
      expect(await s.listBatches({ tenant: "b" })).toEqual([]);
      expect(await s.pendingEvents("b", "r2")).toEqual([]);
      expect(await s.openBatch("b", "r")).toBeNull();
      expect(await s.getRoute("b", "r")).toBeNull();
      expect(await s.batchTimes("b", at(0), { routeKey: "r" })).toEqual([]);
      expect(await s.batchTimes("b", at(0), { source: "test" })).toEqual([]);
      expect(await s.updateEvent("b", pending.id, { status: "pending" }, { status: "dead" })).toBe(false);
      expect(await s.resetEvents("b", ids(before))).toBe(0);
      expect(await s.claimForClassify({ now: at(1e6), leaseUntil: at(2e6), limit: 10, tenant: "b" })).toEqual(
        [],
      );
      await s.settleBatch("b", batch.id, outcome(batch, { status: "dead", attempts: 1, error: "x" }));
      await s.createBatch(sampleBatch({ tenant: "b", routeKey: "r2", eventIds: [pending.id] }));
      expect(await s.advanceSubjectVersion("b", "test", "ENG-1", "1")).toBe(true);
      const lock = await s.withRouteLock("a", "r", () => s.withRouteLock("b", "r", async () => "b ran"));
      expect(lock).toEqual({ acquired: true, value: { acquired: true, value: "b ran" } });

      expect(await s.listEvents({ tenant: "a" })).toEqual(before);
      expect(await s.openBatch("a", "r")).toEqual(batch);
      expect(await s.getRoute("a", "r")).toEqual(sampleRoute());
    });

    it("never gives the same event to two claimers", async () => {
      const s = await makeStorage();
      const t = other(s);
      const events = Array.from({ length: 20 }, () => sampleEvent());
      await insert(s, ...events);
      const claimed: string[] = [];
      for (let round = 0; round < 20; round += 1) {
        const results = await Promise.all(
          [s, t, s, t].map((x) => x.claimForClassify({ now: at(1e6), leaseUntil: at(2e6), limit: 3 })),
        );
        const got = results.flat();
        if (got.length === 0) break;
        claimed.push(...ids(got));
      }
      expect(claimed.sort()).toEqual(ids(events).sort());
    });

    it("claims in time order, within the limit, tenant and ids, and only once a hold or lease ends", async () => {
      const s = await makeStorage();
      const late = sampleEvent({ occurredAt: at(3_000) });
      const early = sampleEvent({ occurredAt: at(1_000) });
      const held = sampleEvent({ occurredAt: at(500), notBefore: at(50_000) });
      const otherTenant = sampleEvent({ tenant: "b", occurredAt: at(100) });
      const done = sampleEvent({ status: "kept", occurredAt: at(100) });
      await insert(s, late, early, held, otherTenant, done);

      const now = at(10_000);
      const lease = at(40_000);
      const byIds = await s.claimForClassify({
        now,
        leaseUntil: lease,
        limit: 10,
        tenant: "a",
        ids: [late.id],
      });
      expect(ids(byIds)).toEqual([late.id]);
      const first = await s.claimForClassify({ now, leaseUntil: lease, limit: 1, tenant: "a" });
      expect(first).toEqual([{ ...early, status: "classifying", notBefore: lease }]);
      expect(await s.claimForClassify({ now, leaseUntil: lease, limit: 10, tenant: "a" })).toEqual([]);

      const again = await s.claimForClassify({ now: at(50_000), leaseUntil: at(80_000), limit: 10 });
      expect(ids(again)).toEqual([otherTenant.id, held.id, early.id, late.id]);
      expect(again.every((e) => e.status === "classifying" && e.notBefore?.getTime() === T0 + 80_000)).toBe(
        true,
      );
    });

    it("updates an event only while it still has the expected status and hold, to the millisecond", async () => {
      const s = await makeStorage();
      const lease = at(30_456);
      const e = sampleEvent({ status: "classifying", notBefore: lease });
      await insert(s, e);
      const patch = {
        status: "pending" as const,
        reason: "triage:looks urgent",
        rule: "urgent-bugs",
        routeKey: "linear:issue:ENG-1",
        urgency: "high" as const,
        trust: "untrusted" as const,
        payload: { body: "fetched", list: [1, 2] },
        notBefore: null,
        attempts: 2,
      };
      expect(await s.updateEvent("a", e.id, { status: "received" }, patch)).toBe(false);
      expect(await s.updateEvent("a", e.id, { status: "classifying", notBefore: at(30_457) }, patch)).toBe(
        false,
      );
      expect(await s.updateEvent("a", e.id, { status: "classifying", notBefore: null }, patch)).toBe(false);
      expect(await s.getEvents("a", [e.id])).toEqual([e]);
      expect(
        await s.updateEvent("a", e.id, { status: "classifying", notBefore: new Date(lease) }, patch),
      ).toBe(true);
      expect(await s.getEvents("a", [e.id])).toEqual([{ ...e, ...patch }]);
      expect(await s.updateEvent("a", e.id, { status: "pending" }, { notBefore: at(99_999) })).toBe(true);
      expect((await s.getEvents("a", [e.id]))[0]?.notBefore).toEqual(at(99_999));
    });

    it("advances a subject's version only forwards, numbers as numbers and anything else as text", async () => {
      const s = await makeStorage();
      expect(await s.advanceSubjectVersion("a", "test", "n", "9")).toBe(true);
      expect(await s.advanceSubjectVersion("a", "test", "n", "10")).toBe(true);
      expect(await s.advanceSubjectVersion("a", "test", "n", "9")).toBe(false);
      expect(await s.advanceSubjectVersion("a", "test", "n", "10")).toBe(true);
      expect(await s.advanceSubjectVersion("a", "test", "t", "2026-12-17T08:00:00.000Z")).toBe(true);
      expect(await s.advanceSubjectVersion("a", "test", "t", "2026-12-17T07:59:59.999Z")).toBe(false);
      expect(await s.advanceSubjectVersion("a", "test", "t", "2026-12-17T08:00:00.001Z")).toBe(true);
      expect(await s.advanceSubjectVersion("a", "other", "t", "2026-01-01T00:00:00.000Z")).toBe(true);
    });

    it("lets one holder at a time take a route's lock, and frees it when fn throws", async () => {
      const s = await makeStorage();
      const t = other(s);
      let release: () => void = () => {};
      let entered: () => void = () => {};
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const first = s.withRouteLock("a", "r", async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return "first";
      });
      await inside;
      expect(await t.withRouteLock("a", "r", async () => "second")).toEqual({ acquired: false });
      expect(await s.withRouteLock("a", "r", async () => "same handle")).toEqual({ acquired: false });
      expect(await t.withRouteLock("a", "r-other", async () => "other")).toEqual({
        acquired: true,
        value: "other",
      });
      release();
      expect(await first).toEqual({ acquired: true, value: "first" });

      await expect(
        s.withRouteLock("a", "r", async () => {
          throw new Error("drain crashed");
        }),
      ).rejects.toThrow("drain crashed");
      expect(await t.withRouteLock("a", "r", async () => "after")).toEqual({
        acquired: true,
        value: "after",
      });
    });

    it("makes a second spend lock wait, inside a route lock or not, and frees it when fn throws", async () => {
      const s = await makeStorage();
      const t = other(s);
      const order: string[] = [];
      let release: () => void = () => {};
      let entered: () => void = () => {};
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const first = s.withRouteLock("a", "r1", () =>
        s.withSpendLock("a", async () => {
          entered();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          order.push("first");
        }),
      );
      await inside;
      const second = t.withSpendLock("a", async () => {
        order.push("second");
      });
      const otherTenant = t.withSpendLock("b", async () => {
        order.push("other tenant");
      });
      await otherTenant;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(order).toEqual(["other tenant"]);
      release();
      await first;
      await second;
      expect(order).toEqual(["other tenant", "first", "second"]);

      await expect(
        s.withSpendLock("a", async () => {
          throw new Error("count failed");
        }),
      ).rejects.toThrow("count failed");
      expect(await t.withSpendLock("a", async () => "after")).toBe("after");
    });

    it("createBatch moves the batch's pending events to delivering and leaves the rest", async () => {
      const s = await makeStorage();
      const a = sampleEvent({ routeKey: "r", status: "pending", notBefore: at(1) });
      const b = sampleEvent({ routeKey: "r", status: "pending" });
      const kept = sampleEvent({ routeKey: "r", status: "kept" });
      await insert(s, a, b, kept);
      const batch = sampleBatch({ eventIds: [a.id, b.id, kept.id], urgency: "high", sources: ["test", "x"] });
      await s.createBatch(batch);
      expect(await s.getEvents("a", [a.id, b.id, kept.id])).toEqual([
        { ...a, status: "delivering", batchId: batch.id, notBefore: null },
        { ...b, status: "delivering", batchId: batch.id },
        kept,
      ]);
      expect(await s.openBatch("a", "r")).toEqual(batch);
      expect(await s.pendingEvents("a", "r")).toEqual([]);

      const late = sampleBatch({ routeKey: "r-late", eventIds: [a.id, b.id] });
      expect(await s.createBatch(late)).toBe(false);
      expect(await s.listBatches({ tenant: "a" })).toEqual([batch]);
    });

    it("settleBatch records the outcome on the batch and on the events still in it", async () => {
      const s = await makeStorage();
      const a = sampleEvent({ routeKey: "r", status: "pending" });
      const kept = sampleEvent({ routeKey: "r", status: "kept" });
      await insert(s, a, kept);
      const batch = sampleBatch({ eventIds: [a.id, kept.id] });
      await s.createBatch(batch);
      expect(await s.resetEvents("a", [a.id])).toBe(0);

      const failed = outcome(batch, {
        status: "failed",
        attempts: 1,
        nextAttemptAt: at(61_001),
        error: "Error: runtime down",
      });
      await s.settleBatch("a", batch.id, failed);
      expect(await s.openBatch("a", "r")).toEqual({ ...batch, ...failed });
      expect((await s.getEvents("a", [a.id, kept.id])).map((e) => e.status)).toEqual(["failed", "kept"]);

      const delivered = outcome(batch, {
        status: "delivered",
        attempts: 2,
        deliveredAt: at(62_002),
        sessionId: "s-9",
      });
      await s.settleBatch("a", batch.id, delivered);
      expect(await s.openBatch("a", "r")).toBeNull();
      expect(await s.listBatches({ tenant: "a" })).toEqual([{ ...batch, ...delivered }]);
      expect((await s.getEvents("a", [a.id]))[0]?.status).toBe("delivered");

      // A drain whose lock ran out can't undo the delivery.
      await s.settleBatch("a", batch.id, outcome(batch, { status: "dead", attempts: 3, error: "late" }));
      expect(await s.listBatches({ tenant: "a" })).toEqual([{ ...batch, ...delivered }]);
      expect((await s.getEvents("a", [a.id]))[0]?.status).toBe("delivered");
    });

    it("lists one route's pending events in time order", async () => {
      const s = await makeStorage();
      const second = sampleEvent({ routeKey: "r", status: "pending", occurredAt: at(2_000) });
      const tieLater = sampleEvent({
        routeKey: "r",
        status: "pending",
        occurredAt: at(1_000),
        receivedAt: at(9),
      });
      const tieEarlier = sampleEvent({
        routeKey: "r",
        status: "pending",
        occurredAt: at(1_000),
        receivedAt: at(8),
      });
      await insert(
        s,
        second,
        tieLater,
        tieEarlier,
        sampleEvent({ routeKey: "r2", status: "pending" }),
        sampleEvent({ routeKey: "r", status: "kept" }),
      );
      expect(ids(await s.pendingEvents("a", "r"))).toEqual([tieEarlier.id, tieLater.id, second.id]);
    });

    it("finds routes with work due, most overdue first, for the sweep", async () => {
      const s = await makeStorage();
      await insert(
        s,
        sampleEvent({ routeKey: "pending", status: "pending", receivedAt: at(300) }),
        sampleEvent({ routeKey: "pending", status: "pending", receivedAt: at(100) }),
        sampleEvent({ tenant: "b", routeKey: "pending", status: "pending", receivedAt: at(400) }),
        sampleEvent({ routeKey: "held", status: "pending", receivedAt: at(1), notBefore: at(5_000) }),
        sampleEvent({ routeKey: "kept", status: "kept", receivedAt: at(1) }),
        sampleEvent({ routeKey: "received", status: "received", receivedAt: at(1) }),
      );
      await insertBatch(s, { routeKey: "open", createdAt: at(200) });
      const failed = await insertBatch(s, { routeKey: "failed", createdAt: at(1) });
      await s.settleBatch("a", failed.id, outcome(failed, { status: "failed", nextAttemptAt: at(6_000) }));
      const done = await insertBatch(s, { routeKey: "done", createdAt: at(1) });
      await s.settleBatch("a", done.id, outcome(done, { status: "delivered", deliveredAt: at(1) }));

      const key = (r: { tenant: string; routeKey: string }) => `${r.tenant}/${r.routeKey}`;
      expect((await s.activeRoutes(at(1_000), 10)).map(key)).toEqual(["a/pending", "a/open", "b/pending"]);
      expect((await s.activeRoutes(at(6_000), 10)).map(key)).toEqual([
        "a/pending",
        "a/open",
        "b/pending",
        "a/held",
        "a/failed",
      ]);
      expect((await s.activeRoutes(at(6_000), 2)).map(key)).toEqual(["a/pending", "a/open"]);
      await s.saveRoute(sampleRoute({ routeKey: "pending", paused: true }));
      expect((await s.activeRoutes(at(6_000), 2)).map(key)).toEqual(["a/open", "b/pending"]);
    });

    it("counts events waiting to be classified, across tenants", async () => {
      const s = await makeStorage();
      await insert(
        s,
        sampleEvent(),
        sampleEvent({ tenant: "b" }),
        sampleEvent({ notBefore: at(20_000) }),
        sampleEvent({ status: "classifying", notBefore: at(9_999) }),
        sampleEvent({ status: "classifying", notBefore: at(10_000) }),
        sampleEvent({ status: "classifying", notBefore: at(10_001) }),
        sampleEvent({ status: "pending" }),
      );
      expect(await s.unclassifiedCount(at(10_000))).toBe(4);
    });

    it("lists batch times since a moment, by route or by source", async () => {
      const s = await makeStorage();
      const add = async (routeKey: string, sources: string[], createdAt: Date) => {
        const batch = await insertBatch(s, { routeKey, sources, createdAt });
        await s.settleBatch("a", batch.id, outcome(batch, { status: "delivered", deliveredAt: createdAt }));
      };
      await add("r1", ["linear"], at(1_000));
      await add("r1", ["linear"], at(5_001));
      await add("r1", ["posthog", "linear"], at(6_002));
      await add("r2", ["posthog"], at(7_003));
      expect(times(await s.batchTimes("a", at(5_001), { routeKey: "r1" }))).toEqual(
        times([at(5_001), at(6_002)]),
      );
      expect(times(await s.batchTimes("a", at(2_000), { source: "posthog" }))).toEqual(
        times([at(6_002), at(7_003)]),
      );
    });

    it("lists events by every filter, in time order, up to the limit", async () => {
      const s = await makeStorage();
      const c = sampleEvent({
        occurredAt: at(3_000),
        receivedAt: at(9_000),
        routeKey: "r",
        status: "pending",
      });
      const a = sampleEvent({
        occurredAt: at(1_000),
        receivedAt: at(7_000),
        source: "linear",
        status: "kept",
      });
      const b = sampleEvent({
        occurredAt: at(1_000),
        receivedAt: at(8_000),
        routeKey: "r",
        status: "dropped",
      });
      await insert(s, c, a, b, sampleEvent({ tenant: "b", occurredAt: at(0) }));
      expect(ids(await s.listEvents({ tenant: "a" }))).toEqual([a.id, b.id, c.id]);
      expect(ids(await s.listEvents({ tenant: "a", routeKey: "r" }))).toEqual([b.id, c.id]);
      expect(ids(await s.listEvents({ tenant: "a", source: "linear" }))).toEqual([a.id]);
      expect(ids(await s.listEvents({ tenant: "a", status: ["kept", "pending"] }))).toEqual([a.id, c.id]);
      expect(ids(await s.listEvents({ tenant: "a", eventIds: [c.id, a.id] }))).toEqual([a.id, c.id]);
      expect(ids(await s.listEvents({ tenant: "a", since: at(8_000) }))).toEqual([b.id, c.id]);
      expect(ids(await s.listEvents({ tenant: "a", limit: 2 }))).toEqual([b.id, c.id]);
    });

    it("lists batches by route and id, oldest first", async () => {
      const s = await makeStorage();
      const later = await insertBatch(s, { routeKey: "r1", createdAt: at(2_000), status: "delivered" });
      const earlier = await insertBatch(s, { routeKey: "r1", createdAt: at(1_000), status: "dead" });
      const elsewhere = await insertBatch(s, { routeKey: "r2", createdAt: at(500) });
      expect(await s.listBatches({ tenant: "a" })).toEqual([elsewhere, earlier, later]);
      expect(await s.listBatches({ tenant: "a", routeKey: "r1" })).toEqual([earlier, later]);
      expect(await s.listBatches({ tenant: "a", batchIds: [later.id] })).toEqual([later]);
      expect(await s.listBatches({ tenant: "a", limit: 2 })).toEqual([earlier, later]);
    });

    it("saves a route and reads back the latest", async () => {
      const s = await makeStorage();
      await s.saveRoute(sampleRoute({ sessionId: null, destination: null, lastDeliveredAt: null }));
      const latest = sampleRoute({ paused: true });
      await s.saveRoute(latest);
      expect(await s.getRoute("a", "r")).toEqual(latest);
    });

    it("records a delivery without unpausing the route or dropping its destination", async () => {
      const s = await makeStorage();
      await s.recordDelivery("a", "new", { sessionId: "s-1", deliveredAt: at(1) });
      expect(await s.getRoute("a", "new")).toEqual(
        sampleRoute({ routeKey: "new", destination: null, sessionId: "s-1", lastDeliveredAt: at(1) }),
      );
      await s.saveRoute(sampleRoute({ paused: true }));
      await s.recordDelivery("a", "r", { sessionId: "s-2", deliveredAt: at(2) });
      expect(await s.getRoute("a", "r")).toEqual(
        sampleRoute({ paused: true, sessionId: "s-2", lastDeliveredAt: at(2) }),
      );
      await s.recordDelivery("a", "r", {
        sessionId: "s-3",
        destination: { channelId: "C2" },
        deliveredAt: at(3),
      });
      expect((await s.getRoute("a", "r"))?.destination).toEqual({ channelId: "C2" });
    });

    it("resets events for replay: received again, with batch, rule, reason, hold, attempts and version cleared", async () => {
      const s = await makeStorage();
      const e = sampleEvent({
        status: "dead",
        batchId: "batch-x",
        rule: "urgent",
        reason: "Error: down",
        notBefore: at(1),
        attempts: 3,
        routeKey: "r",
        subjectVersion: "2026-12-17T08:00:00.000Z",
      });
      await insert(s, e);
      const live = sampleEvent({ status: "classifying" });
      await insert(s, live);
      expect(await s.resetEvents("a", [e.id, live.id, "missing"])).toBe(1);
      expect((await s.getEvents("a", [live.id]))[0]?.status).toBe("classifying");
      expect(await s.getEvents("a", [e.id])).toEqual([
        {
          ...e,
          status: "received",
          batchId: null,
          rule: null,
          reason: null,
          notBefore: null,
          attempts: 0,
          subjectVersion: null,
        },
      ]);
    });
  });
}
export { outboxStorageConformance, sampleMessage } from "./outbox.js";

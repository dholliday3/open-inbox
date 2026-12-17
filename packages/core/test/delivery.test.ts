import { describe, expect, it } from "vitest";
import { incoming, ManualClock, request, testPack } from "../../../testing/conformance/src/helpers.js";
import {
  callbackRuntime,
  type DeliveryInput,
  DeliveryNotReadyError,
  type InboxOptions,
  memoryStorage,
  openInbox,
  PermanentDeliveryError,
} from "../src/index.js";

function make(extra: Partial<InboxOptions> & { fail?: (input: DeliveryInput) => Error | undefined } = {}) {
  const clock = new ManualClock();
  const deliveries: DeliveryInput[] = [];
  const { fail, ...rest } = extra;
  const inbox = openInbox({
    storage: memoryStorage(),
    sources: [testPack()],
    runtime: callbackRuntime(async (input) => {
      deliveries.push(input);
      const error = fail?.(input);
      if (error) throw error;
      return { sessionId: `session-${input.route.routeKey}` };
    }),
    production: true,
    clock,
    defaultAction: "deliver",
    batch: { settleMs: 2_000, maxWaitMs: 10_000, maxEvents: 10 },
    retry: { attempts: 3, baseMs: 1_000, maxMs: 60_000 },
    ...rest,
  });
  return { inbox, clock, deliveries };
}

describe("batching and delivery", () => {
  it("delivers a burst on one subject as one turn after it settles", async () => {
    const { inbox, clock, deliveries } = make();
    await inbox.handle(request([{ id: "a", subject: "ENG-1" }]), { source: "test" });
    await clock.advance(1_000, inbox);
    await inbox.handle(request([{ id: "b", subject: "ENG-1" }]), { source: "test" });
    await clock.advance(1_999, inbox);
    expect(deliveries).toHaveLength(0);
    await clock.advance(1, inbox);
    expect(deliveries.map((d) => d.events.map((e) => e.sourceEventId))).toEqual([["a", "b"]]);
    const { route } = await inbox.inspect({ routeKey: "ENG-1" });
    expect(route?.sessionId).toBe("session-ENG-1");
  });

  it("delivers urgent events at once", async () => {
    const { inbox, deliveries } = make();
    await inbox.handle(request([{ id: "a", subject: "ENG-1", urgency: "high" }]), { source: "test" });
    await inbox.idle();
    expect(deliveries).toHaveLength(1);
  });

  it("retries a failed batch with the same id, then dead-letters it", async () => {
    const { inbox, clock, deliveries } = make({ fail: () => new Error("runtime down") });
    await inbox.ingest(incoming("a", { urgency: "high" }), { source: "test" });
    await inbox.idle();
    await clock.advance(1_000, inbox);
    await clock.advance(2_000, inbox);
    expect(deliveries).toHaveLength(3);
    expect(new Set(deliveries.map((d) => d.batch.id)).size).toBe(1);
    const { events, batches } = await inbox.inspect();
    expect(events[0]?.status).toBe("dead");
    expect(batches[0]).toMatchObject({ status: "dead", attempts: 3 });
  });

  it("waits for a runtime that isn't ready without using up attempts", async () => {
    let ready = false;
    const { inbox, clock, deliveries } = make({
      fail: () => (ready ? undefined : new DeliveryNotReadyError("no handles yet")),
    });
    await inbox.ingest(incoming("a", { urgency: "high" }), { source: "test" });
    await inbox.idle();
    for (let i = 0; i < 5; i++) await clock.advance(1_000, inbox);
    expect((await inbox.inspect()).batches[0]).toMatchObject({ status: "failed", attempts: 0 });
    ready = true;
    await clock.advance(1_000, inbox);
    expect(deliveries).toHaveLength(7);
    expect((await inbox.inspect()).batches[0]).toMatchObject({ status: "delivered", attempts: 1 });
  });

  it("dead-letters at once on a permanent error", async () => {
    const { inbox, deliveries } = make({ fail: () => new PermanentDeliveryError("no destination") });
    await inbox.ingest(incoming("a", { urgency: "high" }), { source: "test" });
    await inbox.idle();
    expect(deliveries).toHaveLength(1);
    expect((await inbox.inspect()).events[0]?.status).toBe("dead");
  });

  it("holds events over the spend budget and delivers them when it frees up", async () => {
    const { inbox, clock, deliveries } = make({ spend: { turnsPerRoutePerHour: 1 } });
    await inbox.ingest(incoming("a", { subject: "ENG-1" }), { source: "test" });
    await clock.advance(2_000, inbox);
    await inbox.ingest(incoming("b", { subject: "ENG-1" }), { source: "test" });
    await clock.advance(2_000, inbox);
    expect(deliveries).toHaveLength(1);
    const held = (await inbox.inspect({ routeKey: "ENG-1" })).events.find((e) => e.sourceEventId === "b");
    expect(held).toMatchObject({ status: "pending", reason: "held:over_budget_route" });
    await clock.advance(3_600_000, inbox);
    expect(deliveries.map((d) => d.events.map((e) => e.sourceEventId))).toEqual([["a"], ["b"]]);
  });

  it("delivers again after a crash mid-delivery, with the same batch id", async () => {
    const storage = memoryStorage();
    const clock = new ManualClock();
    const seen: string[] = [];
    const base = {
      storage,
      sources: [testPack()],
      production: true,
      clock,
      defaultAction: "deliver" as const,
    };
    const crashing = openInbox({
      ...base,
      autoDrain: false,
      runtime: callbackRuntime(async ({ batch }) => {
        seen.push(batch.id);
        await new Promise(() => {});
      }),
    });
    await crashing.ingest(incoming("a", { urgency: "high" }), { source: "test" });
    await crashing.process();
    void crashing.drain({ routeKey: "source:test" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The process "dies" here: its lock goes with it.
    const lock = storage.withRouteLock;
    storage.withRouteLock = (_t, _k, fn) => fn().then((value) => ({ acquired: true as const, value }));
    const restarted = openInbox({
      ...base,
      runtime: callbackRuntime(async ({ batch }) => {
        seen.push(batch.id);
      }),
    });
    await restarted.sweep();
    storage.withRouteLock = lock;
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
    expect((await restarted.inspect()).events[0]?.status).toBe("delivered");
  });
});

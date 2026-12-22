import { describe, expect, it } from "vitest";
import { incoming, ManualClock, request, testPack } from "../../../testing/conformance/src/helpers.js";
import {
  callbackRuntime,
  type DeliveryInput,
  type InboxOptions,
  memoryStorage,
  openInbox,
  PermanentDeliveryError,
  Refusal,
} from "../src/index.js";

function make(
  extra: Partial<InboxOptions> & { onDeliver?: (input: DeliveryInput) => Promise<void> | void } = {},
) {
  const clock = new ManualClock();
  const deliveries: DeliveryInput[] = [];
  const { onDeliver, ...rest } = extra;
  const inbox = openInbox({
    storage: memoryStorage(),
    sources: [testPack()],
    runtime: callbackRuntime(async (input) => {
      deliveries.push(input);
      await onDeliver?.(input);
    }),
    production: true,
    clock,
    defaultAction: "deliver",
    batch: { settleMs: 2_000, maxWaitMs: 10_000, maxEvents: 10 },
    retry: { attempts: 2, baseMs: 1_000, maxMs: 60_000 },
    ...rest,
  });
  return { inbox, clock, deliveries };
}

describe("failure handling", () => {
  it("counts a delivery that never finished, so a crash loop dead-letters", async () => {
    const storage = memoryStorage();
    const clock = new ManualClock();
    const base = {
      storage,
      sources: [testPack()],
      production: true,
      clock,
      defaultAction: "deliver" as const,
    };
    let calls = 0;
    const hanging = openInbox({
      ...base,
      autoDrain: false,
      retry: { attempts: 1 },
      runtime: callbackRuntime(async () => {
        calls += 1;
        await new Promise(() => {});
      }),
    });
    await hanging.ingest(incoming("a", { urgency: "high" }), { source: "test" });
    await hanging.process();
    void hanging.drain({ routeKey: "source:test" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    storage.withRouteLock = (_t, _k, fn) => fn().then((value) => ({ acquired: true as const, value }));
    const restarted = openInbox({
      ...base,
      retry: { attempts: 1 },
      runtime: callbackRuntime(async () => {}),
    });
    await restarted.sweep();
    expect(calls).toBe(1);
    const { events, batches } = await restarted.inspect();
    expect(events[0]?.status).toBe("dead");
    expect(batches[0]).toMatchObject({ status: "dead", attempts: 1 });
  });

  it("times out a delivery that hangs and tells the runtime to stop", async () => {
    let signal: AbortSignal | undefined;
    const { inbox, clock } = make({
      deliveryTimeoutMs: 5_000,
      onDeliver: async (input) => {
        signal = input.signal;
        await new Promise(() => {});
      },
    });
    await inbox.ingest(incoming("a", { urgency: "high" }), { source: "test" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await clock.advance(5_000);
    await inbox.idle();
    expect(signal?.aborted).toBe(true);
    expect((await inbox.inspect()).batches[0]).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("dead-letters an event whose rule throws instead of leaving it stuck", async () => {
    const { inbox, clock } = make({
      rules: [
        {
          name: "broken",
          match: () => {
            throw new Error("bad rule");
          },
          then: "deliver",
        },
      ],
    });
    await inbox.ingest(incoming("a"), { source: "test" });
    await inbox.idle();
    expect((await inbox.inspect()).events[0]).toMatchObject({ status: "received", reason: "rule_failed" });
    await clock.advance(60_000, inbox);
    expect((await inbox.inspect()).events[0]).toMatchObject({ status: "dead", reason: "rule_failed" });
  });

  it("dead-letters an event the ledger can't save after triage, instead of paying for triage forever", async () => {
    const storage = memoryStorage();
    const { updateEvent } = storage;
    storage.updateEvent = async (tenant, id, expect, patch) => {
      if (patch.status === "pending") throw new Error("index row too big");
      return updateEvent(tenant, id, expect, patch);
    };
    let triaged = 0;
    const { inbox, clock } = make({
      storage,
      autoDrain: false,
      triage: async () => {
        triaged += 1;
        return { action: "deliver", reason: "yes" };
      },
    });
    await inbox.ingest(incoming("a"), { source: "test" });
    for (let i = 0; i < 4; i += 1) {
      await inbox.sweep();
      await clock.advance(60_000);
    }
    expect((await inbox.inspect()).events[0]).toMatchObject({ status: "dead", reason: "classify_failed" });
    expect(triaged).toBe(2);
  });

  it("gives the agent no empty turn when a stalled drain's events were delivered by another", async () => {
    const storage = memoryStorage();
    const { pendingEvents } = storage;
    // The first drain's lock runs out while it's stalled, right after it read what's pending.
    storage.withRouteLock = async (_t, _k, fn) => ({ acquired: true, value: await fn() });
    let stalled = true;
    storage.pendingEvents = async (tenant, routeKey) => {
      const events = await pendingEvents(tenant, routeKey);
      if (stalled) {
        stalled = false;
        await inbox.drain({ routeKey });
      }
      return events;
    };
    const { inbox, deliveries } = make({ storage, autoDrain: false });
    await inbox.ingest(incoming("a", { subject: "ENG-1", urgency: "high" }), { source: "test" });
    await inbox.process();
    await inbox.drain({ routeKey: "ENG-1" });
    expect(deliveries.map((d) => d.events.length)).toEqual([1]);
    expect((await inbox.inspect()).batches).toHaveLength(1);
  });

  it("keeps draining a route after a batch dies", async () => {
    const { inbox, clock, deliveries } = make({
      onDeliver: async (input) => {
        if (input.events[0]?.sourceEventId === "a") {
          await inbox.ingest(incoming("b", { subject: "ENG-1" }), { source: "test" });
          throw new PermanentDeliveryError("bad payload");
        }
      },
    });
    await inbox.ingest(incoming("a", { subject: "ENG-1", urgency: "high" }), { source: "test" });
    await inbox.idle();
    await clock.advance(2_000, inbox);
    expect(deliveries.map((d) => d.events.map((e) => e.sourceEventId))).toEqual([["a"], ["b"]]);
  });

  it("delivers an urgent event even while others on its route are held for spend", async () => {
    const { inbox, clock, deliveries } = make({ spend: { turnsPerRoutePerHour: 1 } });
    await inbox.ingest(incoming("a", { subject: "ENG-1" }), { source: "test" });
    await clock.advance(2_000, inbox);
    await inbox.ingest(incoming("b", { subject: "ENG-1" }), { source: "test" });
    await clock.advance(2_000, inbox);
    await inbox.ingest(incoming("c", { subject: "ENG-1", urgency: "high" }), { source: "test" });
    await inbox.idle();
    expect(deliveries.map((d) => d.events.map((e) => e.sourceEventId))).toEqual([["a"], ["c"]]);
  });
});

describe("what callers and hooks can't do", () => {
  it("answers 500 when the tenant lookup fails, so the provider retries", async () => {
    const { inbox } = make({
      tenancy: {
        from: () => {
          throw new Error("database down");
        },
      },
    });
    const response = await inbox.handle(request([{ id: "a" }]), { source: "test" });
    expect(response.status).toBe(500);
  });

  it("never lets redact or enrich raise trust or move an event to another tenant", async () => {
    const pack = {
      ...testPack(),
      parse: () => [incoming("a", { trust: "untrusted", urgency: "high" })],
      enrich: async () => ({ trust: "internal" as never }),
    };
    const { inbox, deliveries } = make({
      sources: [pack],
      redact: (event) => ({ ...event, trust: "internal", tenant: "someone-else" }),
    });
    await inbox.handle(request([{ id: "a" }]), { source: "test" });
    await inbox.idle();
    expect(deliveries[0]?.events[0]).toMatchObject({ trust: "untrusted", tenant: "default" });
  });

  it("delivers an event whose enrich keeps failing as untrusted", async () => {
    const pack = {
      ...testPack(),
      parse: () => [incoming("a", { trust: "internal" })],
      enrich: async () => {
        throw new Error("provider down");
      },
    };
    const { inbox, clock, deliveries } = make({ sources: [pack] });
    await inbox.handle(request([{ id: "a" }]), { source: "test" });
    await inbox.idle();
    expect(deliveries).toHaveLength(0);
    await clock.advance(60_000, inbox);
    expect(deliveries[0]?.events[0]).toMatchObject({ trust: "untrusted" });
  });

  it("dead-letters an event only trusted mail's rule wants while enrich is down, and checks it on replay", async () => {
    let down = true;
    const pack = {
      ...testPack(),
      parse: () => [incoming("a", { trust: "internal" })],
      enrich: async () => {
        if (down) throw new Error("provider down");
        return {};
      },
    };
    const { inbox, clock, deliveries } = make({
      sources: [pack],
      defaultAction: "keep",
      rules: [{ name: "team-mail", match: { trust: "internal" }, then: "deliver" }],
    });
    await inbox.handle(request([{ id: "a" }]), { source: "test" });
    await clock.advance(60_000, inbox);
    const event = (await inbox.inspect()).events[0];
    expect(event).toMatchObject({ status: "dead", reason: "enrich_failed" });
    expect(deliveries).toHaveLength(0);
    down = false;
    await inbox.replay({ eventIds: [event?.id as string] });
    await clock.advance(60_000, inbox);
    expect(deliveries[0]?.events[0]).toMatchObject({ trust: "internal", rule: "team-mail" });
  });

  it("refuses events a pack or caller gets wrong", async () => {
    const pack = { ...testPack(), parse: () => [incoming("", { occurredAt: new Date("nope") })] };
    const { inbox } = make({ sources: [pack] });
    const response = await inbox.handle(request([{ id: "a" }]), { source: "test" });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain(
      "sourceEventId",
    );
    await expect(
      inbox.ingest(incoming("b", { payload: [] as never }), { source: "test" }),
    ).rejects.toBeInstanceOf(Refusal);
    expect((await inbox.inspect()).events).toHaveLength(0);
  });

  it("replays an event even when a newer one about the same subject has arrived since", async () => {
    let down = true;
    const { inbox, clock, deliveries } = make({
      retry: { attempts: 1 },
      onDeliver: () => {
        if (down) throw new Error("runtime down");
      },
    });
    await inbox.ingest(incoming("created", { subject: "ENG-1", subjectVersion: "1" }), { source: "test" });
    await clock.advance(2_000, inbox);
    down = false;
    await inbox.ingest(incoming("updated", { subject: "ENG-1", subjectVersion: "2" }), { source: "test" });
    await clock.advance(2_000, inbox);
    const created = (await inbox.inspect()).events.find((e) => e.sourceEventId === "created");
    expect(created?.status).toBe("dead");
    await inbox.replay({ eventIds: [created?.id as string] });
    await clock.advance(2_000, inbox);
    expect(deliveries.at(-1)?.events.map((e) => e.sourceEventId)).toEqual(["created"]);
    expect((await inbox.inspect()).events.map((e) => e.status)).toEqual(["delivered", "delivered"]);
  });

  it("doesn't replay events still in flight", async () => {
    const { inbox } = make();
    const { accepted } = await inbox.ingest(incoming("a", { subject: "ENG-1" }), { source: "test" });
    await inbox.idle();
    expect((await inbox.inspect()).events[0]?.status).toBe("pending");
    expect(await inbox.replay({ eventIds: accepted.map((e) => e.id) })).toBe(0);
  });
});

describe("one bad route", () => {
  it("doesn't stop the sweep: the routes behind it still deliver, and the failure is reported", async () => {
    const storage = memoryStorage();
    const { createBatch } = storage;
    storage.createBatch = async (batch) => {
      if (batch.routeKey === "bad") throw new Error("db error");
      return createBatch(batch);
    };
    const { inbox, clock, deliveries } = make({ storage, autoDrain: false });
    await inbox.ingest(incoming("1", { subject: "bad" }), { source: "test" });
    await clock.advance(10);
    await inbox.ingest(incoming("2", { subject: "good" }), { source: "test" });
    await clock.advance(5_000);
    expect((await inbox.sweep()).routes).toEqual([
      { tenant: "default", routeKey: "bad", result: { status: "error", error: "Error: db error" } },
      { tenant: "default", routeKey: "good", result: { status: "idle", delivered: 1 } },
    ]);
    expect(deliveries.map((d) => d.route.routeKey)).toEqual(["good"]);
  });
});

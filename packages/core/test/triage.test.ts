import { describe, expect, it } from "vitest";
import { incoming, ManualClock, testPack } from "../../../testing/conformance/src/helpers.js";
import {
  callbackRuntime,
  type DeliveryInput,
  type InboxEvent,
  type InboxOptions,
  memoryStorage,
  openInbox,
  type Triage,
} from "../src/index.js";

function make(extra: Partial<InboxOptions> = {}) {
  const clock = new ManualClock();
  const deliveries: DeliveryInput[] = [];
  const inbox = openInbox({
    storage: memoryStorage(),
    sources: [testPack()],
    runtime: callbackRuntime(async (input) => {
      deliveries.push(input);
      return { sessionId: `session-${input.route.routeKey}` };
    }),
    production: true,
    clock,
    defaultAction: "deliver",
    batch: { settleMs: 2_000, maxWaitMs: 10_000, maxEvents: 10 },
    ...extra,
  });
  const delivered = () => deliveries.map((d) => d.events.map((e) => e.sourceEventId));
  return { inbox, clock, deliveries, delivered };
}

// Deterministic fake: decides by the event's type.
const fakeTriage: Triage = async (event) => {
  if (event.type === "noise") return { action: "ignore", reason: "bot comment" };
  if (event.type === "page") return { action: "deliver", urgency: "high", reason: "customer down" };
  if (event.type === "boom") throw new Error("model unavailable");
  if (event.type === "garbled") return { action: "maybe" } as never;
  return { action: "deliver", reason: "worth a look" };
};

async function eventOf(inbox: ReturnType<typeof make>["inbox"], id: string): Promise<InboxEvent | undefined> {
  return (await inbox.inspect({})).events.find((e) => e.sourceEventId === id);
}

describe("triage", () => {
  it("records the reason for an ignored event and delivers nothing", async () => {
    const { inbox, clock, delivered } = make({ triage: fakeTriage });
    await inbox.ingest(incoming("a", { type: "noise", subject: "ENG-1" }), { source: "test" });
    await clock.advance(60_000, inbox);
    expect(delivered()).toEqual([]);
    expect(await eventOf(inbox, "a")).toMatchObject({ status: "ignored", reason: "triage:bot comment" });
  });

  it("delivers when triage throws or returns something it can't read", async () => {
    const { inbox, clock, delivered } = make({ triage: fakeTriage });
    await inbox.ingest(incoming("boom", { type: "boom", subject: "ENG-1" }), { source: "test" });
    await inbox.ingest(incoming("garbled", { type: "garbled", subject: "ENG-1" }), { source: "test" });
    await clock.advance(60_000, inbox);
    expect(delivered()).toEqual([["boom", "garbled"]]);
    for (const id of ["boom", "garbled"]) {
      expect(await eventOf(inbox, id)).toMatchObject({ status: "delivered", reason: "triage_unsure" });
    }
  });

  it("delivers when triage takes longer than its timeout, and aborts it", async () => {
    let aborted = false;
    let started: () => void = () => {};
    const called = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { inbox, clock, delivered } = make({
      triageTimeoutMs: 500,
      triage: (_event, { signal }) =>
        new Promise(() => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          started();
        }),
    });
    await inbox.ingest(incoming("slow", { subject: "ENG-1" }), { source: "test" });
    // The triage call stays open, so run the clock without waiting for the inbox to go idle.
    await called;
    await clock.advance(500);
    await clock.advance(60_000, inbox);
    expect(aborted).toBe(true);
    expect(delivered()).toEqual([["slow"]]);
    expect(await eventOf(inbox, "slow")).toMatchObject({ status: "delivered", reason: "triage_unsure" });
  });

  it("delivers at once when triage marks an event urgent", async () => {
    const { inbox, delivered } = make({ triage: fakeTriage });
    await inbox.ingest(incoming("p", { type: "page", subject: "ENG-2" }), { source: "test" });
    await inbox.process();
    await inbox.drain({ routeKey: "ENG-2" });
    expect(delivered()).toEqual([["p"]]);
    expect(await eventOf(inbox, "p")).toMatchObject({ urgency: "high", reason: "triage:customer down" });
  });

  it("keeps triage's changes to the event out of what is stored and delivered", async () => {
    const { inbox, clock, deliveries } = make({
      triage: async (event) => {
        (event.payload as { x: number }).x = 2;
        return { action: "deliver", reason: "ok" };
      },
    });
    await inbox.ingest(incoming("a", { payload: { x: 1 } }), { source: "test" });
    await clock.advance(60_000, inbox);
    expect(deliveries[0]?.events[0]?.payload).toEqual({ x: 1 });
    expect((await eventOf(inbox, "a"))?.payload).toEqual({ x: 1 });
  });
});

describe("spend guard", () => {
  it("holds everything over the route budget and delivers it as one batch when the hour opens", async () => {
    const { inbox, clock, delivered } = make({ spend: { turnsPerRoutePerHour: 1 } });
    await inbox.ingest(incoming("a", { subject: "ENG-1" }), { source: "test" });
    await clock.advance(2_000, inbox);
    for (const id of ["b", "c", "d"]) {
      await clock.advance(600_000, inbox);
      await inbox.ingest(incoming(id, { subject: "ENG-1" }), { source: "test" });
    }
    await clock.advance(30_000, inbox);
    expect(delivered()).toEqual([["a"]]);
    for (const id of ["b", "c", "d"]) {
      expect(await eventOf(inbox, id)).toMatchObject({ status: "pending", reason: "held:over_budget_route" });
    }
    await clock.advance(3_600_000, inbox);
    expect(delivered()).toEqual([["a"], ["b", "c", "d"]]);
  });

  it("counts the source budget across routes", async () => {
    const { inbox, clock, delivered } = make({ spend: { turnsPerSourcePerHour: 1 } });
    await inbox.ingest(incoming("a", { subject: "ENG-1" }), { source: "test" });
    await clock.advance(2_000, inbox);
    await inbox.ingest(incoming("b", { subject: "ENG-2" }), { source: "test" });
    await inbox.ingest(incoming("c", { subject: "ENG-3" }), { source: "test" });
    await clock.advance(30_000, inbox);
    expect(delivered()).toEqual([["a"]]);
    expect(await eventOf(inbox, "b")).toMatchObject({ status: "pending", reason: "held:over_budget_source" });
    await clock.advance(3_600_000, inbox);
    expect(delivered()).toHaveLength(2);
    await clock.advance(3_600_000, inbox);
    expect(delivered().slice(1).flat().sort()).toEqual(["b", "c"]);
  });

  it("lets urgent events past the budget and still holds the rest", async () => {
    const { inbox, clock, delivered } = make({ spend: { turnsPerRoutePerHour: 1 }, triage: fakeTriage });
    await inbox.ingest(incoming("a", { subject: "ENG-1" }), { source: "test" });
    await clock.advance(2_000, inbox);
    await inbox.ingest(incoming("q", { subject: "ENG-1" }), { source: "test" });
    await inbox.ingest(incoming("p", { type: "page", subject: "ENG-1" }), { source: "test" });
    await clock.advance(2_000, inbox);
    expect(delivered()).toEqual([["a"], ["p"]]);
    expect(await eventOf(inbox, "q")).toMatchObject({
      status: "pending",
      reason: "triage:worth a look; held:over_budget_route",
    });
    await clock.advance(3_600_000, inbox);
    expect(delivered()).toEqual([["a"], ["p"], ["q"]]);
  });

  it("spends a source's last turn once when two routes are due at the same moment", async () => {
    const { inbox, clock, delivered } = make({ spend: { turnsPerSourcePerHour: 1 } });
    await inbox.ingest(incoming("b", { subject: "ENG-2" }), { source: "test" });
    await inbox.ingest(incoming("c", { subject: "ENG-3" }), { source: "test" });
    await inbox.idle();
    // Fire both settle timers together, as a real clock would, before either drain finishes.
    await clock.advance(5_000);
    await inbox.idle();
    expect(delivered()).toHaveLength(1);
  });
});

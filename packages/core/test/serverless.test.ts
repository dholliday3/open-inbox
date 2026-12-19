import { describe, expect, it } from "vitest";
import { request, testPack } from "../../../testing/conformance/src/helpers.js";
import {
  callbackRuntime,
  type DeliveryInput,
  type InboxOptions,
  memoryStorage,
  openInbox,
  type Storage,
} from "../src/index.js";

/**
 * A host like Vercel: the function lives until the response and every `waitUntil` promise settle, then
 * freezes, so a timer still armed never fires. `close` stands in for the freeze: it cancels the timers.
 */
function host(extra: Partial<InboxOptions> = {}, storage: Storage = memoryStorage()) {
  const deliveries: DeliveryInput[] = [];
  const inbox = openInbox({
    storage,
    sources: [testPack()],
    runtime: callbackRuntime(async (input) => {
      deliveries.push(input);
      return { sessionId: "s1" };
    }),
    production: true,
    defaultAction: "deliver",
    batch: { settleMs: 50, maxWaitMs: 400, maxEvents: 10 },
    ...extra,
  });
  const invoke = async (events: Array<Record<string, unknown>>) => {
    const background: Array<Promise<unknown>> = [];
    const response = await inbox.handle(request(events), {
      source: "test",
      waitUntil: (p) => background.push(p),
    });
    expect(response.status).toBe(200);
    await Promise.all(background);
  };
  const delivered = () => deliveries.flatMap((d) => d.events.map((e) => e.sourceEventId)).sort();
  return { inbox, invoke, delivered };
}

describe("serverless", () => {
  it("without serverless, a batch still settling when the function freezes isn't delivered", async () => {
    const { inbox, invoke, delivered } = host();
    await invoke([{ id: "a", subject: "ENG-1" }]);
    await inbox.close();
    expect(delivered()).toEqual([]);
  });

  it("holds the settle window inside waitUntil and delivers before the function freezes", async () => {
    const { inbox, invoke, delivered } = host({ serverless: true });
    await invoke([{ id: "a", subject: "ENG-1" }]);
    await inbox.close();
    expect(delivered()).toEqual(["a"]);
  });

  it("delivers a burst across concurrent invocations once, in one batch", async () => {
    const { inbox, invoke, delivered } = host({ serverless: true });
    await Promise.all(
      ["a", "b", "c", "d"].map(async (id, i) => {
        await new Promise((r) => setTimeout(r, i * 10));
        await invoke([{ id, subject: "ENG-1" }]);
      }),
    );
    await inbox.close();
    expect(delivered()).toEqual(["a", "b", "c", "d"]);
  });

  it("delivers events that arrive while another invocation holds the route", async () => {
    const storage = memoryStorage();
    let release: () => void = () => {};
    let entered: () => void = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const deliveries: string[][] = [];
    const inbox = openInbox({
      storage,
      sources: [testPack()],
      production: true,
      defaultAction: "deliver",
      serverless: true,
      batch: { settleMs: 50, maxWaitMs: 2_000, maxEvents: 10 },
      runtime: callbackRuntime(async ({ events }) => {
        deliveries.push(events.map((e) => e.sourceEventId));
        if (deliveries.length === 1) {
          entered();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return { sessionId: "s1" };
      }),
    });
    const first: Array<Promise<unknown>> = [];
    await inbox.handle(request([{ id: "a", subject: "ENG-1" }]), {
      source: "test",
      waitUntil: (p) => first.push(p),
    });
    await inside;
    const second: Array<Promise<unknown>> = [];
    await inbox.handle(request([{ id: "b", subject: "ENG-1" }]), {
      source: "test",
      waitUntil: (p) => second.push(p),
    });
    setTimeout(() => release(), 150);
    await Promise.all([...first, ...second]);
    await inbox.close();
    expect(deliveries).toEqual([["a"], ["b"]]);
  });

  it("leaves a route held past the wait limit to the sweep, without waiting for it", async () => {
    const { inbox, invoke, delivered } = host({
      serverless: true,
      spend: { turnsPerRoutePerHour: 1 },
    });
    await invoke([{ id: "a", subject: "ENG-1" }]);
    const started = Date.now();
    await invoke([{ id: "b", subject: "ENG-1" }]);
    expect(Date.now() - started).toBeLessThan(1_000);
    await inbox.close();
    expect(delivered()).toEqual(["a"]);
  });

  it("refuses a serverless flag that isn't a boolean", () => {
    expect(() => host({ serverless: "yes" as never })).toThrow(/serverless/);
  });
});

describe("serverless edge cases", () => {
  it("doesn't spin on a busy route when settleMs is 0", async () => {
    const storage = memoryStorage();
    let attempts = 0;
    const lock = storage.withRouteLock.bind(storage);
    storage.withRouteLock = async (t, k, fn) => {
      attempts += 1;
      return attempts <= 3 ? { acquired: false } : lock(t, k, fn);
    };
    const { inbox, invoke, delivered } = host(
      { serverless: true, batch: { settleMs: 0, maxWaitMs: 1_000, maxEvents: 10 } },
      storage,
    );
    const started = Date.now();
    await invoke([{ id: "a", subject: "ENG-1" }]);
    await inbox.close();
    expect(delivered()).toEqual(["a"]);
    expect(attempts).toBe(4);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });
});

import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import {
  callbackRuntime,
  type DeliveryInput,
  type DrainResult,
  type Storage,
} from "@dholliday3/open-inbox-core";
import { describe, expect, it } from "vitest";
import { incoming, ManualClock, request } from "../../../testing/conformance/src/index.js";
import { postgres } from "../src/index.js";
import { databaseUrl, freshSchema, pool } from "./helpers.js";
import { make } from "./make.js";

const ROUTE = "ENG-1";

const sourceIds = (deliveries: DeliveryInput[]) =>
  deliveries.map((d) => d.events.map((e) => e.sourceEventId));

async function storageOnFreshSchema(): Promise<{ schema: string; storage: Storage }> {
  const db = pool();
  const schema = await freshSchema(db);
  return { schema, storage: postgres(db, { schema }) };
}

describe.skipIf(!databaseUrl)("postgres engine", () => {
  it("delivers a duplicate webhook once", async () => {
    const { storage } = await storageOnFreshSchema();
    const clock = new ManualClock();
    const { inbox, deliveries } = make(storage, clock);
    await inbox.handle(request([{ id: "evt-1", subject: ROUTE }]), { source: "test" });
    await inbox.handle(request([{ id: "evt-1", subject: ROUTE }]), { source: "test" });
    await clock.advance(2_000, inbox);
    await clock.advance(60_000, inbox);
    expect(sourceIds(deliveries)).toEqual([["evt-1"]]);
    const { events } = await inbox.inspect();
    expect(events).toMatchObject([{ status: "delivered", duplicates: 1 }]);
    await inbox.close();
  });

  it("delivers a burst of five events on one route as one batch", async () => {
    const { storage } = await storageOnFreshSchema();
    const clock = new ManualClock();
    const { inbox, deliveries } = make(storage, clock);
    for (const id of ["e1", "e2", "e3", "e4", "e5"]) {
      await inbox.handle(request([{ id, subject: ROUTE }]), { source: "test" });
      await clock.advance(300, inbox);
    }
    await clock.advance(2_000, inbox);
    expect(sourceIds(deliveries)).toEqual([["e1", "e2", "e3", "e4", "e5"]]);
    expect((await inbox.inspect({ routeKey: ROUTE })).batches).toHaveLength(1);
    await inbox.close();
  });

  it("loses no event when a drain process is killed mid-delivery, and delivers it once with the same batch id", async () => {
    const { schema, storage } = await storageOnFreshSchema();
    const clock = new ManualClock();
    const { inbox: first } = make(storage, clock, { autoDrain: false });
    await first.ingest(incoming("evt-1", { subject: ROUTE, urgency: "high" }), { source: "test" });
    await first.process();

    const child = spawn(
      process.execPath,
      [
        "--conditions=open-inbox-source",
        fileURLToPath(new URL("./drain-child.ts", import.meta.url)),
        databaseUrl as string,
        schema,
        ROUTE,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const batchId = await new Promise<string>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
        const match = /delivering (\S+)\n/.exec(out);
        if (match?.[1]) resolve(match[1]);
      });
      child.on("exit", (code) =>
        reject(new Error(`drain process exited (${code}) before delivering: ${stderr}`)),
      );
    });

    expect(await storage.withRouteLock("default", ROUTE, async () => "stolen")).toEqual({ acquired: false });
    expect((await first.inspect()).events).toMatchObject([{ status: "delivering", batchId }]);
    child.kill("SIGKILL");
    await once(child, "exit");

    // The dead process's lease runs out (the child uses a 500 ms lease).
    for (let i = 0; i < 100; i += 1) {
      if ((await storage.withRouteLock("default", ROUTE, async () => true)).acquired) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const { inbox: restarted, deliveries } = make(postgres(pool(), { schema }), clock);
    await restarted.sweep();
    await restarted.sweep();
    expect(deliveries.map((d) => [d.batch.id, d.events.map((e) => e.sourceEventId)])).toEqual([
      [batchId, ["evt-1"]],
    ]);
    const { events, batches } = await restarted.inspect({ routeKey: ROUTE });
    expect(events).toMatchObject([{ status: "delivered", batchId }]);
    expect(batches).toMatchObject([{ id: batchId, status: "delivered", attempts: 2 }]);
    await restarted.close();
  });

  it("never lets two drains on separate connections hold the same route key at once", async () => {
    const { schema } = await storageOnFreshSchema();
    const clock = new ManualClock();
    let inFlight = 0;
    let maxInFlight = 0;
    const delivered: string[] = [];
    const runtime = callbackRuntime(async ({ events }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 30));
      delivered.push(...events.map((e) => e.sourceEventId));
      inFlight -= 1;
    });
    const a = make(postgres(pool(), { schema }), clock, { autoDrain: false, runtime }).inbox;
    const b = make(postgres(pool(), { schema }), clock, { autoDrain: false, runtime }).inbox;
    const results: DrainResult[] = [];
    const sent: string[] = [];
    for (let round = 0; round < 5; round += 1) {
      sent.push(`evt-${round}`);
      await a.ingest(incoming(`evt-${round}`, { subject: ROUTE, urgency: "high" }), { source: "test" });
      await a.process();
      results.push(...(await Promise.all([a.drain({ routeKey: ROUTE }), b.drain({ routeKey: ROUTE })])));
    }
    expect(maxInFlight).toBe(1);
    expect(delivered.sort()).toEqual(sent);
    expect(results.some((r) => r.status === "busy")).toBe(true);
  });

  it("picks up a lost wake at the next sweep", async () => {
    const { schema, storage } = await storageOnFreshSchema();
    const clock = new ManualClock();
    // Acknowledged, then the process died: one event never classified, one pending with no timer.
    const { inbox: dead } = make(storage, clock, { autoDrain: false });
    await dead.handle(request([{ id: "evt-1", subject: ROUTE }]), { source: "test" });
    await dead.ingest(incoming("evt-2", { subject: ROUTE }), { source: "test" });
    const second = (await dead.inspect()).events.filter((e) => e.sourceEventId === "evt-2");
    await dead.process({ ids: second.map((e) => e.id) });
    expect((await dead.inspect()).events.map((e) => e.status)).toEqual(["received", "pending"]);
    await clock.advance(2_000);

    const { inbox: sweeper, deliveries } = make(postgres(pool(), { schema }), clock, { autoDrain: false });
    const result = await sweeper.sweep();
    expect(result).toMatchObject({ classified: 1, routes: [{ routeKey: ROUTE, result: { delivered: 1 } }] });
    expect(sourceIds(deliveries)).toEqual([["evt-1", "evt-2"]]);
  });
});

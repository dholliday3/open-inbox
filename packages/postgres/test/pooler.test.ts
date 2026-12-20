import { callbackRuntime, type DeliveryInput, openInbox, type Storage } from "@dholliday3/open-inbox-core";
import { describe, expect, it } from "vitest";
import { request, testPack } from "../../../testing/conformance/src/helpers.js";
import { storageConformance } from "../../../testing/conformance/src/index.js";
import { postgres } from "../src/index.js";
import { databaseUrl, freshSchema, pool, poolerUrl } from "./helpers.js";

// Neon's -pooler URL, Supabase on 6543 and PgBouncer all pool by transaction: a session lock or setting
// doesn't survive between statements. These run the storage and real drains through such a pooler.
describe.skipIf(!databaseUrl || !poolerUrl)("postgres behind a transaction-mode pooler", () => {
  const direct = databaseUrl ? pool(2) : undefined;
  const schemaOf = new WeakMap<Storage, string>();
  storageConformance(
    "postgres via pooler",
    async () => {
      const schema = await freshSchema(direct as NonNullable<typeof direct>);
      const storage = postgres(pool(3, poolerUrl), { schema });
      schemaOf.set(storage, schema);
      return storage;
    },
    { reopen: (s) => postgres(pool(3, poolerUrl), { schema: schemaOf.get(s) as string }) },
  );

  it("delivers every event exactly once and one drain per route at a time, across instances", async () => {
    const schema = await freshSchema(direct as NonNullable<typeof direct>);
    const delivered: string[] = [];
    let inFlight = 0;
    let overlap = 0;
    const instance = () =>
      openInbox({
        storage: postgres(pool(2, poolerUrl), { schema }),
        sources: [testPack()],
        production: true,
        serverless: true,
        defaultAction: "deliver",
        batch: { settleMs: 30, maxWaitMs: 2_000, maxEvents: 5 },
        runtime: callbackRuntime(async ({ events }: DeliveryInput) => {
          inFlight += 1;
          if (inFlight > 1) overlap += 1;
          await new Promise((r) => setTimeout(r, 20));
          delivered.push(...events.map((e) => e.sourceEventId));
          inFlight -= 1;
          return { sessionId: "s1" };
        }),
      });
    const instances = [instance(), instance(), instance()];
    const ids = Array.from({ length: 30 }, (_, i) => `e${i}`);
    await Promise.all(
      ids.map(async (id, i) => {
        await new Promise((r) => setTimeout(r, i * 7));
        const inbox = instances[i % instances.length] as (typeof instances)[number];
        const background: Array<Promise<unknown>> = [];
        await inbox.handle(request([{ id, subject: "ENG-1" }]), {
          source: "test",
          waitUntil: (p) => background.push(p),
        });
        await Promise.all(background);
      }),
    );
    for (const inbox of instances) await inbox.sweep();
    for (const inbox of instances) await inbox.close();
    expect([...delivered].sort()).toEqual([...ids].sort());
    expect(overlap).toBe(0);
  });
});

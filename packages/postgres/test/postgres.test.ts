import { callbackRuntime, OpenInboxError } from "@dholliday3/open-inbox-core";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { incoming, ManualClock } from "../../../testing/conformance/src/index.js";
import { migrate, migrations, postgres } from "../src/index.js";
import { databaseUrl, freshSchema, pool, schemaName } from "./helpers.js";
import { make } from "./make.js";

describe("postgres options", () => {
  it.each(['open_inbox"; drop table x; --', "Open-Inbox", "public", "pg_catalog", ""])(
    "refuses the schema name %j before it reaches SQL",
    async (schema) => {
      const unused = new pg.Pool();
      expect(() => postgres(unused, { schema })).toThrow(OpenInboxError);
      await expect(migrate(unused, { schema })).rejects.toThrow(OpenInboxError);
      await unused.end();
    },
  );
});

describe.skipIf(!databaseUrl)("postgres", () => {
  it("migrates once, however many processes run it", async () => {
    const schema = schemaName();
    const runs = await Promise.all([1, 2, 3, 4, 5].map(() => migrate(pool(1), { schema })));
    expect(runs.flat()).toEqual(migrations.map((m) => m.version));
    expect(await migrate(pool(1), { schema })).toEqual([]);
  });

  it("refuses a schema newer than it knows, unless told a rolled-back deploy may run on it", async () => {
    const db = pool(1);
    const schema = await freshSchema(db);
    await db.query(
      `insert into "${schema}".schema_migrations (version, name) values (999, 'from the future')`,
    );
    await expect(migrate(db, { schema })).rejects.toThrow(/newer than this open-inbox knows/);
    expect(await migrate(db, { schema, allowNewer: true })).toEqual([]);
  });

  it("drains on a pool of one connection: a route lock holds no connection", async () => {
    const db = pool();
    const schema = await freshSchema(db);
    const { inbox, deliveries } = make(postgres(pool(1), { schema }), new ManualClock(), {
      autoDrain: false,
    });
    await inbox.ingest(incoming("evt-1", { subject: "ENG-1", urgency: "high" }), { source: "test" });
    await inbox.process();
    expect(await inbox.drain({ routeKey: "ENG-1" })).toEqual({ status: "idle", delivered: 1 });
    expect(deliveries).toHaveLength(1);
  });

  it("records webhooks while every route lock is busy delivering", async () => {
    const db = pool(3);
    const schema = await freshSchema(db);
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { inbox } = make(postgres(db, { schema }), new ManualClock(), {
      autoDrain: false,
      runtime: callbackRuntime(() => blocked),
    });
    for (const id of ["a", "b", "c"]) {
      await inbox.ingest(incoming(id, { subject: id, urgency: "high" }), { source: "test" });
    }
    await inbox.process();
    const drains = ["a", "b", "c"].map((routeKey) => inbox.drain({ routeKey }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const recorded = await Promise.race([
      inbox.ingest(incoming("d"), { source: "test" }).then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 1_000)),
    ]);
    release();
    expect(recorded).toBe(true);
    expect((await Promise.all(drains)).map((r) => r.status)).toEqual(["idle", "idle", "idle"]);
  });

  it("stores text Postgres would refuse, with the bad characters replaced", async () => {
    const db = pool();
    const schema = await freshSchema(db);
    const { inbox } = make(postgres(db, { schema }), new ManualClock(), { autoDrain: false });
    const payload = { "k\u0000": "a\u0000b", emoji: "cut \ud83d" };
    await inbox.ingest(incoming("a", { payload }), { source: "test" });
    expect((await inbox.inspect()).events[0]?.payload).toEqual({
      "k\ufffd": "a\ufffdb",
      emoji: "cut \ufffd",
    });
  });
});

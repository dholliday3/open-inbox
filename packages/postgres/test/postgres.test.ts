import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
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

  it("starts under a role that can't create schemas, once the schema exists", async () => {
    const db = pool(1);
    const schema = await freshSchema(db);
    const role = `${schema}_app`;
    await db.query(`create role "${role}" login password 'app'`);
    try {
      await db.query(`grant usage on schema "${schema}" to "${role}"`);
      await db.query(`grant select on all tables in schema "${schema}" to "${role}"`);
      const url = new URL(databaseUrl as string);
      url.username = role;
      url.password = "app";
      expect(await migrate(pool(1, url.toString()), { schema })).toEqual([]);
      await expect(migrate(pool(1, url.toString()), { schema: schemaName() })).rejects.toThrow(
        /doesn't exist and this role can't create it/,
      );
    } finally {
      await db.query(`drop owned by "${role}"`);
      await db.query(`drop role "${role}"`);
    }
  });

  it.each(["migrate", "createBatch", "withSpendLock", "mergeDigest"])(
    "keeps the process alive when Postgres drops the connection during %s",
    async (operation) => {
      const db = pool(2);
      const schema = await freshSchema(db);
      const locker = await db.connect();
      await locker.query("begin");
      await locker.query(
        `lock table ${["schema_migrations", "batches", "events", "outbox"].map((t) => `"${schema}".${t}`).join(", ")}`,
      );
      const child = spawn(process.execPath, [
        "--conditions=open-inbox-source",
        fileURLToPath(new URL("./lost-connection-child.ts", import.meta.url)),
        databaseUrl as string,
        schema,
        operation,
      ]);
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => (out += String(chunk)));
      child.stderr.on("data", (chunk) => (err += String(chunk)));
      const exited = once(child, "exit");
      let cut = 0;
      for (let i = 0; i < 200 && cut === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        const { rowCount } = await db.query(
          "select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1 and wait_event_type = 'Lock'",
          [`${schema}-${operation}`],
        );
        cut = rowCount ?? 0;
      }
      await locker.query("rollback");
      locker.release();
      const [code] = await exited;
      expect({ cut, code, out, err }).toEqual({ cut: 1, code: 0, out: "rejected, then 1", err: "" });
    },
  );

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

  it("records a delivery error that holds a NUL, so its route is retried", async () => {
    const db = pool();
    const schema = await freshSchema(db);
    const { inbox } = make(postgres(db, { schema }), new ManualClock(), {
      autoDrain: false,
      runtime: callbackRuntime(async () => {
        throw new Error("bad\u0000byte");
      }),
    });
    await inbox.ingest(incoming("a", { urgency: "high" }), { source: "test" });
    await inbox.sweep();
    expect((await inbox.inspect()).batches).toMatchObject([
      { status: "failed", error: "Error: bad\ufffdbyte" },
    ]);
  });

  it("delivers on a route key too long for a Postgres index, under a shortened key", async () => {
    const db = pool();
    const schema = await freshSchema(db);
    const { inbox, deliveries } = make(postgres(db, { schema }), new ManualClock(), {
      autoDrain: false,
      triage: async () => ({ action: "deliver", urgency: "high", reason: "a\u0000b" }),
    });
    // Random, so Postgres can't compress it under the limit.
    const routeKey = randomBytes(4_000).toString("base64");
    await inbox.ingest(incoming("a", { routeKey }), { source: "test" });
    await inbox.ingest(incoming("b", { routeKey }), { source: "test" });
    await inbox.sweep();
    expect(deliveries.map((d) => d.events.map((e) => e.sourceEventId))).toEqual([["a", "b"]]);
    const found = await inbox.inspect({ routeKey });
    expect(found.events).toMatchObject([
      { status: "delivered", reason: "triage:a\ufffdb" },
      { status: "delivered" },
    ]);
    expect(found.route?.routeKey).toMatch(/:sha256:[0-9a-f]{64}$/);
  });

  it("still delivers what an earlier version left pending under a long route key", async () => {
    const db = pool();
    const schema = await freshSchema(db);
    const { inbox, deliveries } = make(postgres(db, { schema }), new ManualClock(), { autoDrain: false });
    await inbox.ingest(incoming("a", { urgency: "high" }), { source: "test" });
    await inbox.process();
    const routeKey = randomBytes(1_000).toString("base64");
    await db.query(`update "${schema}".events set route_key = $1`, [routeKey]);
    await inbox.sweep();
    expect(deliveries.map((d) => d.route.routeKey)).toEqual([routeKey]);
    expect((await inbox.inspect()).events[0]?.status).toBe("delivered");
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

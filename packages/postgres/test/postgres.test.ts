import { OpenInboxError } from "@open-inbox/core";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { incoming, ManualClock } from "../../../testing/conformance/src/index.js";
import { migrate, postgres } from "../src/index.js";
import { databaseUrl, freshSchema, pool } from "./helpers.js";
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
    const db = pool();
    const schema = await freshSchema(db);
    expect(await Promise.all([migrate(db, { schema }), migrate(pool(), { schema })])).toEqual([[], []]);
  });

  it("runs a whole drain on one connection, so the route lock can't starve the pool", async () => {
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
});

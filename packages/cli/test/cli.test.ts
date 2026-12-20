import { randomUUID } from "node:crypto";
import { callbackRuntime, type DeliveryInput, type Inbox, openInbox } from "@dholliday3/open-inbox-core";
import { fakeLinear } from "@dholliday3/open-inbox-fakes";
import { postgres } from "@dholliday3/open-inbox-postgres";
import { linear } from "@dholliday3/open-inbox-sources";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main } from "../src/index.ts";

const databaseUrl = process.env.OPEN_INBOX_TEST_DATABASE_URL;
const SECRET = "lin_wh_cli_test_secret";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) }, out, err };
}

describe("open-inbox CLI arguments", () => {
  it.each([
    [["inspect"], {}, "Pass --url or set DATABASE_URL"],
    [["inspect", "--status", "sent"], { DATABASE_URL: "postgres://x" }, 'Unknown status "sent"'],
    [["inspect", "--status", "toString"], { DATABASE_URL: "postgres://x" }, 'Unknown status "toString"'],
    [["inspect", "--limit", "0"], { DATABASE_URL: "postgres://x" }, "--limit must be"],
    [["replay"], { DATABASE_URL: "postgres://x" }, "Name the events to replay"],
    [["replay", "--evnt", "a"], { DATABASE_URL: "postgres://x" }, "Unknown option '--evnt'"],
    [["purge"], {}, 'Unknown command "purge"'],
    [["rules"], {}, "Use rules list, rules set or rules remove"],
    [["rules", "set", "{nope"], { DATABASE_URL: "postgres://x" }, "isn't valid JSON"],
    [
      ["rules", "set", '{"name":"x","match":{},"then":"wake","position":0}'],
      { DATABASE_URL: "postgres://x" },
      "rule.then",
    ],
    [["rules", "remove"], { DATABASE_URL: "postgres://x" }, "Name the rule to remove"],
  ])("%j refuses before touching the database", async (argv, env, message) => {
    const { io, err } = capture();
    expect(await main(argv, io, env)).toBe(2);
    expect(err.join("\n")).toContain(message);
  });
});

describe.skipIf(!databaseUrl)("open-inbox CLI on Postgres", () => {
  const schema = `oi_cli_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const env = { DATABASE_URL: databaseUrl };
  const lin = fakeLinear(SECRET);
  const deliveries: DeliveryInput[] = [];
  let offsetMs = 0;
  let pool: pg.Pool;
  let inbox: Inbox;

  const send = (tenant: string, comment: string) => {
    const signed = lin.commentCreated({ id: comment }, { at: new Date(Date.now() + offsetMs) });
    const headers = new Headers(signed.headers);
    headers.set("x-tenant", tenant);
    return inbox.handle(new Request(signed, { headers }), { source: "linear" });
  };
  const settle = async () => {
    offsetMs += 120_000;
    await inbox.sweep();
    offsetMs += 120_000;
    await inbox.sweep();
  };
  const ids = async (tenant: string) =>
    (await postgres(pool, { schema }).listEvents({ tenant, limit: 100 })).map((e) => e.id).sort();

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 6 });
    const { out } = capture();
    expect(await main(["migrate", "--schema", schema], capture().io, env)).toBe(0);
    expect(await main(["migrate", "--schema", schema], { out: (l) => out.push(l), err: () => {} }, env)).toBe(
      0,
    );
    expect(out).toEqual([`Schema ${schema} is up to date.`]);
    inbox = openInbox({
      storage: postgres(pool, { schema }),
      sources: [linear({ secret: SECRET })],
      production: true,
      defaultAction: "deliver",
      autoDrain: false,
      tenancy: { from: (req) => req.headers.get("x-tenant") ?? undefined },
      clock: {
        now: () => new Date(Date.now() + offsetMs),
        setTimer: (fn, ms) => {
          const t = setTimeout(fn, ms);
          return () => clearTimeout(t);
        },
      },
      runtime: callbackRuntime(async (input) => {
        deliveries.push(input);
        return { sessionId: `s-${input.route.routeKey}` };
      }),
    });
    for (const [tenant, comment] of [
      ["acme", "c-1"],
      ["acme", "c-2"],
      ["globex", "c-3"],
    ] as const) {
      expect((await send(tenant, comment)).status).toBe(200);
    }
    await settle();
    expect(deliveries.flatMap((d) => d.events)).toHaveLength(3);
  });

  afterAll(async () => {
    await inbox?.close();
    await pool?.query(`drop schema if exists "${schema}" cascade`);
    await pool?.end();
  });

  it("migrate creates the tables in a new schema and names what it applied", async () => {
    const fresh = `${schema}_m`;
    const { io, out } = capture();
    try {
      expect(await main(["migrate", "--schema", fresh, "--url", databaseUrl as string], io, {})).toBe(0);
      expect(out[0]).toMatch(new RegExp(`^Applied migrations? [0-9, ]+ to schema ${fresh}\\.$`));
    } finally {
      await pool.query(`drop schema if exists "${fresh}" cascade`);
    }
  });

  it("migrate refuses a schema name that isn't safe, with the reason", async () => {
    const { io, err } = capture();
    expect(await main(["migrate", "--schema", 'x"; drop table y; --'], io, env)).toBe(1);
    expect(err.join("\n")).toMatch(/schema/i);
  });

  it("inspect on a schema without tables says to migrate", async () => {
    const { io, err } = capture();
    expect(await main(["inspect", "--schema", `${schema}_none`], io, env)).toBe(1);
    expect(err.join("\n")).toContain("Run `open-inbox migrate`");
  });

  it("inspect shows one tenant's events and batches, without payloads unless asked", async () => {
    const { io, out } = capture();
    expect(await main(["inspect", "--schema", schema, "--tenant", "acme"], io, env)).toBe(0);
    const found = JSON.parse(out.join("\n"));
    expect(found.events.map((e: { id: string }) => e.id).sort()).toEqual(await ids("acme"));
    expect(found.events).toHaveLength(2);
    expect(
      found.events.every((e: { tenant: string; payload?: unknown }) => e.tenant === "acme" && !e.payload),
    ).toBe(true);
    expect(found.batches.length).toBeGreaterThan(0);
    expect(found.batches.every((b: { tenant: string }) => b.tenant === "acme")).toBe(true);

    const withPayload = capture();
    expect(
      await main(["inspect", "--schema", schema, "--tenant", "acme", "--payload"], withPayload.io, env),
    ).toBe(0);
    expect(JSON.parse(withPayload.out.join("\n")).events[0].payload).toBeTypeOf("object");

    const none = capture();
    expect(
      await main(["inspect", "--schema", schema, "--tenant", "acme", "--status", "dead"], none.io, env),
    ).toBe(0);
    expect(JSON.parse(none.out.join("\n")).events).toEqual([]);
  });

  it("replay sends a finished event through rules and delivery again, in a new batch", async () => {
    const [id] = await ids("acme");
    const firstBatch = deliveries.find((d) => d.events.some((e) => e.id === id))?.batch.id;
    const before = deliveries.length;
    const { io, out } = capture();
    expect(
      await main(["replay", "--schema", schema, "--tenant", "acme", "--event", id as string], io, env),
    ).toBe(0);
    expect(out[0]).toBe("Replayed 1 of 1 event. The next sweep runs rules and delivery for them again.");
    await settle();
    const again = deliveries.slice(before).filter((d) => d.events.some((e) => e.id === id));
    expect(again).toHaveLength(1);
    expect(again[0]?.batch.id).not.toBe(firstBatch);
    expect(again[0]?.batch.tenant).toBe("acme");
  });

  it("replay can't reach another tenant's event", async () => {
    const [other] = await ids("globex");
    const before = deliveries.length;
    const { io, out, err } = capture();
    expect(
      await main(["replay", "--schema", schema, "--tenant", "acme", "--event", other as string], io, env),
    ).toBe(1);
    expect(out[0]).toContain("Replayed 0 of 1");
    expect(err).toEqual([`${other}: not found in tenant acme.`]);
    await settle();
    expect(deliveries.length).toBe(before);
    const { events } = await inbox.inspect({ tenant: "globex", eventIds: [other as string] });
    expect(events[0]?.status).toBe("delivered");
  });

  it("replay leaves an event that hasn't finished alone and says why", async () => {
    expect((await send("acme", "c-4")).status).toBe(200);
    const fresh = (
      await postgres(pool, { schema }).listEvents({ tenant: "acme", status: ["received"], limit: 10 })
    )[0];
    expect(fresh).toBeDefined();
    const { io, err } = capture();
    expect(
      await main(["replay", "--schema", schema, "--tenant", "acme", "--event", fresh?.id as string], io, env),
    ).toBe(1);
    expect(err).toEqual([`${fresh?.id}: still received, so it wasn't replayed; it finishes on its own.`]);
    await settle();
  });
});

describe.skipIf(!databaseUrl)("open-inbox rules on Postgres", () => {
  it("sets, lists and removes a stored rule", async () => {
    const schema = `oi_cli_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const env = { DATABASE_URL: databaseUrl };
    const { io, out, err } = capture();
    expect(await main(["migrate", "--schema", schema], io, env)).toBe(0);
    const rule = {
      name: "mentions",
      position: 0,
      match: { "payload.data.body": "*@agent*" },
      then: "deliver",
    };
    expect(await main(["rules", "set", "--schema", schema, JSON.stringify(rule)], io, env)).toBe(0);
    expect(await main(["rules", "list", "--schema", schema], io, env)).toBe(0);
    expect(JSON.parse(out.at(-1) as string)).toEqual([rule]);
    expect(await main(["rules", "remove", "--schema", schema, "--name", "mentions"], io, env)).toBe(0);
    expect(await main(["rules", "remove", "--schema", schema, "--name", "mentions"], io, env)).toBe(1);
    expect(err.at(-1)).toContain("No stored rule named mentions");
    const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    await admin.query(`drop schema "${schema}" cascade`);
    await admin.end();
  });
});

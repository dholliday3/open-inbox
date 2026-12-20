import { createHmac, randomUUID } from "node:crypto";
import { callbackRuntime, DEFAULTS, type DeliveryInput, openInbox } from "@dholliday3/open-inbox-core";
import { migrate, postgres } from "@dholliday3/open-inbox-postgres";
import { linear } from "@dholliday3/open-inbox-sources/linear";
import pg from "pg";
import { type Spread, spread } from "./stats.js";

export interface LoadOptions {
  /** A Postgres the run may create and drop a schema in. */
  connectionString: string;
  /** Webhooks per second, sent open-loop: a slow inbox doesn't slow the sender. */
  rate: number;
  seconds: number;
  /** Linear issues the events spread over; each is one route. */
  routes: number;
  batch?: { settleMs: number; maxWaitMs: number; maxEvents: number };
  /** How long the fake agent takes per turn. Default 0. */
  runtimeMs?: number;
  /** Pool size for the inbox. Default 10, pg's default. */
  poolSize?: number;
}

export interface LoadResult {
  rate: number;
  sent: number;
  accepted: number;
  refused: number;
  /** Accepted webhooks per second over the sending window. */
  ingestPerSec: number;
  /** How long `handle` took to answer. */
  handleMs: Spread;
  delivered: number;
  /** Events delivered more than once. Must be 0. */
  deliveredTwice: number;
  /** Accepted events never delivered before the run gave up. Must be 0. */
  lost: number;
  /** Delivered events per second over the whole run, from the first webhook to the last delivery, batching waits included. */
  drainPerSec: number;
  /** How long after its batch was due (settle, max wait or a full batch, timed from `receivedAt`) each event reached the agent. */
  lagMs: Spread;
  /** Batches delivered more than 10 ms before they were due: a batching bug. Must be 0. */
  earlyBatches: number;
  batches: number;
  eventsPerBatch: Spread;
  /** Inserts, updates and deletes on open-inbox's tables per 1,000 events. */
  rowWritesPer1k: number;
  /** Dead tuples left on open-inbox's tables per 1,000 events. An undercount if `autovacuums` is above 0. */
  deadTuplesPer1k: number;
  /** Autovacuum runs on open-inbox's tables during the step. */
  autovacuums: number;
  /** WAL written per 1,000 events (the whole server's, so run on a quiet database). */
  walBytesPer1k: number;
}

const SECRET = "bench-linear-secret";

/** Runs one load step on a fresh schema and drops it afterwards. */
export async function runLoad(options: LoadOptions): Promise<LoadResult> {
  const batch = options.batch ?? {
    settleMs: DEFAULTS.settleMs,
    maxWaitMs: DEFAULTS.maxWaitMs,
    maxEvents: DEFAULTS.maxEvents,
  };
  const schema = `oi_bench_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const admin = new pg.Pool({ connectionString: options.connectionString, max: 1 });
  const pool = new pg.Pool({ connectionString: options.connectionString, max: options.poolSize ?? 10 });
  try {
    await migrate(pool, { schema });
    const walBefore = await lsn(admin);
    const statsBefore = await tableStats(admin, schema);

    const deliveries = new Map<string, number>();
    const lags: number[] = [];
    const sizes: number[] = [];
    let lastDelivery = 0;
    let earlyBatches = 0;
    const record = (input: DeliveryInput) => {
      const now = Date.now();
      lastDelivery = now;
      sizes.push(input.events.length);
      const times = input.events.map((e) => e.receivedAt.getTime());
      const last = Math.max(...times);
      const due =
        input.events.length >= batch.maxEvents
          ? last
          : Math.min(last + batch.settleMs, Math.min(...times) + batch.maxWaitMs);
      if (now < due - 10) earlyBatches++;
      for (const e of input.events) {
        deliveries.set(e.sourceEventId, (deliveries.get(e.sourceEventId) ?? 0) + 1);
        lags.push(now - due);
      }
    };

    const inbox = openInbox({
      storage: postgres(pool, { schema }),
      sources: [linear({ secret: SECRET })],
      production: true,
      defaultAction: "deliver",
      batch,
      runtime: callbackRuntime(async (input) => {
        record(input);
        if (options.runtimeMs) await sleep(options.runtimeMs);
        return { sessionId: `s-${input.route.routeKey}` };
      }),
    });

    const total = Math.round(options.rate * options.seconds);
    const handleMs: number[] = [];
    let accepted = 0;
    let refused = 0;
    const inFlight: Array<Promise<void>> = [];
    const start = Date.now();
    for (let i = 0; i < total; i++) {
      const wait = start + (i * 1000) / options.rate - Date.now();
      if (wait > 0) await sleep(wait);
      inFlight.push(
        (async () => {
          const request = linearRequest(i, options.routes, start);
          const t0 = performance.now();
          const response = await inbox.handle(request, { source: "linear" });
          handleMs.push(performance.now() - t0);
          if (response.status === 200) accepted++;
          else refused++;
        })(),
      );
    }
    await Promise.all(inFlight);
    const sendSeconds = Math.max(0.001, (Date.now() - start) / 1000);

    const deadline = Date.now() + batch.maxWaitMs + batch.settleMs + 60_000;
    while (deliveries.size < accepted && Date.now() < deadline) await sleep(100);
    await inbox.close();
    await pool.end();
    await sleep(1_500);

    const statsAfter = await tableStats(admin, schema);
    const walBytes = Number(
      (await admin.query<{ d: string }>("select pg_wal_lsn_diff(pg_current_wal_lsn(), $1) as d", [walBefore]))
        .rows[0]?.d ?? 0,
    );
    const per1k = (n: number) => (accepted === 0 ? 0 : Math.round((n / accepted) * 1000));
    const delivered = deliveries.size;
    return {
      rate: options.rate,
      sent: total,
      accepted,
      refused,
      ingestPerSec: round(accepted / sendSeconds),
      handleMs: rounded(spread(handleMs)),
      delivered,
      deliveredTwice: [...deliveries.values()].filter((n) => n > 1).length,
      lost: accepted - delivered,
      drainPerSec: round(delivered / Math.max(0.001, (lastDelivery - start) / 1000)),
      lagMs: rounded(spread(lags)),
      earlyBatches,
      batches: sizes.length,
      eventsPerBatch: spread(sizes),
      rowWritesPer1k: per1k(statsAfter.writes - statsBefore.writes),
      deadTuplesPer1k: per1k(statsAfter.dead),
      autovacuums: statsAfter.autovacuums - statsBefore.autovacuums,
      walBytesPer1k: per1k(walBytes),
    };
  } finally {
    await admin.query(`drop schema if exists "${schema}" cascade`).catch(() => {});
    await admin.end();
    if (!pool.ended) await pool.end().catch(() => {});
  }
}

/** A signed Linear comment on one of `routes` issues. Comments carry no issue version, so arrival order can't mark one stale. */
function linearRequest(i: number, routes: number, start: number): Request {
  const issue = i % routes;
  const issueId = `00000000-0000-4000-8000-${String(issue).padStart(12, "0")}`;
  const id = `00000000-0000-4000-9000-${String(i).padStart(12, "0")}`;
  const at = new Date(start + i).toISOString();
  const webhookId = "b0000000-0000-4000-8000-000000000001";
  const url = `https://linear.app/bench/issue/BEN-${issue}#comment-${i}`;
  const body = JSON.stringify({
    action: "create",
    type: "Comment",
    createdAt: at,
    organizationId: "b0000000-0000-4000-8000-000000000002",
    webhookId,
    webhookTimestamp: Date.now(),
    url,
    actor: { id: "b0000000-0000-4000-8000-000000000003", type: "user", name: "Bench" },
    data: {
      id,
      body: "A synthetic comment for the load test. ".repeat(20),
      issueId,
      issue: { id: issueId, identifier: `BEN-${issue}`, title: `Load test issue ${issue}` },
      createdAt: at,
      updatedAt: at,
      url,
    },
  });
  const request = new Request("https://bench.test/inbox/linear", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "linear-delivery": randomUUID(),
      "linear-event": "Comment",
      "linear-signature": createHmac("sha256", SECRET).update(body).digest("hex"),
    },
  });
  return request;
}

async function lsn(db: pg.Pool): Promise<string> {
  return (await db.query<{ l: string }>("select pg_current_wal_lsn()::text as l")).rows[0]?.l ?? "0/0";
}

async function tableStats(
  db: pg.Pool,
  schema: string,
): Promise<{ writes: number; dead: number; autovacuums: number }> {
  const row = (
    await db.query<{ writes: string | null; dead: string | null; av: string | null }>(
      `select sum(n_tup_ins + n_tup_upd + n_tup_del) as writes, sum(n_dead_tup) as dead,
              sum(autovacuum_count) as av
       from pg_stat_user_tables where schemaname = $1`,
      [schema],
    )
  ).rows[0];
  return {
    writes: Number(row?.writes ?? 0),
    dead: Number(row?.dead ?? 0),
    autovacuums: Number(row?.av ?? 0),
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const round = (n: number) => Math.round(n * 10) / 10;
const rounded = (s: Spread): Spread => ({ p50: round(s.p50), p95: round(s.p95), max: round(s.max) });

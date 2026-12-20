import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  type Actor,
  type Batch,
  type BatchPatch,
  type BatchQuery,
  type BatchStatus,
  compareVersions,
  type EventPatch,
  type EventQuery,
  type EventStatus,
  FINAL_STATUSES,
  type InboxEvent,
  type JsonObject,
  type LockResult,
  OpenInboxError,
  type Route,
  type RouteRef,
  type Storage,
  type StoredRule,
  type Trust,
  type Urgency,
} from "@dholliday3/open-inbox-core";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { checkSchemaName, DEFAULT_SCHEMA, quote } from "./schema.js";

export interface PostgresOptions {
  /** The schema holding open-inbox's tables. Default `open_inbox`. Create it with `migrate`. */
  schema?: string;
  /**
   * How long a route lock lasts without renewal. The holder renews it every third of this while it drains, so
   * this is only how long a route stays busy after its holder dies. Default 30 s (the outbox's lock lease),
   * unmeasured. At least 100 ms.
   */
  lockLeaseMs?: number;
}

type Query = <R extends QueryResultRow>(text: string, values?: unknown[]) => Promise<QueryResult<R>>;

interface EventRow {
  id: string;
  tenant: string;
  source: string;
  source_event_id: string;
  type: string;
  subject: string | null;
  actor: Actor | null;
  trust: Trust;
  urgency: Urgency;
  occurred_at: Date;
  received_at: Date;
  payload: JsonObject;
  route_key: string | null;
  subject_version: string | null;
  status: EventStatus;
  reason: string | null;
  rule: string | null;
  batch_id: string | null;
  duplicates: number;
  attempts: number;
  not_before: Date | null;
}

interface BatchRow {
  id: string;
  tenant: string;
  route_key: string;
  event_ids: string[];
  sources: string[];
  urgency: Urgency;
  status: BatchStatus;
  attempts: number;
  created_at: Date;
  next_attempt_at: Date | null;
  delivered_at: Date | null;
  error: string | null;
  session_id: string | null;
}

interface RouteRow {
  tenant: string;
  route_key: string;
  destination: JsonObject | null;
  session_id: string | null;
  last_delivered_at: Date | null;
  paused: boolean;
}

const EVENT_COLUMNS =
  "id, tenant, source, source_event_id, type, subject, actor, trust, urgency, occurred_at, received_at, payload, route_key, subject_version, status, reason, rule, batch_id, duplicates, attempts, not_before";
const BATCH_COLUMNS =
  "id, tenant, route_key, event_ids, sources, urgency, status, attempts, created_at, next_attempt_at, delivered_at, error, session_id";
const EVENT_ORDER = "order by occurred_at, received_at, seq";

const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));

function toEvent(row: EventRow): InboxEvent {
  return {
    id: row.id,
    tenant: row.tenant,
    source: row.source,
    sourceEventId: row.source_event_id,
    type: row.type,
    subject: row.subject,
    actor: row.actor,
    trust: row.trust,
    urgency: row.urgency,
    occurredAt: row.occurred_at,
    receivedAt: row.received_at,
    payload: row.payload,
    routeKey: row.route_key,
    subjectVersion: row.subject_version,
    status: row.status,
    reason: row.reason,
    rule: row.rule,
    batchId: row.batch_id,
    duplicates: row.duplicates,
    attempts: row.attempts,
    notBefore: row.not_before,
  };
}

function toBatch(row: BatchRow): Batch {
  return {
    id: row.id,
    tenant: row.tenant,
    routeKey: row.route_key,
    eventIds: row.event_ids,
    sources: row.sources,
    urgency: row.urgency,
    status: row.status,
    attempts: row.attempts,
    createdAt: row.created_at,
    nextAttemptAt: row.next_attempt_at,
    deliveredAt: row.delivered_at,
    error: row.error,
    sessionId: row.session_id,
  };
}

function toRoute(row: RouteRow): Route {
  return {
    tenant: row.tenant,
    routeKey: row.route_key,
    destination: row.destination,
    sessionId: row.session_id,
    lastDeliveredAt: row.last_delivered_at,
    paused: row.paused,
  };
}

const byTime = (a: InboxEvent, b: InboxEvent) =>
  a.occurredAt.getTime() - b.occurredAt.getTime() || a.receivedAt.getTime() - b.receivedAt.getTime();

/** The connection holding a route lock, used by every query `fn` makes so a drain needs one connection. */
interface Held {
  client: PoolClient;
  open: boolean;
  queue: Promise<unknown>;
}

const PATCH_COLUMNS: Record<keyof EventPatch, { column: string; cast: string }> = {
  status: { column: "status", cast: "text" },
  reason: { column: "reason", cast: "text" },
  rule: { column: "rule", cast: "text" },
  routeKey: { column: "route_key", cast: "text" },
  urgency: { column: "urgency", cast: "text" },
  trust: { column: "trust", cast: "text" },
  payload: { column: "payload", cast: "jsonb" },
  notBefore: { column: "not_before", cast: "timestamptz" },
  attempts: { column: "attempts", cast: "integer" },
};

const BATCH_TO_EVENT: Record<BatchStatus, EventStatus> = {
  delivering: "delivering",
  delivered: "delivered",
  failed: "failed",
  dead: "dead",
};

/**
 * Storage on Postgres. Create the tables first with `migrate(pool, { schema })`. Route locks are lease rows and
 * the spend lock lives inside one transaction, so a transaction-mode pooler (Neon's `-pooler` URL, Supabase on
 * port 6543, PgBouncer) works, and no connection is held while a batch is delivered.
 */
export function postgres(pool: Pool, options: PostgresOptions = {}): Storage {
  const schema = checkSchemaName(options.schema ?? DEFAULT_SCHEMA);
  const s = quote(schema);
  const held = new AsyncLocalStorage<Held>();
  const lockLeaseMs = options.lockLeaseMs ?? 30_000;
  if (!Number.isInteger(lockLeaseMs) || lockLeaseMs < 100) {
    throw new OpenInboxError("config_error", "lockLeaseMs must be a whole number of ms, at least 100.", [
      "lockLeaseMs",
    ]);
  }

  const queryOn =
    (client: Pool | PoolClient): Query =>
    (text, values) =>
      client.query(text, values);

  function onHeld<T>(h: Held, work: () => Promise<T>): Promise<T> {
    const result = h.queue.then(work);
    h.queue = result.catch(() => {});
    return result;
  }

  async function transaction<T>(client: PoolClient, work: (q: Query) => Promise<T>): Promise<T> {
    await client.query("begin");
    try {
      const result = await work(queryOn(client));
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    }
  }

  const query: Query = (text, values) => {
    const h = held.getStore();
    if (h?.open) return onHeld(h, () => h.client.query(text, values));
    return pool.query(text, values);
  };

  async function tx<T>(work: (q: Query) => Promise<T>): Promise<T> {
    const h = held.getStore();
    // Inside the spend lock's transaction already: a savepoint, since one more begin would commit it early.
    if (h?.open) {
      return onHeld(h, async () => {
        await h.client.query("savepoint open_inbox_tx");
        try {
          const result = await work(queryOn(h.client));
          await h.client.query("release savepoint open_inbox_tx");
          return result;
        } catch (error) {
          await h.client.query("rollback to savepoint open_inbox_tx").catch(() => {});
          throw error;
        }
      });
    }
    const client = await pool.connect();
    try {
      return await transaction(client, work);
    } finally {
      client.release();
    }
  }

  return {
    async insertEvent(event) {
      const { rows } = await query<EventRow & { inserted: boolean }>(
        `insert into ${s}.events as e (${EVENT_COLUMNS})
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, $18, $19, $20, $21)
         on conflict (tenant, source, source_event_id) do update set duplicates = e.duplicates + 1
         returning ${EVENT_COLUMNS}, (xmax = 0) as inserted`,
        [
          event.id,
          event.tenant,
          event.source,
          event.sourceEventId,
          event.type,
          event.subject,
          json(event.actor),
          event.trust,
          event.urgency,
          event.occurredAt,
          event.receivedAt,
          json(event.payload),
          event.routeKey,
          event.subjectVersion,
          event.status,
          event.reason,
          event.rule,
          event.batchId,
          event.duplicates,
          event.attempts,
          event.notBefore,
        ],
      );
      const row = rows[0] as EventRow & { inserted: boolean };
      return { inserted: row.inserted, event: toEvent(row) };
    },

    async getEvents(tenant, ids) {
      if (ids.length === 0) return [];
      const { rows } = await query<EventRow>(
        `select ${EVENT_COLUMNS} from ${s}.events where tenant = $1 and id = any($2::text[])`,
        [tenant, ids],
      );
      const byId = new Map(rows.map((row) => [row.id, row]));
      return ids.flatMap((id) => {
        const row = byId.get(id);
        return row ? [toEvent(row)] : [];
      });
    },

    async claimForClassify({ now, leaseUntil, limit, tenant, ids }) {
      // SKIP LOCKED lets sweeps pass over rows another claimer holds; a claim by id waits, so a duplicate's upsert can't hide it.
      const { rows } = await query<EventRow & { seq: string }>(
        `with picked as (
           select tenant, id from ${s}.events
           where status in ('received', 'classifying')
             and (not_before is null or not_before <= $1)
             and ($3::text is null or tenant = $3)
             and ($4::text[] is null or id = any($4::text[]))
           ${EVENT_ORDER}
           limit $5
           for update ${ids ? "" : "skip locked"}
         )
         update ${s}.events e set status = 'classifying', not_before = $2
         from picked where e.tenant = picked.tenant and e.id = picked.id
         returning ${EVENT_COLUMNS.split(", ")
           .map((c) => `e.${c}`)
           .join(", ")}, e.seq`,
        [now, leaseUntil, tenant ?? null, ids ?? null, limit],
      );
      return rows
        .sort((a, b) => byTime(toEvent(a), toEvent(b)) || Number(a.seq) - Number(b.seq))
        .map(toEvent);
    },

    async updateEvent(tenant, id, expect, patch) {
      const values: unknown[] = [tenant, id, expect.status];
      const sets: string[] = [];
      for (const [key, value] of Object.entries(patch) as Array<[keyof EventPatch, unknown]>) {
        const target = PATCH_COLUMNS[key];
        if (value === undefined || !target) continue;
        values.push(target.cast === "jsonb" ? json(value) : value);
        sets.push(`${target.column} = $${values.length}::${target.cast}`);
      }
      if (sets.length === 0) sets.push("status = status");
      let where = "tenant = $1 and id = $2 and status = $3";
      if (expect.notBefore !== undefined) {
        values.push(expect.notBefore);
        where += ` and not_before is not distinct from $${values.length}::timestamptz`;
      }
      const result = await query(`update ${s}.events set ${sets.join(", ")} where ${where}`, values);
      return result.rowCount === 1;
    },

    async advanceSubjectVersion(tenant, source, subject, version) {
      // Compared in JS, so the order is compareVersions' and never the database collation's.
      for (;;) {
        const { rows } = await query<{ version: string }>(
          `select version from ${s}.subject_versions where tenant = $1 and source = $2 and subject = $3`,
          [tenant, source, subject],
        );
        const seen = rows[0]?.version;
        if (seen === undefined) {
          const inserted = await query(
            `insert into ${s}.subject_versions (tenant, source, subject, version) values ($1, $2, $3, $4)
             on conflict do nothing`,
            [tenant, source, subject, version],
          );
          if (inserted.rowCount === 1) return true;
          continue;
        }
        if (compareVersions(seen, version) > 0) return false;
        const updated = await query(
          `update ${s}.subject_versions set version = $4
           where tenant = $1 and source = $2 and subject = $3 and version = $5`,
          [tenant, source, subject, version, seen],
        );
        if (updated.rowCount === 1) return true;
      }
    },

    async listRules(tenant) {
      const { rows } = await query<{ rule: StoredRule }>(
        `select rule from ${s}.rules where tenant = $1 order by position, name collate "C"`,
        [tenant],
      );
      return rows.map((r) => r.rule);
    },

    async putRule(tenant, rule) {
      await query(
        `insert into ${s}.rules (tenant, name, position, rule) values ($1, $2, $3, $4::jsonb)
         on conflict (tenant, name) do update
           set position = excluded.position, rule = excluded.rule, updated_at = now()`,
        [tenant, rule.name, rule.position, JSON.stringify(rule)],
      );
    },

    async deleteRule(tenant, name) {
      const { rowCount } = await query(`delete from ${s}.rules where tenant = $1 and name = $2`, [
        tenant,
        name,
      ]);
      return rowCount === 1;
    },

    async withRouteLock<T>(tenant: string, routeKey: string, fn: () => Promise<T>): Promise<LockResult<T>> {
      const holder = randomUUID();
      const key = [tenant, routeKey, holder, lockLeaseMs];
      const { rowCount } = await pool.query(
        `insert into ${s}.route_locks as l (tenant, route_key, holder, lease_until)
         values ($1, $2, $3, now() + $4 * interval '1 millisecond')
         on conflict (tenant, route_key) do update
           set holder = excluded.holder, lease_until = excluded.lease_until
           where l.lease_until <= now()`,
        key,
      );
      if (rowCount !== 1) return { acquired: false };
      const renew = setInterval(
        () => {
          pool
            .query(
              `update ${s}.route_locks set lease_until = now() + $4 * interval '1 millisecond'
               where tenant = $1 and route_key = $2 and holder = $3`,
              key,
            )
            .catch(() => {});
        },
        Math.floor(lockLeaseMs / 3),
      );
      renew.unref();
      try {
        return { acquired: true, value: await fn() };
      } finally {
        clearInterval(renew);
        await pool
          .query(
            `delete from ${s}.route_locks where tenant = $1 and route_key = $2 and holder = $3`,
            key.slice(0, 3),
          )
          .catch(() => {});
      }
    },

    async withSpendLock<T>(tenant: string, fn: () => Promise<T>): Promise<T> {
      const key = JSON.stringify(["open-inbox-spend", schema, tenant]);
      // A transaction-scoped lock: poolers keep a transaction on one server connection, so this holds behind them.
      const client = await pool.connect();
      let lost: Error | undefined;
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
        const own: Held = { client, open: true, queue: Promise.resolve() };
        let value: T;
        try {
          value = await held.run(own, fn);
        } finally {
          let last: Promise<unknown>;
          do {
            last = own.queue;
            await last;
          } while (last !== own.queue);
          own.open = false;
        }
        // An aborted transaction answers `commit` with ROLLBACK and no error.
        const done = await client.query("commit");
        if (done.command !== "COMMIT") throw new Error("open-inbox's spend lock transaction rolled back");
        return value;
      } catch (error) {
        await client.query("rollback").catch((e: Error) => {
          lost = e;
        });
        throw error;
      } finally {
        client.release(lost ?? false);
      }
    },

    async pendingEvents(tenant, routeKey) {
      const { rows } = await query<EventRow>(
        `select ${EVENT_COLUMNS} from ${s}.events
         where tenant = $1 and route_key = $2 and status = 'pending' ${EVENT_ORDER}`,
        [tenant, routeKey],
      );
      return rows.map(toEvent);
    },

    async openBatch(tenant, routeKey) {
      const { rows } = await query<BatchRow>(
        `select ${BATCH_COLUMNS} from ${s}.batches
         where tenant = $1 and route_key = $2 and status in ('delivering', 'failed') limit 1`,
        [tenant, routeKey],
      );
      return rows[0] ? toBatch(rows[0]) : null;
    },

    async createBatch(batch) {
      await tx(async (q) => {
        await q(
          `insert into ${s}.batches (${BATCH_COLUMNS})
           values ($1, $2, $3, $4::text[], $5::text[], $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            batch.id,
            batch.tenant,
            batch.routeKey,
            batch.eventIds,
            batch.sources,
            batch.urgency,
            batch.status,
            batch.attempts,
            batch.createdAt,
            batch.nextAttemptAt,
            batch.deliveredAt,
            batch.error,
            batch.sessionId,
          ],
        );
        await q(
          `update ${s}.events set status = 'delivering', batch_id = $3, not_before = null
           where tenant = $1 and id = any($2::text[]) and status = 'pending'`,
          [batch.tenant, batch.eventIds, batch.id],
        );
      });
    },

    async settleBatch(tenant, batchId, patch: BatchPatch) {
      await tx(async (q) => {
        const { rows } = await q<{ event_ids: string[] }>(
          `update ${s}.batches
           set status = $3, attempts = $4, next_attempt_at = $5, delivered_at = $6, error = $7, session_id = $8
           where tenant = $1 and id = $2 and status <> 'delivered' returning event_ids`,
          [
            tenant,
            batchId,
            patch.status,
            patch.attempts,
            patch.nextAttemptAt,
            patch.deliveredAt,
            patch.error,
            patch.sessionId,
          ],
        );
        const row = rows[0];
        if (!row) return;
        await q(
          `update ${s}.events set status = $4
           where tenant = $1 and id = any($2::text[]) and batch_id = $3`,
          [tenant, row.event_ids, batchId, BATCH_TO_EVENT[patch.status]],
        );
      });
    },

    async getRoute(tenant, routeKey) {
      const { rows } = await query<RouteRow>(
        `select tenant, route_key, destination, session_id, last_delivered_at, paused
         from ${s}.routes where tenant = $1 and route_key = $2`,
        [tenant, routeKey],
      );
      return rows[0] ? toRoute(rows[0]) : null;
    },

    async saveRoute(route) {
      await query(
        `insert into ${s}.routes (tenant, route_key, destination, session_id, last_delivered_at, paused)
         values ($1, $2, $3::jsonb, $4, $5, $6)
         on conflict (tenant, route_key) do update set
           destination = excluded.destination, session_id = excluded.session_id,
           last_delivered_at = excluded.last_delivered_at, paused = excluded.paused`,
        [
          route.tenant,
          route.routeKey,
          json(route.destination),
          route.sessionId,
          route.lastDeliveredAt,
          route.paused,
        ],
      );
    },

    async recordDelivery(tenant, routeKey, delivery) {
      await query(
        `insert into ${s}.routes (tenant, route_key, destination, session_id, last_delivered_at, paused)
         values ($1, $2, $3::jsonb, $4, $5, false)
         on conflict (tenant, route_key) do update set
           destination = case when $6 then excluded.destination else ${s}.routes.destination end,
           session_id = excluded.session_id, last_delivered_at = excluded.last_delivered_at`,
        [
          tenant,
          routeKey,
          delivery.destination === undefined ? null : json(delivery.destination),
          delivery.sessionId,
          delivery.deliveredAt,
          delivery.destination !== undefined,
        ],
      );
    },

    async activeRoutes(now, limit) {
      const { rows } = await query<{ tenant: string; route_key: string }>(
        `select tenant, route_key from (
           select tenant, route_key, coalesce(not_before, received_at) as at from ${s}.events
           where status = 'pending' and route_key is not null
           union all
           select tenant, route_key, case when status = 'delivering' then least(created_at, $1)
             else coalesce(next_attempt_at, 'epoch'::timestamptz) end as at
           from ${s}.batches where status in ('delivering', 'failed')
         ) due where at <= $1
           and not exists (select 1 from ${s}.routes r
             where r.tenant = due.tenant and r.route_key = due.route_key and r.paused)
         group by tenant, route_key order by min(at), tenant, route_key limit $2`,
        [now, limit],
      );
      return rows.map((row): RouteRef => ({ tenant: row.tenant, routeKey: row.route_key }));
    },

    async unclassifiedCount(now) {
      const { rows } = await query<{ count: string }>(
        `select count(*) as count from ${s}.events
         where status in ('received', 'classifying') and (not_before is null or not_before <= $1)`,
        [now],
      );
      return Number(rows[0]?.count ?? 0);
    },

    async batchTimes(tenant, since, by) {
      const filter = "routeKey" in by ? "route_key = $3" : "$3 = any(sources)";
      const { rows } = await query<{ created_at: Date }>(
        `select created_at from ${s}.batches
         where tenant = $1 and created_at >= $2 and ${filter} order by created_at, seq`,
        [tenant, since, "routeKey" in by ? by.routeKey : by.source],
      );
      return rows.map((row) => row.created_at);
    },

    async listEvents(q: EventQuery) {
      const values: unknown[] = [q.tenant];
      const where = ["tenant = $1"];
      const add = (sql: string, value: unknown) => {
        values.push(value);
        where.push(sql.replace("?", `$${values.length}`));
      };
      if (q.routeKey !== undefined) add("route_key = ?", q.routeKey);
      if (q.source !== undefined) add("source = ?", q.source);
      if (q.status !== undefined) add("status = any(?::text[])", q.status);
      if (q.eventIds !== undefined) add("id = any(?::text[])", q.eventIds);
      if (q.since !== undefined) add("received_at >= ?", q.since);
      values.push(q.limit ?? 100);
      const { rows } = await query<EventRow>(
        `select ${EVENT_COLUMNS} from ${s}.events where ${where.join(" and ")} ${EVENT_ORDER} limit $${values.length}`,
        values,
      );
      return rows.map(toEvent);
    },

    async listBatches(q: BatchQuery) {
      const values: unknown[] = [q.tenant];
      const where = ["tenant = $1"];
      if (q.routeKey !== undefined) {
        values.push(q.routeKey);
        where.push(`route_key = $${values.length}`);
      }
      if (q.batchIds !== undefined) {
        values.push(q.batchIds);
        where.push(`id = any($${values.length}::text[])`);
      }
      values.push(q.limit ?? 100);
      const { rows } = await query<BatchRow>(
        `select ${BATCH_COLUMNS} from ${s}.batches where ${where.join(" and ")}
         order by created_at, seq limit $${values.length}`,
        values,
      );
      return rows.map(toBatch);
    },

    async resetEvents(tenant, ids) {
      if (ids.length === 0) return 0;
      const result = await query(
        `update ${s}.events
         set status = 'received', batch_id = null, rule = null, reason = null, not_before = null, attempts = 0
         where tenant = $1 and id = any($2::text[]) and status = any($3::text[])`,
        [tenant, ids, FINAL_STATUSES],
      );
      return result.rowCount ?? 0;
    },
  };
}
